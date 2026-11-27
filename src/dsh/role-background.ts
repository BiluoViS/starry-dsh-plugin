import { createHash } from "node:crypto";
import type { BindableSession } from "./inject.js";
import { ApiError, AuthorizationRequired, type Authorization } from "./oauth.js";
import { conversationRole, lastRoleRecord, recoveryRoleIdentity, type ConversationRole } from "./role.js";
import { BACKGROUND_MAX_BYTES, backgroundType, type CachedBackground, type RoleBackgroundCache } from "./background-cache.js";

export const ROLE_BACKGROUND_ROUTE = "/api/starry.role-background";

type Authorize = (backend: string, account: string, signal: AbortSignal) => Promise<Authorization>;

function deliveryURL(href: string, backend: string): URL {
  const url = new URL(href);
  const loopback = ["127.0.0.1", "[::1]", "localhost"];
  const localStorage = loopback.includes(new URL(backend).hostname) &&
    /^https?:$/.test(url.protocol) && loopback.includes(url.hostname);
  const storage = /^[a-z0-9-]+\.r2\.cloudflarestorage\.com$/.test(url.hostname)
    || url.hostname === "assets.dustarry.com";
  if (url.username || url.password || url.hash ||
      (url.origin !== backend && !localStorage && !(url.protocol === "https:" && !url.port && storage))) {
    throw new Error("Untrusted Starry media origin");
  }
  return url;
}

export async function readRoleImage(href: string, backend: string, hash: string,
  signal: AbortSignal, fetchMedia: typeof fetch = fetch) {
  const response = await fetchMedia(deliveryURL(href, backend), { signal, redirect: "error", credentials: "omit" });
  if (!response.ok || !response.body || Number(response.headers.get("content-length")) > BACKGROUND_MAX_BYTES) {
    await response.body?.cancel();
    throw new Error("Starry media unavailable");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > BACKGROUND_MAX_BYTES) throw new Error("Starry media exceeds size limit");
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  const bytes = Buffer.concat(chunks, size);
  if (createHash("sha256").update(bytes).digest("hex") !== hash) throw new Error("Starry media digest mismatch");
  return { bytes, type: backgroundType(bytes) };
}

/** The owner-only host route takes a session ID, never a URL, account or character ID. */
export async function serveRoleBackground(
  request: Request,
  findSession: (id: string) => BindableSession | undefined,
  cache: RoleBackgroundCache,
  authorize: Authorize,
  expectedHash: (role: ConversationRole) => Promise<string | undefined>,
  fetchMedia: typeof fetch = fetch,
): Promise<Response> {
  const headers: Record<string, string> = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
  const empty = (status: number) => new Response(null, { status, headers });
  const id = new URL(request.url).searchParams.get("session");
  if (!id || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) return empty(400);
  const session = findSession(id);
  if (!session) return empty(404);
  const deliver = (cached: CachedBackground) => {
    const etag = `"${cached.hash}"`;
    return request.headers.get("if-none-match") === etag
      ? new Response(null, { status: 304, headers: { ...headers, etag } })
      : new Response(new Uint8Array(cached.bytes), {
        headers: { ...headers, etag, "content-type": cached.type },
      });
  };
  try {
    const record = lastRoleRecord(session);
    const recovery = recoveryRoleIdentity(record);
    if (recovery) {
      const cached = await cache.loadRecoveryBackground(recovery);
      request.signal.throwIfAborted();
      const current = recoveryRoleIdentity(lastRoleRecord(session));
      if (findSession(id) !== session || !current || current.backendId !== recovery.backendId ||
          current.accountId !== recovery.accountId || current.characterId !== recovery.characterId) return empty(404);
      return cached ? deliver(cached) : empty(204);
    }
    const role = conversationRole(session);
    if (!role) return empty(404);
    const generation = cache.generation(role);
    const sameSelection = () => {
      if (findSession(id) !== session) return false;
      const current = conversationRole(session);
      return current !== null && current.snapshot.profileId === role.snapshot.profileId &&
        current.snapshot.backendId === role.snapshot.backendId && current.snapshot.accountId === role.snapshot.accountId &&
        current.snapshot.id === role.snapshot.id;
    };
    const cached = await cache.load(role);
    const deliverCached = (expected?: string) => {
      request.signal.throwIfAborted();
      if (!sameSelection() || generation !== cache.generation(role)) return empty(404);
      if (!cached || expected !== undefined && cached.hash !== expected) return empty(204);
      return deliver(cached);
    };
    if (new URL(request.url).searchParams.get("cache") === "1") return deliverCached();
    const hash = await expectedHash(role);
    if (!hash) return empty(204);
    const { backendId, accountId } = role.snapshot;
    const authorization = await authorize(backendId, accountId, request.signal);
    if (authorization.backendId !== backendId || authorization.accountId !== accountId) return empty(403);
    const signal = AbortSignal.any([request.signal, authorization.signal]);
    const path = `/api/v1/reading/catalog/role-snapshots/${role.snapshot.id}/background`;
    let media;
    try { media = await authorization.request(path, signal); }
    catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        if (!sameSelection()) return empty(404);
        await cache.remove(role);
        return empty(204);
      }
      throw error;
    }
    if (media.role !== "background" || media.hash !== hash || typeof media.href !== "string") return empty(502);
    deliveryURL(media.href, backendId);
    const etag = `"${media.hash}"`;
    signal.throwIfAborted();
    if (!sameSelection()) return empty(404);
    if (cached?.hash === media.hash) return deliverCached(hash);
    const { bytes, type } = await readRoleImage(media.href, backendId, hash, signal, fetchMedia);
    signal.throwIfAborted();
    if (!sameSelection()) return empty(404);
    await cache.store(role, bytes, media.hash, signal, generation);
    signal.throwIfAborted();
    if (!sameSelection() || generation !== cache.generation(role)) return empty(404);
    return request.headers.get("if-none-match") === etag
      ? new Response(null, { status: 304, headers: { ...headers, etag } })
      : new Response(new Uint8Array(bytes), { headers: { ...headers, etag, "content-type": type } });
  } catch (error) {
    if (error instanceof AuthorizationRequired) return empty(401);
    if (error instanceof ApiError && (error.status === 401 || error.status === 403)) return empty(error.status);
    return empty(502);
  }
}
