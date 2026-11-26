import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { ReadingRequest } from "./catalog-reader.js";

export interface Credentials {
  resolve(ref: string): Promise<{ value: string; source: string } | undefined>;
  describe(ref: string): Promise<{ configured: boolean; writable: boolean }>;
  set(ref: string, value: string): Promise<void>;
  unset(ref: string): Promise<void>;
}

interface Metadata {
  issuer: string;
  resource: string;
  authorize: string;
  token: string;
  revoke: string;
}

const ROLE_READ_SCOPES = [
  "identity.read",
  "catalog.character.read",
  "catalog.worldbook.read",
  "catalog.skill.read",
  "assets.character.read",
  "assets.character.package.read",
  "assets.worldbook.read",
  "assets.worldbook.package.read",
  "assets.skill.read",
  "assets.skill.package.read",
] as const;

interface TokenState {
  version: 1;
  accountId: string;
  clientId: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  offline?: { installation: string; grant: string };
}

export interface LocalAuthorization {
  accountId: string;
  backendId: string;
  generation: number;
  signal: AbortSignal;
}

export interface Authorization extends LocalAuthorization {
  grant: string;
  installation: string;
  request: ReadingRequest;
  offlineLease(input: object): Promise<Record<string, unknown>>;
}

export class ApiError extends Error {
  constructor(readonly status: number) {
    super(`Starry API ${status}${status === 401 ? "，请重新授权" :
      status === 403 ? "，资源读取或使用权限不足，请检查授权范围和资源权限" : ""}`);
  }
}

export class AuthorizationRequired extends Error {}
export class BackendUnavailable extends Error {}

export function isBackendUnavailable(error: unknown): boolean {
  return error instanceof BackendUnavailable ||
    error instanceof ApiError && [502, 503, 504].includes(error.status);
}

function isConnectionFailure(error: unknown): boolean {
  if (!(error instanceof TypeError)) return false;
  const cause = error.cause as NodeJS.ErrnoException | undefined;
  const proxyCause = cause?.cause as NodeJS.ErrnoException | undefined;
  return ["ECONNREFUSED", "ECONNRESET", "ENETUNREACH", "EHOSTUNREACH", "ENOTFOUND", "EAI_AGAIN",
    "EPIPE", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT",
    "UND_ERR_SOCKET", "UND_ERR_PRX_CONN"].includes(cause?.code ?? "") ||
    [cause, proxyCause].some(item => item?.code === "UND_ERR_ABORTED" &&
      /^Proxy response \(\d{3}\) !== 200 when HTTP Tunneling$/.test(item.message)) ||
    cause instanceof AggregateError && cause.errors.length > 0 && cause.errors.every(
      item => isConnectionFailure(new TypeError("connection failed", { cause: item })));
}

export function backendOrigin(raw: string): string {
  const url = new URL(raw);
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== "https:" && !(url.protocol === "http:" &&
        ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)))) {
    throw new Error("Starry API 地址必须使用 HTTPS 或本机 loopback");
  }
  return url.origin;
}

function reference(...values: string[]): string {
  return "STARRY_DSH_" + createHash("sha256").update(JSON.stringify(values)).digest("hex").toUpperCase();
}

async function readJSONObject(response: Response, maxBytes: number): Promise<Record<string, any>> {
  if (!response.headers.get("content-type")?.includes("application/json") || response.body === null) {
    throw new Error("Starry API 未返回 JSON");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.length;
      if (size > maxBytes) throw new Error("Starry API 响应超过限制");
      chunks.push(part.value);
    }
  } finally {
    await reader.cancel();
  }
  const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Starry API 响应无效");
  return value;
}

async function jsonResponse(response: Response, refreshing: boolean): Promise<Record<string, any>> {
  if (response.ok) return await readJSONObject(response, 1 << 20);
  if (refreshing && response.status === 400 && response.headers.get("content-type")?.includes("application/json")) {
    // A rejected refresh grant needs consent again. Other 400s still indicate
    // a request or protocol error, and must not open an authorization window.
    const body = await readJSONObject(response, 4096).catch(() => undefined);
    if (body?.error === "invalid_grant") throw new AuthorizationRequired("Starry 授权已失效，请重新授权");
  } else {
    void response.body?.cancel().catch(() => undefined);
  }
  throw new ApiError(response.status);
}

/** Node owns PKCE, the loopback receiver and secrets; the webpage sees only a consent URL. */
export class PluginOAuth {
  private controller = new AbortController();
  private sequence = 0;
  private lastGrant = "";
  private refresh: Promise<TokenState> | undefined;
  private writes: Promise<void> = Promise.resolve();
  private ownWrites = new Set<string>();
  private accounts = new Set<string>();
  private invalidationListeners = new Set<(accounts: readonly string[]) => void>();
  readonly backendId: string;
  readonly activeRef: string;

  constructor(
    readonly profileId: string,
    backend: string,
    private readonly credentials: Credentials,
    readonly clientId = "starry-dsh",
    private readonly fetcher: typeof fetch = fetch,
  ) {
    this.backendId = backendOrigin(backend);
    this.activeRef = reference(profileId, this.backendId, "active");
  }

  get generation(): number { return this.sequence; }
  get invalidationSignal(): AbortSignal { return this.controller.signal; }

  invalidate(): void {
    this.controller.abort(new Error("Starry 授权状态已变化"));
    this.controller = new AbortController();
    this.sequence++;
    this.refresh = undefined;
    this.lastGrant = "";
    for (const listener of this.invalidationListeners) listener([...this.accounts]);
  }

  onInvalidated(listener: (accounts: readonly string[]) => void): () => void {
    this.invalidationListeners.add(listener);
    return () => this.invalidationListeners.delete(listener);
  }

  credentialUpdated(ref: string): void {
    if ((ref === this.activeRef || [...this.accounts].some(account => ref === this.tokenRef(account))) &&
        !this.ownWrites.has(ref)) this.invalidate();
  }

  assertCurrent(generation: number): void {
    if (generation !== this.sequence) throw new Error("Starry 授权状态已变化，请重新准备");
    this.controller.signal.throwIfAborted();
  }

  private tokenRef(accountId: string): string {
    return reference(this.profileId, this.backendId, accountId);
  }

  private keyRef(accountId: string, publicKey: string): string {
    return reference(this.profileId, this.backendId, accountId, "role-offline-key", publicKey);
  }

  async isTrustedOfflineKey(accountId: string, publicKey: string): Promise<boolean> {
    return (await this.credentials.resolve(this.keyRef(accountId, publicKey)))?.value === publicKey;
  }

  async trustOfflineKey(accountId: string, publicKey: string, generation: number): Promise<void> {
    if (!await this.isTrustedOfflineKey(accountId, publicKey)) {
      await this.write(this.keyRef(accountId, publicKey), publicKey, generation);
    }
  }

  private async write(ref: string, value: string | null, generation: number): Promise<void> {
    await this.serializeWrite(ref, generation, async () => {
      if (value === null) await this.credentials.unset(ref);
      else await this.credentials.set(ref, value);
    });
  }

  private async serializeWrite(ref: string, generation: number, write: () => Promise<void>): Promise<void> {
    const operation = this.writes.catch(() => undefined).then(async () => {
      this.assertCurrent(generation);
      this.ownWrites.add(ref);
      try {
        await write();
      } finally {
        this.ownWrites.delete(ref);
      }
    });
    this.writes = operation;
    await operation;
    this.assertCurrent(generation);
  }

  private async networkJSON(url: string | URL, init: RequestInit & { signal: AbortSignal },
    refreshing = false): Promise<Record<string, any>> {
    for (let attempt = 0; ; attempt++) {
      try {
        init.signal.throwIfAborted();
        return await jsonResponse(await this.fetcher(url, { ...init, redirect: "manual" }), refreshing);
      } catch (error) {
        // Once headers carry a definitive result, a failing response stream or
        // an expired timer must not overwrite that result.
        if (error instanceof ApiError || error instanceof AuthorizationRequired) throw error;
        if (init.signal.aborted && init.signal.reason?.name === "TimeoutError" &&
            (error === init.signal.reason || error instanceof Error && error.name === "AbortError" || isConnectionFailure(error))) {
          throw new BackendUnavailable("Starry 服务连接超时", { cause: error });
        }
        init.signal.throwIfAborted();
        if (!isConnectionFailure(error) && !(error instanceof TypeError && error.message === "fetch failed")) throw error;
        if (attempt === 0 && (!init.method || init.method === "GET")) continue;
        if (!isConnectionFailure(error)) throw error;
        throw new BackendUnavailable("连接 Starry 服务失败，请检查网络后重试以继续原会话", { cause: error });
      }
    }
  }

  private async metadata(signal: AbortSignal): Promise<Metadata> {
    const resource = await this.networkJSON(this.backendId + "/.well-known/oauth-protected-resource", { signal });
    if (!Array.isArray(resource.authorization_servers) || resource.authorization_servers.length !== 1 ||
        typeof resource.resource !== "string" || typeof resource.authorization_servers[0] !== "string") {
      throw new Error("Starry OAuth 发现文档无效");
    }
    const issuer = resource.authorization_servers[0];
    if (backendOrigin(issuer) !== issuer || issuer !== this.backendId) {
      throw new Error("Starry OAuth issuer 与所选 API 不一致");
    }
    const server = await this.networkJSON(issuer + "/.well-known/oauth-authorization-server", { signal });
    if (server.issuer !== issuer || !server.code_challenge_methods_supported?.includes("S256") ||
        !server.token_endpoint_auth_methods_supported?.includes("none")) {
      throw new Error("Starry OAuth 不支持公开客户端 PKCE");
    }
    const endpoints = ["authorization_endpoint", "token_endpoint", "revocation_endpoint"];
    for (const field of endpoints) {
      if (typeof server[field] !== "string" || backendOrigin(server[field]) !== issuer) {
        throw new Error("Starry OAuth endpoint 与 issuer 不一致");
      }
    }
    backendOrigin(resource.resource);
    return { issuer, resource: resource.resource, authorize: server.authorization_endpoint,
      token: server.token_endpoint, revoke: server.revocation_endpoint };
  }

  private async exchange(metadata: Metadata, parameters: Record<string, string>, signal: AbortSignal): Promise<TokenState> {
    const data = await this.networkJSON(metadata.token, {
      method: "POST", signal,
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...parameters, client_id: this.clientId, resource: metadata.resource }),
    }, parameters.grant_type === "refresh_token");
    if (data.token_type !== "Bearer" || typeof data.access_token !== "string" || !data.access_token ||
        typeof data.refresh_token !== "string" || !data.refresh_token ||
        !Number.isFinite(data.expires_in) || data.expires_in <= 0) {
      throw new Error("Starry OAuth token 响应无效");
    }
    return { version: 1, accountId: "", clientId: this.clientId, accessToken: data.access_token,
      refreshToken: data.refresh_token, expiresAt: Date.now() + data.expires_in * 1000 };
  }

  private async principal(token: TokenState, signal: AbortSignal): Promise<{ accountId: string; grant: string }> {
    const result = await this.api("/api/v1/integration-context", token.accessToken, signal);
    const p = result.principal as Record<string, any> | undefined;
    if (!p || typeof p.ownerUserId !== "string" || !/^[0-9]+$/.test(p.ownerUserId) ||
        p.credentialKind !== "oauth_refresh" || typeof p.credentialId !== "string" ||
        typeof p.integrationId !== "string" || !Number.isSafeInteger(p.grantVersion) ||
        !Array.isArray(p.scopes) ||
        !ROLE_READ_SCOPES.every(scope => p.scopes.includes(scope))) {
      throw new AuthorizationRequired("插件授权身份或角色读取权限不完整");
    }
    if (token.accountId && token.accountId !== p.ownerUserId) throw new Error("插件授权账号不一致");
    return { accountId: p.ownerUserId, grant: JSON.stringify([p.integrationId, p.credentialId, p.grantVersion]) };
  }

  private async api(path: string, token: string, signal: AbortSignal, body?: object): Promise<Record<string, unknown>> {
    if (!/^\/api\/v1\/(integration-context|reading\/catalog\/)/.test(path)) throw new Error("Invalid Starry API operation");
    const url = new URL(path, this.backendId);
    if (url.origin !== this.backendId) throw new Error("Starry API origin mismatch");
    const envelope = await this.networkJSON(url, {
      headers: { Authorization: "Bearer " + token, ...(body ? { "Content-Type": "application/json" } : {}) },
      signal, ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    });
    if (envelope.success !== true || !envelope.data || typeof envelope.data !== "object" ||
        Array.isArray(envelope.data)) throw new Error("Starry API envelope 无效");
    return envelope.data;
  }

  async authorize(open: (url: string) => Promise<void>, expectedAccount: string, cancel?: AbortSignal): Promise<void> {
    if (!/^[0-9]+$/.test(expectedAccount)) throw new Error("Starry 账号标识无效");
    this.accounts.add(expectedAccount);
    this.invalidate();
    const generation = this.generation;
    const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(180_000), ...(cancel ? [cancel] : [])]);
    const info = await this.credentials.describe(this.activeRef);
    if (!info.writable) throw new Error("DSH 凭证存储不可写");
    const metadata = await this.metadata(signal);
    const state = randomBytes(32).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    const server = createServer();
    let abortCallback: () => void = () => undefined;
    const callback = new Promise<string>((resolve, reject) => {
      server.on("request", (req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const received = url.searchParams.get("state") ?? "";
        if (req.method !== "GET" || url.pathname !== "/callback" || Buffer.byteLength(received) !== Buffer.byteLength(state) ||
            !timingSafeEqual(Buffer.from(received), Buffer.from(state)) ||
            url.searchParams.get("iss") !== metadata.issuer ||
            [...url.searchParams.keys()].some(key => url.searchParams.getAll(key).length !== 1)) {
          res.writeHead(400).end("Invalid authorization callback");
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer" }).end("<p>授权已返回，请回到 DSH。</p>");
        const code = url.searchParams.get("code");
        if (!code || url.searchParams.has("error")) reject(new Error("Starry 授权未批准"));
        else resolve(code);
      });
      abortCallback = () => reject(new Error("Starry 授权取消或超时"));
      signal.addEventListener("abort", abortCallback, { once: true });
      if (signal.aborted) abortCallback();
      server.on("error", reject);
    });
    // Attach rejection before any network or UI await.
    void callback.catch(() => undefined);
    let issued: TokenState | undefined;
    let committed = false;
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      signal.throwIfAborted();
      const redirect = `http://127.0.0.1:${(server.address() as AddressInfo).port}/callback`;
      const url = new URL(metadata.authorize);
      url.search = new URLSearchParams({ response_type: "code", client_id: this.clientId,
        redirect_uri: redirect, resource: metadata.resource, state, code_challenge_method: "S256",
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        scope: ROLE_READ_SCOPES.join(" ") }).toString();
      await open(url.href);
      const token = issued = await this.exchange(metadata, { grant_type: "authorization_code", code: await callback,
        redirect_uri: redirect, code_verifier: verifier }, signal);
      const principal = await this.principal(token, signal);
      if (principal.accountId !== expectedAccount) {
        await this.revokeToken(metadata, token, signal);
        throw new Error("授权账号与 Starry 网页账号不一致，请切换后重试");
      }
      token.accountId = principal.accountId;
      token.offline = { installation: randomBytes(32).toString("hex"), grant: principal.grant };
      signal.throwIfAborted();
      await this.write(this.tokenRef(token.accountId), JSON.stringify(token), generation);
      signal.throwIfAborted();
      await this.write(this.activeRef, token.accountId, generation);
      signal.throwIfAborted();
      committed = true;
    } finally {
      signal.removeEventListener("abort", abortCallback);
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      if (issued && !committed) {
        // A provider write may complete after cancellation. Serialize removal
        // with later writes, and only remove this exact failed attempt's token.
        const failed = issued;
        const cleanup = this.writes.catch(() => undefined).then(async () => {
          const ref = this.tokenRef(failed.accountId || expectedAccount);
          const stored = await this.credentials.resolve(ref);
          if (stored?.value !== JSON.stringify(failed)) return;
          this.ownWrites.add(ref);
          this.ownWrites.add(this.activeRef);
          try {
            if ((await this.credentials.resolve(this.activeRef))?.value === expectedAccount) {
              await this.credentials.unset(this.activeRef);
            }
            await this.credentials.unset(ref);
          }
          finally {
            this.ownWrites.delete(ref);
            this.ownWrites.delete(this.activeRef);
          }
        });
        this.writes = cleanup;
        await cleanup;
        try { await this.revokeToken(metadata, failed, AbortSignal.timeout(10_000)); }
        catch (error) { console.warn("starry: failed authorization token revocation:", error instanceof Error ? error.name : "unknown"); }
      }
    }
  }

  private async localToken(expectedAccount: string): Promise<TokenState> {
    this.accounts.add(expectedAccount);
    const active = await this.credentials.resolve(this.activeRef);
    if (!active || active.value !== expectedAccount) throw new AuthorizationRequired("请先为当前账号授权 DSH 插件");
    const stored = await this.credentials.resolve(this.tokenRef(active.value));
    if (!stored) throw new AuthorizationRequired("请重新授权 DSH 插件");
    let token: TokenState;
    try { token = JSON.parse(stored.value) as TokenState; }
    catch { throw new AuthorizationRequired("DSH 插件凭证无效，请重新授权"); }
    if (!token || token.version !== 1 || token.clientId !== this.clientId || token.accountId !== active.value ||
        typeof token.accessToken !== "string" || !token.accessToken || typeof token.refreshToken !== "string" || !token.refreshToken ||
        !Number.isFinite(token.expiresAt)) throw new AuthorizationRequired("DSH 插件凭证无效，请重新授权");
    return token;
  }

  async offlineIdentity(expectedAccount: string, generation: number): Promise<NonNullable<TokenState["offline"]> | undefined> {
    this.assertCurrent(generation);
    const token = await this.localToken(expectedAccount);
    this.assertCurrent(generation);
    if (!token.offline || !/^[a-f0-9]{64}$/.test(token.offline.installation) || typeof token.offline.grant !== "string") return;
    return token.offline;
  }

  /** Keep online sign-in, but invalidate disk leases if their files cannot be removed. */
  async dropOfflineIdentity(expectedAccount: string, generation: number): Promise<void> {
    const ref = this.tokenRef(expectedAccount);
    await this.serializeWrite(ref, generation, async () => {
      const token = await this.localToken(expectedAccount);
      this.assertCurrent(generation);
      if (!token.offline) return;
      delete token.offline;
      await this.credentials.set(ref, JSON.stringify(token));
    });
    this.assertCurrent(generation);
  }

  /** Credentials are resolved anew for every operation, not retained by the runtime. */
  async operation(expectedAccount: string, cancel?: AbortSignal, timeoutMs = 30_000): Promise<Authorization> {
    const generation = this.generation;
    const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(timeoutMs), ...(cancel ? [cancel] : [])]);
    try {
    let token = await this.localToken(expectedAccount);
    if (token.expiresAt <= Date.now() + 30_000) {
      const previous = token;
      const refresh = this.refresh ??= (async () => {
        const metadata = await this.metadata(signal);
        const refreshed = await this.exchange(metadata, { grant_type: "refresh_token", refresh_token: previous.refreshToken }, signal);
        refreshed.accountId = previous.accountId;
        const principal = await this.principal(refreshed, signal);
        if (previous.offline && previous.offline.grant !== principal.grant) {
          refreshed.offline = { installation: randomBytes(32).toString("hex"), grant: principal.grant };
          await this.write(this.tokenRef(refreshed.accountId), JSON.stringify(refreshed), generation);
          throw new AuthorizationRequired("Starry 授权范围已变化，请重新准备");
        }
        refreshed.offline = previous.offline;
        await this.write(this.tokenRef(refreshed.accountId), JSON.stringify(refreshed), generation);
        return refreshed;
      })();
      try { token = await refresh; }
      finally { if (this.refresh === refresh) this.refresh = undefined; }
    }
    const principal = await this.principal(token, signal);
    this.assertCurrent(generation);
    if ((this.lastGrant && this.lastGrant !== principal.grant) ||
        (token.offline && token.offline.grant !== principal.grant)) {
      if (token.offline && token.offline.grant !== principal.grant) {
        const ref = this.tokenRef(expectedAccount);
        await this.serializeWrite(ref, generation, async () => {
          const latest = await this.localToken(expectedAccount);
          this.assertCurrent(generation);
          if (latest.offline?.grant !== principal.grant) {
            latest.offline = { installation: randomBytes(32).toString("hex"), grant: principal.grant };
            await this.credentials.set(ref, JSON.stringify(latest));
          }
        });
      }
      this.invalidate();
      throw new Error("Starry 授权范围已变化，请重新准备");
    }
    this.lastGrant = principal.grant;
    return { ...principal, backendId: this.backendId, generation, signal,
      get installation() { return token.offline?.installation ?? ""; },
      offlineLease: async (input) => {
        this.assertCurrent(generation);
        if (!token.offline) {
          const ref = this.tokenRef(expectedAccount);
          await this.serializeWrite(ref, generation, async () => {
            const latest = await this.localToken(expectedAccount);
            this.assertCurrent(generation);
            if (!latest.offline) {
              latest.offline = { installation: randomBytes(32).toString("hex"), grant: principal.grant };
              await this.credentials.set(ref, JSON.stringify(latest));
            }
            token.offline = latest.offline;
          });
        }
        this.assertCurrent(generation);
        return await this.api("/api/v1/reading/catalog/role-offline-lease", token.accessToken, signal,
          { ...input, installation: token.offline!.installation });
      },
      request: async (path, callerSignal, body) => {
        this.assertCurrent(generation);
        let result;
        try { result = await this.api(path, token.accessToken, AbortSignal.any([signal, callerSignal]), body); }
        catch (error) {
          // A snapshot dependency may be denied while the account grant and
          // unrelated snapshots are still valid. The runtime retires that lease.
          const snapshotRoute = /^\/api\/v1\/reading\/catalog\/(?:role-snapshot-use$|role-snapshots(?:\/|\?|$)|characters\/[^/]+\/role-snapshots(?:\?|$))/.test(path);
          if (error instanceof ApiError && (error.status === 401 || error.status === 403 && !snapshotRoute) &&
              generation === this.generation) this.invalidate();
          throw error;
        }
        this.assertCurrent(generation);
        return result;
      } };
    } catch (error) {
      if ((error instanceof AuthorizationRequired || error instanceof ApiError &&
          (error.status === 400 || error.status === 401 || error.status === 403)) &&
          generation === this.generation) this.invalidate();
      throw error;
    }
  }

  private async revokeToken(metadata: Metadata, token: TokenState, signal: AbortSignal): Promise<void> {
    const response = await this.fetcher(metadata.revoke, { method: "POST", redirect: "error", signal,
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: token.refreshToken, client_id: this.clientId }) });
    await response.body?.cancel();
    if (!response.ok) throw new ApiError(response.status);
  }

  async disconnect(expectedAccount?: string): Promise<string | null> {
    if (expectedAccount) this.accounts.add(expectedAccount);
    this.invalidate();
    const generation = this.generation;
    await this.writes.catch(() => undefined);
    const active = await this.credentials.resolve(this.activeRef);
    const accountId = expectedAccount ?? active?.value;
    if (!accountId) return null;
    const stored = await this.credentials.resolve(this.tokenRef(accountId));
    // Local removal happens even if remote revocation is temporarily unavailable.
    if (active?.value === accountId) await this.write(this.activeRef, null, generation);
    await this.write(this.tokenRef(accountId), null, generation);
    if (stored) {
      const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(10_000)]);
      await this.revokeToken(await this.metadata(signal), JSON.parse(stored.value), signal);
    }
    return accountId;
  }
}
