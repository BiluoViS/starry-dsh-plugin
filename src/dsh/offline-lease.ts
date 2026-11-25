import { createPublicKey, verify } from "node:crypto";
import { locatorTarget, type SnapshotGraph } from "./catalog-reader.js";
import type { PluginOAuth } from "./oauth.js";
import type { SnapshotRef } from "./snapshot-cache.js";

export const RENEW_AFTER_MS = 24 * 60 * 60 * 1000;
const MAX_LEASE_MS = 8 * RENEW_AFTER_MS;
const ENCODED = /^[A-Za-z0-9_-]+$/;

export interface LeaseEnvelope {
  token: string;
  publicKey: string;
}

export function leaseGraph(graph: SnapshotGraph) {
  return {
    roots: graph.assetLocators.map(locator => ({ ...locatorTarget(locator), version: graph.versions[locator] })),
    coverage: graph.accessResources,
  };
}

export function leaseEnvelope(raw: unknown): LeaseEnvelope {
  const value = raw as Partial<LeaseEnvelope> | null | undefined;
  if (typeof value?.token !== "string" || value.token.length > 100_000 ||
      typeof value.publicKey !== "string" || value.publicKey.length > 2048 || !ENCODED.test(value.publicKey)) {
    throw new Error("Starry 离线授权格式无效");
  }
  return { token: value.token, publicKey: value.publicKey };
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return "{" + Object.keys(record).sort().map(key => JSON.stringify(key) + ":" + canonical(record[key])).join(",") + "}";
  }
  return JSON.stringify(value);
}

export function verifyLease(
  candidate: LeaseEnvelope,
  expected: { ref: SnapshotRef; graph: SnapshotGraph; grant: string; installation: string },
  now: number,
): { issuedAt: number; expiresAt: number } {
  const invalid = () => new Error("Starry 离线授权无法核验，请联网重新确认");
  const { token, publicKey } = leaseEnvelope(candidate);
  const fields = token.split(".");
  if (fields.length !== 3 || fields.some(field => !ENCODED.test(field))) throw invalid();
  const [header, payload, signature] = fields as [string, string, string];
  const decode = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  const key = createPublicKey({ key: Buffer.from(publicKey, "base64url"), format: "der", type: "spki" });
  const meta = decode(header);
  if (key.asymmetricKeyType !== "rsa" || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048 ||
      meta?.alg !== "RS256" || typeof meta.kid !== "string" || !meta.kid ||
      !verify("RSA-SHA256", Buffer.from(header + "." + payload), key, Buffer.from(signature, "base64url"))) {
    throw invalid();
  }
  const claims = decode(payload);
  if (!claims || claims.iss !== expected.ref.backendId || claims.sub !== expected.ref.accountId ||
      claims.aud !== "starry-dsh:offline-role-use" || claims.token_type !== "role_offline_lease" ||
      claims.snapshot !== expected.ref.id || claims.installation !== expected.installation ||
      JSON.stringify([claims.integration_id, claims.credential_id, claims.grant_version]) !== expected.grant ||
      canonical(claims.graph) !== canonical(leaseGraph(expected.graph)) ||
      !Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp)) throw invalid();
  const issuedAt = claims.iat * 1000;
  const expiresAt = claims.exp * 1000;
  if (issuedAt > now + 5_000 || expiresAt <= issuedAt || expiresAt - issuedAt > MAX_LEASE_MS) throw invalid();
  return { issuedAt, expiresAt };
}

export async function trustedLease(
  auth: PluginOAuth,
  ref: SnapshotRef,
  graph: SnapshotGraph,
  candidate: unknown,
  generation: number,
  now: number,
) {
  const identity = await auth.offlineIdentity(ref.accountId, generation);
  if (!identity) return;
  const envelope = leaseEnvelope(candidate);
  if (!await auth.isTrustedOfflineKey(ref.accountId, envelope.publicKey)) {
    throw new Error("Starry 离线授权签名密钥未受信任，请联网重新确认");
  }
  auth.assertCurrent(generation);
  return verifyLease(envelope, { ref, graph, ...identity }, now);
}
