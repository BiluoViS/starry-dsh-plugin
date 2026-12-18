import { randomInt } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { extname } from "node:path";
import { localDocument, type WebRelease, type WebReleaseCache, readReleaseFile } from "./web-release.js";

export const WEB_PREVIEW_ROUTE = "/api/starry.web-preview";
const mime: Record<string, string> = {
  ".js": "text/javascript", ".wasm": "application/wasm", ".json": "application/json",
  ".ttf": "font/ttf", ".otf": "font/otf", ".woff": "font/woff", ".woff2": "font/woff2",
  ".css": "text/css", ".html": "text/html; charset=utf-8", ".svg": "image/svg+xml",
  ".png": "image/png", ".jpeg": "image/jpeg", ".jpg": "image/jpeg", ".webp": "image/webp",
  ".gif": "image/gif", ".ico": "image/x-icon",
};

const policy = [
  "default-src 'self'", "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob:",
  "style-src 'self' 'unsafe-inline'", "img-src 'self' blob: data:", "font-src 'self' blob: data:",
  "worker-src 'self' blob:", "connect-src 'self'", "object-src 'none'", "base-uri 'self'",
  "form-action 'none'", "frame-ancestors 'none'",
].join("; ");

export class WebPreview {
  private readonly servers = new Map<string, Promise<{ server: Server; url: string }>>();
  private disposed = false;
  constructor(private readonly cache: WebReleaseCache) {}

  async status(open: boolean): Promise<Response> {
    try {
      const release = await this.cache.current();
      void this.cache.refresh().catch(() => {});
      const url = open && release ? await this.open(release) : undefined;
      return Response.json({ available: !!release, ...(url ? { url } : {}) },
        { headers: { "cache-control": "no-store" } });
    } catch {
      return Response.json({ available: false }, { status: 503, headers: { "cache-control": "no-store" } });
    }
  }

  private async open(release: WebRelease): Promise<string> {
    if (this.disposed) throw new Error("Starry preview closed");
    let existing = this.servers.get(release.id);
    if (!existing) {
      this.cache.pinPreview(release);
      existing = this.listen(release).catch(error => {
        this.servers.delete(release.id);
        this.cache.unpinPreview(release);
        throw error;
      });
      this.servers.set(release.id, existing);
    }
    return (await existing).url;
  }

  private async listen(release: WebRelease): Promise<{ server: Server; url: string }> {
    let host = "";
    const server = createServer({ requestTimeout: 5000 }, async (request, response) => {
        response.setHeader("Content-Security-Policy", policy);
        response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
        response.setHeader("X-Content-Type-Options", "nosniff");
        response.setHeader("Referrer-Policy", "no-referrer");
        response.setHeader("Cache-Control", "no-store");
        try {
          if (request.headers.host !== host || !request.url?.startsWith("/") ||
              request.url.startsWith("//") || !["GET", "HEAD"].includes(request.method ?? "")) {
            response.writeHead(404).end();
            return;
          }
          const url = new URL(request.url, `http://${host}`);
          const path = url.pathname.slice(1);
          const decoded = decodeURIComponent(path);
          const document = path === "" || path === "index.html" ||
            (!path.startsWith("releases/") && !extname(path) &&
              !path.startsWith("api/") && !path.startsWith("web/"));
          const entry = release.files.get(document ? "index.html" : path) ?? release.files.get(decoded);
          if (!entry) { response.writeHead(404).end(); return; }
          const bytes = await readReleaseFile(release, entry);
          const data = document ? Buffer.from(localDocument(bytes, release.id)) : bytes;
          response.writeHead(200, { "content-type": mime[extname(entry.path)] ?? "application/octet-stream",
            "content-length": data.length });
          response.end(request.method === "HEAD" ? undefined : data);
        } catch {
          if (!response.headersSent) response.writeHead(503);
          response.end();
        }
    });
    // Port 0 can allocate a port blocked by browsers and Fetch. Bind the
    // actual listener in the dynamic range, without a separate port probe.
    for (let attempt = 0; attempt < 16; attempt++) {
      const port = randomInt(49152, 65536);
      const listening = once(server, "listening");
      server.listen({ host: "127.0.0.1", port, exclusive: true });
      try {
        await listening;
      } catch (error) {
        const { code } = error as NodeJS.ErrnoException;
        if (code !== "EADDRINUSE" && code !== "EACCES") throw error;
        continue;
      }
      host = `127.0.0.1:${port}`;
      server.unref();
      return { server, url: `http://${host}/` };
    }
    throw new Error("Starry preview could not bind a browser-compatible loopback port");
  }

  dispose(): void {
    this.disposed = true;
    this.cache.dispose();
    for (const value of this.servers.values()) void value.then(({ server }) => {
      server.close();
      server.closeAllConnections();
    }, () => {});
    this.servers.clear();
  }
}
