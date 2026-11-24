import assert from "node:assert/strict";
import { mkdtemp, realpath, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { accountLibrary } from "../lib/dsh/catalog-reader.js";
import { documentsDirectory, prepareRoleWorkspace, ROLE_WORKSPACE_ROUTE } from "../lib/dsh/role-workspace.js";

const cardId = "20000000-0000-4000-8000-000000000001";
function role(accountId = "1001", id = cardId) {
  return {
    version: 2, title: "角色", backendId: "https://api.starry.example", accountId,
    assetLocators: [`${accountLibrary(accountId)}#character/${id}`], expectedVersions: {},
  };
}

function request(selection) {
  return new Request(`https://dsh.example${ROLE_WORKSPACE_ROUTE}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(selection),
  });
}

test("Documents lookup follows Windows folder redirection and preserves Unicode", async () => {
  assert.equal(await documentsDirectory("win32", async (command, args) => {
    assert.equal(command, "powershell.exe");
    assert.match(args.at(-1), /::MyDocuments/);
    return "D:\\OneDrive\\文档\r\n";
  }), "D:\\OneDrive\\文档");
  await assert.rejects(documentsDirectory("win32", async () => "\r\n"), /unavailable/);
});

test("same character keeps its directory across concurrent launches, renames and saves", async t => {
  const root = await mkdtemp(join(tmpdir(), "starry-role-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const docs = join(await realpath(root), "Documents");
  const registered = new Map();
  const registry = { async create(path, title) {
    if (!registered.has(path)) registered.set(path, { id: String(registered.size + 1), title });
    return registered.get(path);
  } };
  async function open(selection) {
    const response = await prepareRoleWorkspace(request(selection), registry, assert.fail, async () => docs);
    assert.equal(response.status, 200);
    return (await response.json()).workspaceId;
  }
  const original = role();
  const [first, second] = await Promise.all([open(original), open(original)]);
  assert.equal(first, second);
  assert.equal(await open({ ...original, title: "新名字", expectedVersions: { [original.assetLocators[0]]: "9" } }), first);
  assert.notEqual(await open(role("1002")), first);
  assert.notEqual(await open(role("1001", "20000000-0000-4000-8000-000000000002")), first);
  assert.notEqual(await open({ ...original, backendId: "https://other.starry.example" }), first);
  const roles = join(docs, "Starry", "角色工作区");
  assert.equal((await readdir(roles)).length, 4);
  for (const path of registered.keys()) {
    assert.equal(dirname(path), roles);
    assert.match(path, /[a-f0-9]{64}$/);
  }
});

test("invalid identifiers and redirected managed directories are never registered", async t => {
  const root = await mkdtemp(join(tmpdir(), "starry-role-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const registry = { create: () => assert.fail("must not register") };
  const invalid = await prepareRoleWorkspace(request(role("1001", "../outside")), registry, assert.fail,
    async () => assert.fail("must validate before resolving Documents"));
  assert.equal(invalid.status, 400);
  await symlink(tmpdir(), join(root, "Starry"), "junction");
  const warnings = [];
  const blocked = await prepareRoleWorkspace(request(role()), registry, error => warnings.push(error), async () => root);
  assert.equal(blocked.status, 500);
  assert.match(String(warnings[0]), /not a directory/);
});
