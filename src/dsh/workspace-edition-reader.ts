import { createHash } from "node:crypto";
import { request } from "node:http";
import type { ResolveInjectionsRequest } from "../client/index.js";
import { fixedCompileBody, fixedCompileResult, FixedCompileError, type FixedCompileInput } from "./fixed-compile.js";
import { validateSnapshotResolveResult, type SnapshotResolveResult, type WorldInfoContext } from "./core-worker.js";

const digest = /^[a-f0-9]{64}(?![\s\S])/;
const componentHeader = "x-starry-workspace-components";
const json = "application/json";
const octets = "application/octet-stream";
const root = "/api/workspace/v1/";
export const editionRoleByteLimit = 32 << 20;

export interface EditionHostIdentity {
  origin: string;
  workspaceId: string;
  instanceId: string;
  componentsDigest: string;
  /** Optional S1-Cutover E15 protocol version when talking to V1 Rust Host. */
  protocolVersion?: number;
  /** Optional S1-Cutover E15 contract digest when talking to V1 Rust Host. */
  contractDigest?: string;
  /** Optional stable V1 node/workspace identity captured from `/identity` across restarts. */
  nodeId?: string;
  authorityId?: string;
  streamId?: string;
}

export interface EditionRegistration {
  clientId: string;
  credential: string;
}

export function isEditionClientId(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}(?![\s\S])/.test(value);
}

export function isEditionRegistration(value: Record<string, unknown>): value is Record<string, unknown> & EditionRegistration {
  return isEditionClientId(value.clientId) &&
    typeof value.credential === "string" && /^[A-Za-z0-9_-]{43}(?![\s\S])/.test(value.credential);
}

export class EditionGrantRejected extends Error {
  constructor() { super("Workspace Host rejected the edition read grant"); }
}

export class EditionHostUnavailable extends Error {
  constructor() { super("无法连接本机资料库。请启动原 Workspace Host，再重试。"); }
}

export class EditionHostChanged extends Error {
  constructor() { super("Workspace Host identity does not match pairing"); }
}

class EditionProjectionRejected extends Error {
  constructor() { super("本机固定版无法组装为角色。请在原资料库核对角色版本。"); }
}

function sha(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || !value || Array.isArray(value)) throw new Error("Invalid Workspace Host response");
  return value as Record<string, unknown>;
}

function decodeObject(bytes: Buffer): Record<string, unknown> {
  try { return object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))); }
  catch { throw new Error("Invalid Workspace Host response"); }
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const fields = object(value);
    return `{${Object.keys(fields).sort().map(key => `${JSON.stringify(key)}:${canonical(fields[key])}`).join(",")}}`;
  }
  return JSON.stringify(value).replace(/[<>&\u2028\u2029]/gu, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function validSecret(value: unknown): value is string {
  return typeof value === "string" && /^[!-~]{1,256}$/.test(value);
}

export function normalizeEditionHost(host: EditionHostIdentity): Readonly<EditionHostIdentity> {
  // Require literal spelling; URL parsing alone accepts hexadecimal and integer aliases.
  const endpoint = typeof host.origin === "string" && /^http:\/\/(127\.0\.0\.1|\[::1\]):([1-9][0-9]{0,4})\/?$/.exec(host.origin);
  const id = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
  if (!endpoint || Number(endpoint[2]) > 65535 || typeof host.workspaceId !== "string" || !id.test(host.workspaceId) ||
      typeof host.instanceId !== "string" || !id.test(host.instanceId) || typeof host.componentsDigest !== "string" || !digest.test(host.componentsDigest)) {
    throw new Error("An explicit literal loopback Workspace Host identity is required");
  }
  if ((host.protocolVersion !== undefined || host.contractDigest !== undefined) &&
      (host.protocolVersion !== 1 || typeof host.contractDigest !== "string" || !digest.test(host.contractDigest))) {
    throw new Error("An exact V1 protocol and contract digest are required together");
  }
  const stableField = (value: unknown, label: string): string | undefined => {
    if (value === undefined) return undefined;
    if (typeof value !== "string" || !id.test(value)) {
      throw new Error(`Invalid Workspace Host ${label}`);
    }
    return value;
  };
  const nodeId = stableField(host.nodeId, "nodeId");
  const authorityId = stableField(host.authorityId, "authorityId");
  const streamId = stableField(host.streamId, "streamId");
  return Object.freeze({
    origin: host.origin.replace(/\/$/, ""),
    workspaceId: host.workspaceId,
    instanceId: host.instanceId,
    componentsDigest: host.componentsDigest,
    ...(host.protocolVersion !== undefined ? { protocolVersion: host.protocolVersion } : {}),
    ...(host.contractDigest ? { contractDigest: host.contractDigest } : {}),
    ...(nodeId ? { nodeId } : {}),
    ...(authorityId ? { authorityId } : {}),
    ...(streamId ? { streamId } : {}),
  });
}

/** Pairing is provided by the owner; grants are never in URLs or caller input to individual reads. */
export class WorkspaceEditionReader {
  readonly #host: Readonly<EditionHostIdentity>;
  readonly #grant: string;

  constructor(host: EditionHostIdentity, grant: string) {
    this.#host = normalizeEditionHost(host);
    if (!validSecret(grant)) throw new Error("An explicit Workspace read grant is required");
    this.#grant = grant;
  }

  static async pair(host: EditionHostIdentity, ticket: string, signal?: AbortSignal): Promise<EditionRegistration & { grant: string }> {
    const expected = normalizeEditionHost(host);
    if (!validSecret(ticket)) throw new Error("Invalid Workspace pairing ticket");
    await this.#identify(expected, signal);
    const body = JSON.stringify({ ticket, workspace_id: expected.workspaceId,
      instance_id: expected.instanceId, scope: "editionRead" });
    const bytes = await this.#request(expected, "local-clients/pair", json, 64 << 10, signal, undefined, body);
    const response = this.#verifiedIdentity(expected, bytes);
    const grant = this.#readGrant(response);
    const registration = { clientId: response.client_id, credential: response.credential };
    if (!isEditionRegistration(registration)) {
      throw new Error("Workspace Host did not issue a durable read registration");
    }
    return { ...registration, grant };
  }

  static async renew(host: EditionHostIdentity, registration: EditionRegistration, signal: AbortSignal): Promise<string> {
    const expected = normalizeEditionHost(host);
    await this.#identify(expected, signal);
    const body = JSON.stringify({ client_id: registration.clientId, credential: registration.credential,
      workspace_id: expected.workspaceId, instance_id: expected.instanceId });
    const bytes = await this.#request(expected, "local-clients/renew", json, 64 << 10, signal, undefined, body, {
      401: "本机角色库登记已失效，请向原资料库所有者申请新邀请并在 Harness 重新配对。",
    });
    const response = this.#verifiedIdentity(expected, bytes);
    if (response.client_id !== registration.clientId) throw new Error("Workspace Host returned a different registration");
    return this.#readGrant(response);
  }

  static #readGrant(response: Record<string, unknown>): string {
    if (!Array.isArray(response.scopes) || response.scopes.length !== 1 || response.scopes[0] !== "editionRead" || !validSecret(response.grant)) {
      throw new Error("Workspace Host did not issue a read-only pairing");
    }
    return response.grant;
  }

  static #verifiedIdentity(host: EditionHostIdentity, bytes: Buffer, checkStableFields = false): Record<string, unknown> {
    const identity = decodeObject(bytes);
    if (host.protocolVersion !== undefined && host.componentsDigest === host.contractDigest) {
      if (identity.protocol_version !== host.protocolVersion || identity.contract_digest !== host.contractDigest ||
          identity.workspace_id !== host.workspaceId || identity.instance_id !== host.instanceId) {
        throw new EditionHostChanged();
      }
      if (checkStableFields) {
        if ((host.nodeId !== undefined && identity.node_id !== host.nodeId) ||
            (host.authorityId !== undefined && identity.authority_id !== host.authorityId) ||
            (host.streamId !== undefined && identity.stream_id !== host.streamId)) {
          throw new EditionHostChanged();
        }
      }
      return identity;
    }
    if (identity.protocol !== "starry-workspace" || identity.version !== 1 ||
        identity.workspace_id !== host.workspaceId || identity.instance_id !== host.instanceId ||
        sha(canonical(object(identity.components))) !== host.componentsDigest) {
      throw new EditionHostChanged();
    }
    return identity;
  }

  static async #identify(host: EditionHostIdentity, signal?: AbortSignal): Promise<Record<string, unknown>> {
    try {
      return this.#verifiedIdentity(host, await this.#request(host, "identity", json, 64 << 10, signal), true);
    } catch (error) {
      if (signal?.aborted || error instanceof EditionHostUnavailable) throw error;
      throw new EditionHostChanged();
    }
  }

  /** Verifies `/identity` and captures stable V1 node/workspace identifiers when present. */
  static async captureStableIdentity(host: EditionHostIdentity, signal?: AbortSignal): Promise<Readonly<EditionHostIdentity>> {
    const expected = normalizeEditionHost(host);
    const identity = await this.#identify(expected, signal);
    if (expected.protocolVersion !== 1 || expected.componentsDigest !== expected.contractDigest) {
      return expected;
    }
    return normalizeEditionHost({
      ...expected,
      ...(typeof identity.node_id === "string" ? { nodeId: identity.node_id } : {}),
      ...(typeof identity.authority_id === "string" ? { authorityId: identity.authority_id } : {}),
      ...(typeof identity.stream_id === "string" ? { streamId: identity.stream_id } : {}),
    });
  }

  async identify(signal?: AbortSignal): Promise<void> {
    await WorkspaceEditionReader.#identify(this.#host, signal);
  }

  async assertRead(signal?: AbortSignal): Promise<void> {
    await this.identify(signal);
    const response = await WorkspaceEditionReader.#request(this.#host, "library/editions/authorization", json, 64 << 10,
      signal, this.#grant, undefined, { 401: new EditionGrantRejected() });
    if (decodeObject(response).authorized !== true) throw new Error("Workspace Host did not authorize edition reads");
  }

  async maintainReference(registration: EditionRegistration, action: "register" | "release", editionId: string,
    referenceKey: string, signal: AbortSignal): Promise<void> {
    if (!digest.test(editionId) || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}(?![\s\S])/.test(referenceKey)) {
      throw new Error("本机会话引用无效");
    }
    const host = this.#host;
    await this.identify(signal);
    const body = JSON.stringify({ client_id: registration.clientId, credential: registration.credential,
      workspace_id: host.workspaceId, instance_id: host.instanceId, action, edition_id: editionId, reference_key: referenceKey });
    const response = decodeObject(await WorkspaceEditionReader.#request(host, "local-clients/edition-reference", json, 64 << 10,
      signal, undefined, body, {
        401: "本机角色库登记已失效，请重新配对",
        403: `本机角色库尚未授权维护会话引用。请由资料库所有者为登记 ${registration.clientId} 开启引用维护，然后重试。`,
        404: "本机角色版本或引用服务不可用，请核对所选版本和 Workspace Host",
      }));
    if (response.edition_id !== editionId ||
        (action === "register" ? response.kind !== "external" || response.reference_key !== referenceKey ||
          response.client_key !== `dsh-local:${registration.clientId}` : response.released !== true)) {
      throw new Error("Workspace Host 未确认本机会话引用");
    }
  }

  async editionReady(editionId: string, signal: AbortSignal): Promise<boolean> {
    if (!digest.test(editionId)) throw new Error("无效的固定版本");
    await this.identify(signal);
    const response = decodeObject(await WorkspaceEditionReader.#request(this.#host, `library/editions/${editionId}`,
      json, 16 << 10, signal, this.#grant, undefined, undefined, undefined, 300_000));
    if (response.edition_id !== editionId) throw new Error("设备库返回了不同的固定版本");
    if (response.status === "ready") return true;
    if (response.status === "missing" || response.status === "pending") return false;
    if (response.status === "damaged") throw new Error("本机固定版本损坏，请在原资料库修复该版本后重试");
    throw new Error("设备库未确认固定版本状态");
  }

  async installCharacter(registration: EditionRegistration, accountId: string, editionId: string,
    requestKey: string, signal: AbortSignal): Promise<void> {
    if (!digest.test(editionId) || !digest.test(requestKey) || !/^[0-9]{1,64}$/.test(accountId)) {
      throw new Error("角色安装参数无效");
    }
    const host = this.#host;
    await this.identify(signal);
    const body = JSON.stringify({ client_id: registration.clientId, credential: registration.credential,
      workspace_id: host.workspaceId, instance_id: host.instanceId, account_id: accountId,
      edition_id: editionId, request_key: requestKey });
    const result = decodeObject(await WorkspaceEditionReader.#request(host, "local-clients/edition-install", json,
      16 << 10, signal, undefined, body, {
        401: "设备登记或账号授权已失效，请核对原资料库的配对与登录状态",
        403: "角色已保存到账号库。请在 Starry 设置 → DSH 固定版授权中核对 DSH 角色选择器显示的登记，开启引用维护和角色安装后重试。",
        404: "角色交付不可用或本机资料库不支持安装，请核对账号和 Workspace Host 版本",
        409: "设备账号或安装状态已改变，请核对后重试",
        413: "角色资源超出本机安装限制",
        507: "设备存储空间不足，请清理空间后重试",
      }, undefined, 30 * 60_000));
    if (result.edition_id !== editionId || result.status !== "ready") throw new Error("设备库未确认目标固定版安装完成");
  }

  async roles(after = "", signal?: AbortSignal): Promise<{ roles: { id: string; title: string }[]; next: string }> {
    if (after && !digest.test(after)) throw new Error("Invalid installed role cursor");
    await this.identify(signal);
    const query = `kind=character&limit=25${after ? `&after=${after}` : ""}`;
    const bytes = await WorkspaceEditionReader.#request(this.#host, `library/editions?${query}`, json, 128 << 10, signal, this.#grant);
    const result = decodeObject(bytes);
    const next = result.next_cursor;
    if (!Array.isArray(result.items) || result.items.length > 25 || typeof next !== "string" ||
        (next && (!digest.test(next) || next <= after))) throw new Error("Invalid installed role page");
    let previous = after;
    const roles = [];
    for (const raw of result.items) {
      const item = object(raw);
      if (item.committed !== true || "status" in item || typeof item.last_check !== "string" ||
          !["ready", "damaged", "unknown"].includes(item.last_check) ||
          item.resource_type !== "character" || typeof item.edition_id !== "string" || !digest.test(item.edition_id) ||
          item.edition_id <= previous || typeof item.title !== "string" || [...item.title].length > 256) {
        throw new Error("Invalid installed role row");
      }
      previous = item.edition_id;
      // Selecting a row still loads and verifies the edition. The index cannot
      // assert that the current DSH consumer can run this payload graph.
      if (item.last_check === "ready") roles.push({ id: item.edition_id, title: item.title });
    }
    if (next && (!result.items.length || next !== previous)) throw new Error("Invalid installed role cursor");
    return { roles, next };
  }

  async role(edition: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (!digest.test(edition)) throw new Error("Invalid edition digest");
    await this.identify(signal);
    const path = `library/editions/${edition}`;
    try {
      return decodeObject(await WorkspaceEditionReader.#request(this.#host,
        `${path}/role`, json, editionRoleByteLimit, signal, this.#grant, undefined, {
          400: new EditionProjectionRejected(),
          404: new EditionProjectionRejected(),
          413: "The saved edition exceeds the DSH role byte limit (32 MiB). 请选择符合容量的已安装版本。",
        }));
    } catch (error) {
      if (!(error instanceof EditionProjectionRejected)) throw error;
      let status: Record<string, unknown> | undefined;
      try {
        // Only an exact status from the original library can distinguish a
        // bad graph from capacity-independent projection or transport errors.
        await this.identify(signal);
        status = decodeObject(await WorkspaceEditionReader.#request(this.#host,
          path, json, 16 << 10, signal, this.#grant));
      } catch (statusError) {
        if (signal?.aborted || statusError instanceof EditionHostUnavailable ||
            statusError instanceof EditionHostChanged) throw statusError;
      }
      if (status?.edition_id === edition) {
        if (status.status === "missing") throw new Error("原资料库没有此固定版。请在原库安装同一版本，或在「对话配置 → 角色版本」明确选择另一个已安装版本。");
        if (status.status === "pending") throw new Error("原资料库尚未完成此版本的安装。请等待安装提交后重试。");
        if (status.status === "damaged") throw new Error("此固定版在原资料库中缺件或损坏。请由库管理员用同一版本的备份执行 `starry-cli device backup-repair`，再重试。");
      }
      throw error;
    }
  }

  async compile(edition: string, input: FixedCompileInput, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (!digest.test(edition)) throw new Error("Invalid edition digest");
    const body = fixedCompileBody(input, edition);
    try {
      const response = decodeObject(await WorkspaceEditionReader.#request(this.#host,
        `library/editions/${edition}/compile`, json, 4 << 20, signal, this.#grant, body, {
          400: new FixedCompileError("本机 Rust 编译拒绝了预设、变量或正则，请检查支持的语法"),
          401: new EditionGrantRejected(),
          403: new FixedCompileError("当前配对没有固定版读取权限，请重新配对"),
          404: new FixedCompileError("原资料库缺少此固定版或不支持编译，请核对版本并更新 Workspace Host"),
          413: new FixedCompileError("本机编译请求或结果过大，请缩短预设或引用的文本"),
        }, {
          408: ["request_timeout"],
          503: ["native_unavailable", "edition_resolve_busy"],
        }));
      signal?.throwIfAborted();
      return fixedCompileResult(response, input.blocks);
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof FixedCompileError || error instanceof EditionGrantRejected) throw error;
      if (error instanceof Error) {
        if (error.message === "native_unavailable") throw new FixedCompileError("本机 Rust 编译组件不可用，请检查组件版本并重启 Workspace Host");
        if (error.message === "request_timeout") throw new FixedCompileError("本机 Rust 编译超时，请稍后重试");
        if (error.message === "edition_resolve_busy") throw new FixedCompileError("本机 Rust 编译服务忙，请稍后重试");
      }
      throw new FixedCompileError("无法完成本机 Rust 编译，请检查原 Workspace Host 和配对版本");
    }
  }

  async resolve(edition: string, request: Omit<ResolveInjectionsRequest, "assetLocators">,
    worldInfo?: WorldInfoContext, signal?: AbortSignal): Promise<SnapshotResolveResult> {
    signal?.throwIfAborted();
    if (!digest.test(edition)) throw new Error("Invalid edition digest");
    // Binding and asset selection are owned by the fixed edition on the paired Host.
    const { model, probe, alreadyInjected, alreadyInjectedContent, budget, recall } = request;
    const context = worldInfo === undefined ? undefined : {
      history: worldInfo.history, appendableDepth: worldInfo.appendableDepth,
      personaDescription: worldInfo.personaDescription,
    };
    const body = JSON.stringify({ request: { model, probe, alreadyInjected, alreadyInjectedContent, budget, recall }, worldInfo: context });
    if (Buffer.byteLength(body, "utf8") > editionRoleByteLimit) {
      throw new Error("Workspace edition request exceeds the 32 MiB limit");
    }
    const response = decodeObject(await WorkspaceEditionReader.#request(this.#host,
      `library/editions/${edition}/resolve`, json, editionRoleByteLimit, signal, this.#grant, body, {
        401: new EditionGrantRejected(),
        403: "Workspace Host did not authorize this edition resolve",
        404: "Workspace Host could not find the fixed edition",
        413: "Workspace edition request exceeds the 32 MiB limit",
      }, {
        408: ["request_timeout"],
        503: ["native_unavailable", "edition_resolve_busy"],
      }));
    signal?.throwIfAborted();
    if (response.ok !== true) throw new Error("Invalid Workspace edition resolve response");
    return validateSnapshotResolveResult(response.result, worldInfo !== undefined);
  }

  async blob(edition: string, hash: string, length: number, signal?: AbortSignal): Promise<Buffer> {
    if (!digest.test(edition) || !digest.test(hash) || !Number.isSafeInteger(length) || length < 1 || length > 128 << 20) {
      throw new Error("Invalid edition object address");
    }
    return await this.#checked(`library/editions/${edition}/blobs/${hash}`, hash, length, length, signal);
  }

  async #checked(path: string, expected: string, length: number, limit: number, signal?: AbortSignal): Promise<Buffer> {
    await this.identify(signal);
    const bytes = await WorkspaceEditionReader.#request(this.#host, path, octets, limit, signal, this.#grant);
    if (bytes.length !== length || sha(bytes) !== expected) {
      throw new Error("Workspace edition bytes failed verification");
    }
    return bytes;
  }

  static #request(host: EditionHostIdentity, path: string, contentType: string, limit: number,
    signal?: AbortSignal, grant?: string, body?: string, errors?: Record<number, string | Error>,
    errorCodes?: Record<number, readonly string[]>, timeoutMs = 30_000): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const deadline = AbortSignal.timeout(timeoutMs);
      const abort = signal ? AbortSignal.any([deadline, signal]) : deadline;
      const req = request(`${host.origin}${root}${path}`, {
        method: body === undefined ? "GET" : "POST", agent: false, signal: abort,
        headers: {
          accept: contentType,
          [componentHeader]: host.componentsDigest,
          ...(host.protocolVersion === undefined ? {} : { "x-starry-protocol-version": String(host.protocolVersion) }),
          ...(host.contractDigest ? { "x-starry-contract-digest": host.contractDigest } : {}),
          ...(grant === undefined ? {} : { authorization: `Bearer ${grant}` }),
          ...(body === undefined ? {} : { "content-type": json, "content-length": Buffer.byteLength(body) }),
        },
      }, res => {
        const length = res.headers["content-length"];
        const failureCodes = res.statusCode === undefined ? undefined : errorCodes?.[res.statusCode];
        const responseLimit = failureCodes === undefined ? limit : Math.min(limit, 8 << 10);
        // The engine publishes E15 in its identity body. Only legacy Hosts
        // also echo a workspace component hash on every response.
        const validComponent = res.headers[componentHeader] === host.componentsDigest ||
          (host.protocolVersion === 1 && host.contractDigest === host.componentsDigest &&
            res.headers[componentHeader] === undefined);
        if ((res.statusCode !== 200 && failureCodes === undefined) ||
            !validComponent ||
            res.headers["content-type"]?.split(";", 1)[0] !== contentType || res.headers["content-encoding"] ||
            (length !== undefined && (!/^[0-9]+$/.test(length) || Number(length) > responseLimit))) {
          const message = res.statusCode === undefined || !validComponent
            ? undefined : errors?.[res.statusCode];
          reject(message instanceof Error ? message :
            new Error(message ?? "Workspace Host rejected request or sent an invalid response"));
          res.destroy();
          return;
        }
        let size = 0;
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > responseLimit) {
            reject(new Error("Workspace Host response exceeds its byte bound"));
            res.destroy();
            return;
          }
          chunks.push(chunk);
        });
        res.on("error", () => reject(abort.aborted ? abort.reason : new Error("Workspace Host response interrupted")));
        res.on("end", () => {
          if (!res.complete || (length !== undefined && size !== Number(length))) {
            reject(new Error("Workspace Host response incomplete"));
            return;
          }
          if (abort.aborted) {
            reject(abort.reason);
            return;
          }
          const bytes = Buffer.concat(chunks, size);
          if (failureCodes !== undefined) {
            let code: unknown;
            try { code = decodeObject(bytes).error; } catch { code = undefined; }
            reject(new Error(typeof code === "string" && failureCodes.includes(code)
              ? code : "Workspace Host rejected request or sent an invalid response"));
            return;
          }
          resolve(bytes);
        });
      });
      req.on("error", () => reject(abort.aborted ? abort.reason : new EditionHostUnavailable()));
      req.end(body);
    });
  }
}
