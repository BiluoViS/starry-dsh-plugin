import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { homedir } from "node:os";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { accountLibrary, locatorTarget } from "../lib/dsh/catalog-reader.js";
import { parseRoleIdentity, ROLE_RECORD, ROLE_SCHEMA } from "../lib/dsh/role.js";

const sha = value => createHash("sha256").update(value).digest("hex");
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const JSONL = /^session\.v4\.jsonl(?:\.zstd)?$/;
const MAX_LOG = 256 * 1024 * 1024;

function options(argv) {
  const result = new Map();
  for (let index = 0; index < argv.length; index++) {
    const key = argv[index];
    const withValue = ["--home", "--profile", "--archive-list", "--output", "--native-host", "--isolated-from",
      "--reviewed-digest"].includes(key);
    if ((!withValue && key !== "--apply") || result.has(key)) throw new Error(`Unexpected argument: ${key}`);
    const value = withValue ? argv[++index] : true;
    if (withValue && (!value || value.startsWith("--"))) throw new Error(`Missing argument: ${key}`);
    result.set(key, value);
  }
  for (const key of ["--home", "--profile", "--output"]) {
    if (!isAbsolute(result.get(key) ?? "")) throw new Error(`Pass an absolute ${key}`);
  }
  return result;
}

function decodeFrames(bytes) {
  const chunks = [];
  let size = 0;
  let nativeHeader = false;
  for (let offset = 0; offset < bytes.length;) {
    const { buffer, engine } = zstdDecompressSync(bytes.subarray(offset), {
      info: true, maxOutputLength: MAX_LOG - size,
    });
    if (!Number.isSafeInteger(engine.bytesWritten) || engine.bytesWritten <= 0) throw new Error("Missing zstd frame length");
    chunks.push(buffer);
    if (offset === 0) nativeHeader = buffer.indexOf(10) === buffer.length - 1;
    offset += engine.bytesWritten;
    size += buffer.length;
    if (size >= MAX_LOG) throw new Error("Session log exceeds the migration limit");
  }
  return { plain: Buffer.concat(chunks, size), nativeHeader };
}

function missingSkillIDs(events) {
  return events.filter(event => event.type === "user/message" && event.data?.role === "user" &&
    event.data.id === undefined && event.data.source?.kind === "skill-invocation" &&
    event.data.source.form === "instructions" && typeof event.data.source.name === "string" &&
    Array.isArray(event.data.content) && event.data.content.every(item => item?.type === "text"))
    .map(event => event.seq);
}

function repairedFrames(plain, item) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const missing = new Set(item.repair.missingSkillMessageIds);
  const lines = decoder.decode(plain).slice(0, -1).split("\n");
  const used = new Set(lines.slice(1).map(line => JSON.parse(line).data?.id).filter(id => typeof id === "string"));
  return Buffer.concat(lines.map((line, index) => {
    if (index && missing.has(index - 1)) {
      const event = JSON.parse(line);
      if (event.seq !== index - 1 || missingSkillIDs([event]).length !== 1) throw new Error("Skill repair evidence changed");
      const raw = sha(`starry-skill-id\0${item.id}\0${event.seq}\0${line}`).slice(0, 32);
      const id = `${raw.slice(0, 8)}-${raw.slice(8, 12)}-8${raw.slice(13, 16)}-a${raw.slice(17, 20)}-${raw.slice(20)}`;
      if (used.has(id)) throw new Error("Generated message ID already exists");
      used.add(id);
      event.data.id = id;
      line = JSON.stringify(event);
    }
    return zstdCompressSync(Buffer.from(line + "\n"));
  }));
}

async function logs(root) {
  const found = [];
  for (const group of await readdir(root, { withFileTypes: true })) {
    if (!group.isDirectory() || group.isSymbolicLink()) continue;
    for (const session of await readdir(join(root, group.name), { withFileTypes: true })) {
      if (!session.isDirectory() || session.isSymbolicLink() || !ID.test(session.name)) continue;
      const directory = join(root, group.name, session.name);
      const candidates = (await readdir(directory, { withFileTypes: true })).filter(file =>
        file.isFile() && !file.isSymbolicLink() && JSONL.test(file.name));
      if (candidates.length > 1) throw new Error(`Multiple current logs for ${session.name}`);
      if (candidates.length === 1) found.push(join(directory, candidates[0].name));
    }
  }
  return found.sort();
}

function assertDesktopStopped() {
  if (process.platform !== "darwin") throw new Error("Live migration is currently supported on the verified macOS host only");
  const rows = execFileSync("/bin/ps", ["-axo", "pid=,comm="], { encoding: "utf8" }).trim().split("\n");
  if (rows.some(row => {
    const match = /^\s*(\d+)\s+(.+)$/.exec(row);
    if (!match || Number(match[1]) === process.pid) return false;
    return /(?:^|\/)DeepSeek Harness(?: Helper(?: \([^)]*\))?)?$|(?:^|\/)dsh$/i.test(match[2]);
  })) throw new Error("Close the official DeepSeek Harness app and CLI before applying to the live profile");
}

function legacyRecord(data, selectedProfile, digest) {
  if (data?.version !== 2 || !object(data.snapshot) || !Array.isArray(data.assetLocators) ||
      typeof data.title !== "string" || !data.title.trim()) return null;
  if (typeof data.snapshot.profileId !== "string" || resolve(data.snapshot.profileId) !== selectedProfile) return null;
  try {
    const candidates = data.assetLocators.filter(locator => typeof locator === "string" && locator.includes("#character/"));
    if (candidates.length !== 1 || !candidates[0].startsWith(accountLibrary(data.snapshot.accountId) + "#")) return null;
    const { id } = locatorTarget(candidates[0]);
    const identity = parseRoleIdentity({ backendId: data.snapshot.backendId, accountId: data.snapshot.accountId, characterId: id });
    return { schema: ROLE_SCHEMA, schemaVersion: 1, status: "unverified", identity,
      titleAtSelection: Array.from(data.title.trim()).slice(0, 128).join(""),
      operationId: `migration-${digest.slice(0, 40)}`, sourceDigest: digest };
  } catch {
    return null;
  }
}

async function inspect(path, profile, workspaces, archived, archiveList) {
  if ((await lstat(path)).size >= MAX_LOG) throw new Error("Session log exceeds the migration limit");
  const bytes = await readFile(path);
  const digest = sha(bytes);
  const { plain, nativeHeader } = path.endsWith(".zstd") ? decodeFrames(bytes) : { plain: bytes, nativeHeader: true };
  const text = new TextDecoder("utf-8", { fatal: true }).decode(plain);
  if (!text.endsWith("\n")) throw new Error("Incomplete session log tail");
  const [header, ...events] = text.trimEnd().split("\n").filter(Boolean).map(line => JSON.parse(line));
  if (header?.type !== "session" || header.version !== 4 || header.id !== basename(dirname(path))) throw new Error("Bad session header");
  const last = events.findLast(event => event.type === ROLE_RECORD);
  if (!last) return null;
  if (typeof last.data?.snapshot?.profileId === "string" && resolve(last.data.snapshot.profileId) !== profile &&
      last.data.schema !== ROLE_SCHEMA) return null;
  const record = last.data?.schema === ROLE_SCHEMA ? null : legacyRecord(last.data, profile, sha(JSON.stringify(last.data)));
  const source = archiveList.get(header.id);
  const missing = missingSkillIDs(events);
  const repair = path.endsWith(".zstd") && (!nativeHeader || missing.length) ? {
    reframeHeader: !nativeHeader, missingSkillMessageIds: missing,
  } : undefined;
  if (repair && (!record || source || events.some((event, index) => event.seq !== index))) {
    if (source) throw new Error(`Archive candidate requires separate log recovery: ${header.id}`);
    return { id: header.id, path, digest, role: "needs-recovery", cwd: null, archive: false, attach: false,
      workspace: "needs-recovery", reason: "旧角色日志不能安全地自动恢复" };
  }
  if (source && (!record || source.turns !== events.filter(event => event.type === "turn/start").length ||
      source.requestId !== last.data.requestId || source.createdAt !== new Date(header.createdAt).toISOString())) {
    if (last.data?.schema !== ROLE_SCHEMA || !archived.has(header.id)) throw new Error(`Archive evidence changed: ${header.id}`);
  }
  const existing = Object.entries(workspaces).filter(([, workspace]) => workspace.sessionIds?.includes(header.id));
  let cwd = null;
  if (typeof header.cwd === "string" && isAbsolute(header.cwd)) {
    try {
      const canonical = await realpath(header.cwd);
      if ((await stat(canonical)).isDirectory()) cwd = canonical;
    } catch (error) {
      if (!["ENOENT", "ENOTDIR", "EACCES"].includes(error.code)) throw error;
    }
  }
  const conflict = existing.length > 1 || existing.length === 1 && existing[0][1].path !== cwd;
  const attach = Boolean(!conflict && !existing.length && cwd &&
    (record || last.data?.schema === ROLE_SCHEMA && last.data?.identity));
  const role = record ? "mark-unverified" : last.data?.schema === ROLE_SCHEMA ? "already-migrated" : "needs-recovery";
  return { id: header.id, path, digest, role, record, ...(repair ? { repair } : {}),
    cwd, archive: Boolean(source) && !archived.has(header.id),
    attach, workspace: conflict || !cwd ? "needs-recovery" : attach ? "attach-original-cwd" : existing[0]?.[0] ?? "unchanged" };
}

async function apply(plan, roots, nativeRoot, backup, beforeWrite = () => {}) {
  const { home, sessionRoot, workspaceFile, workspaceDigest } = roots;
  const module = name => import(join(nativeRoot, name, "lib/index.js"));
  const [{ Context }, { Session, appendPluginRecord }, persistence, { Storage },
    storageJSON, domain, { WorkspaceRegistry }] = await Promise.all([
    module("cordis"), module("dsh-session"), module("dsh-session-persistence-jsonl"), module("dsh-storage"),
    module("dsh-storage-json"), module("dsh-storage-domain"), module("dsh-workspace"),
  ]);
  const changing = plan.filter(item => item.record || item.attach || item.archive);
  if (sha(await readFile(workspaceFile)) !== workspaceDigest) throw new Error("Workspace changed after preflight");
  const copies = [[workspaceFile, workspaceDigest], ...changing.map(item => [item.path, item.digest])];
  await mkdir(backup, { mode: 0o700 });
  const manifest = [];
  for (const [source, digest] of copies) {
    if (sha(await readFile(source)) !== digest) throw new Error(`Source changed after preflight: ${basename(dirname(source))}`);
    const path = relative(home, source);
    const target = join(backup, path);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await copyFile(source, target, constants.COPYFILE_EXCL);
    if (sha(await readFile(target)) !== digest) throw new Error("Backup verification failed");
    manifest.push({ path, sha256: digest });
  }
  await writeFile(join(backup, "sha256.json"), JSON.stringify(manifest, null, 2), { flag: "wx", mode: 0o600 });

  const context = new Context();
  const fibers = [];
  const mount = async (plugin, config) => {
    const fiber = context.plugin(plugin, config);
    fibers.push(fiber);
    await fiber;
  };
  const applied = [];
  const blocked = [];
  const repaired = [];
  try {
    await mount(persistence, { root: sessionRoot, compression: "zstd" });
    await mount(Storage);
    await mount(storageJSON, { root: dirname(workspaceFile) });
    await mount(domain, { backend: "json" });
    await mount(WorkspaceRegistry);
    const writer = context.get("sessionPersistence"), registry = context.get("workspaceRegistry");
    if (!writer || !registry) throw new Error("Official host persistence and workspace services are unavailable");
    const writable = [];
    for (const item of changing) {
      if (item.repair) {
        const stagedRoot = await mkdtemp(join(dirname(backup), ".checked-repair-"));
        const staging = new Context();
        try {
          const original = await readFile(item.path);
          if (sha(original) !== item.digest) throw new Error("Session changed after repair preflight");
          const { plain } = decodeFrames(original);
          const candidate = repairedFrames(plain, item);
          const stagedPath = join(stagedRoot, relative(sessionRoot, item.path));
          await mkdir(dirname(stagedPath), { recursive: true, mode: 0o700 });
          await writeFile(stagedPath, candidate, { flag: "wx", mode: 0o600 });
          await staging.plugin(persistence, { root: stagedRoot, compression: "zstd" });
          const handle = await staging.sessionPersistence.open(item.id, "read");
          try { await handle.read(); }
          finally { await handle.close(); }
          beforeWrite();
          if (sha(await readFile(item.path)) !== item.digest) throw new Error("Session changed before repair");
          const temporary = `${item.path}.starry-migration-${item.digest.slice(0, 16)}.tmp`;
          await writeFile(temporary, candidate, { flag: "wx", mode: 0o600 });
          try { await rename(temporary, item.path); }
          finally { await rm(temporary, { force: true }); }
          repaired.push({ id: item.id, ...item.repair });
        } catch (error) {
          if (error?.name !== "SessionPersistenceCorruptionError") throw error;
          blocked.push({ id: item.id, reason: "修复后的日志仍不符合宿主规则；保留原日志和成员登记" });
          continue;
        } finally {
          await staging.fiber.dispose();
          await rm(stagedRoot, { recursive: true, force: true });
        }
      }
      try {
        const handle = await writer.open(item.id, "read");
        try { await handle.read(); }
        finally { await handle.close(); }
        writable.push(item);
      } catch (error) {
        if (item.archive || error?.name !== "SessionPersistenceCorruptionError") throw error;
        blocked.push({ id: item.id, reason: "宿主日志验证未通过；保留原日志和成员登记" });
      }
    }
    for (const item of writable) {
      beforeWrite();
      if (item.record) {
        const handle = await writer.open(item.id, "write");
        try {
          const { events, eventState } = await handle.read();
          const last = events.findLast(event => event.type === ROLE_RECORD);
          if (!last || sha(JSON.stringify(last.data)) !== item.record.sourceDigest) throw new Error(`Role changed: ${item.id}`);
          const session = Session.fromRestore(item.id, events, handle.header, handle.inheritedEventCount, eventState, []);
          appendPluginRecord(session, ROLE_RECORD, item.record);
          await handle.append(session.snapshotEvents().slice(events.length));
          await handle.flush();
        } finally { await handle.close(); }
      }
      if (item.attach) {
        const workspace = registry.list().find(candidate => candidate.path === item.cwd)
          ?? await registry.create(item.cwd, basename(item.cwd));
        await workspace.attachSession(item.id);
        if (!workspace.sessionIds.includes(item.id)) throw new Error(`Host did not confirm membership: ${item.id}`);
      }
      if (item.archive) {
        await registry.archiveSession(item.id);
        if (!registry.archivedSessionIds.includes(item.id)) throw new Error(`Host did not confirm archive: ${item.id}`);
      }
      applied.push(item.id);
    }
  } finally {
    for (const fiber of fibers.reverse()) await fiber.dispose();
  }
  return { applied, blocked, repaired };
}

const args = options(process.argv.slice(2));
const home = await realpath(args.get("--home"));
const profile = resolve(args.get("--profile"));
const output = resolve(args.get("--output"));
const roots = { home, sessionRoot: join(home, "sessions"), workspaceFile: join(home, "storages", "workspace.json") };
const workspaceBytes = await readFile(roots.workspaceFile);
roots.workspaceDigest = sha(workspaceBytes);
const workspace = JSON.parse(workspaceBytes);
if (!object(workspace.tables?.workspaces) || !Array.isArray(workspace.global?.archivedSessionIds)) throw new Error("Workspace registry schema changed");
const values = args.has("--archive-list") ? JSON.parse(await readFile(args.get("--archive-list"), "utf8")) : [];
if (!Array.isArray(values) || values.some(item => !ID.test(item?.id) || !Number.isSafeInteger(item.turns) ||
    typeof item.requestId !== "string" || typeof item.createdAt !== "string")) throw new Error("Invalid archive evidence file");
const archiveList = new Map(values.map(item => [item.id, item]));
if (values.length !== archiveList.size) throw new Error("Duplicate archive IDs");
const archived = new Set(workspace.global.archivedSessionIds);
const plan = [];
for (const path of await logs(roots.sessionRoot)) {
  const item = await inspect(path, profile, workspace.tables.workspaces, archived, archiveList);
  if (item) plan.push(item);
}
if (new Set(plan.map(item => item.id)).size !== plan.length) throw new Error("Duplicate Starry session IDs");
for (const id of archiveList.keys()) if (!plan.some(item => item.id === id)) throw new Error(`Archive ID was not found in the selected profile: ${id}`);
await mkdir(output, { recursive: true, mode: 0o700 });
const report = plan.map(({ path, record, ...item }) => ({ ...item, relativeLog: relative(home, path) }));
const reviewedDigest = sha(JSON.stringify({ profile, workspaceDigest: roots.workspaceDigest, sessions: report }));
await writeFile(join(output, "dry-run.json"), JSON.stringify(report, null, 2), { flag: "wx", mode: 0o600 });
if (args.has("--apply")) {
  const nativeRoot = args.get("--native-host");
  const source = args.get("--isolated-from") && await realpath(args.get("--isolated-from"));
  const live = args.has("--reviewed-digest");
  if (!isAbsolute(nativeRoot ?? "") || source && live) throw new Error("Pass official host modules and exactly one apply mode");
  if (live) {
    const expectedHome = await realpath(join(homedir(), ".dsh"));
    if (!args.has("--archive-list") || home !== expectedHome || !profile.startsWith(join(home, "profiles") + "/") ||
        args.get("--reviewed-digest") !== reviewedDigest) throw new Error("Live data differs from the reviewed dry-run or profile");
    if (output === home || output.startsWith(home + "/")) throw new Error("Keep live migration backup outside DSH data");
    assertDesktopStopped();
  } else if (!source || home === source || !relative(home, source).startsWith("..") ||
      !relative(source, home).startsWith("..") || !profile.startsWith(join(source, "profiles") + "/")) {
    throw new Error("Rehearsal requires a separate copy of the selected profile");
  }
  for (const scope of [roots.sessionRoot, dirname(roots.workspaceFile)]) {
    if (await realpath(scope) !== scope) throw new Error("Refusing symlinked session or workspace storage");
  }
  const result = await apply(plan, roots, nativeRoot, join(output, "backup"), live ? assertDesktopStopped : undefined);
  await writeFile(join(output, "receipt.json"), JSON.stringify({ ...result, workspaceDigest: sha(await readFile(roots.workspaceFile)) }, null, 2),
    { flag: "wx", mode: 0o600 });
}
console.log(JSON.stringify({ planned: plan.length, markUnverified: plan.filter(item => item.record).length,
  attach: plan.filter(item => item.attach).length, archive: plan.filter(item => item.archive).length,
  repair: plan.filter(item => item.repair).length,
  recovery: plan.filter(item => item.role === "needs-recovery" || item.workspace === "needs-recovery").length,
  reviewedDigest, output }));
