import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";

const source = readFileSync(new URL("../client/index.js", import.meta.url), "utf8");
const start = source.indexOf("    function StarryRolePageContent(props)");
const end = source.indexOf("    function StarryWindowLayer(props)", start);
assert.ok(start >= 0 && end > start);

for (const kind of ["installed", "recovery", "old-projection", "no-appearance"]) {
  test(`${kind} role details are local metadata and never contact the account library`, () => {
    const target = kind === "installed" ? { kind: "installed_role", pairingId: "a".repeat(64), id: "b".repeat(64) }
      : kind === "no-appearance" ? null : { accountId: "1001", id: "legacy-card", pendingRecovery: kind === "recovery" };
    const summary = { projectionValues: { "starry.role": "Ada", "starry.role-appearance": target } };
    const requests = [];
    const sandbox = { react: { createElement: (type, props, ...children) => ({ type, props, children }) },
      Button: "button", useRoleSummary: () => summary, appearance: () => target, isRoleSession: () => true,
      roleTitle: row => row.projectionValues["starry.role"],
      window: { __DSH_REMOTE_ACCESS__: { owner: false } }, fetch: (...args) => requests.push(args) };
    runInNewContext(source.slice(start, end), sandbox);
    const details = sandbox.StarryRolePageContent({ sessionId: "existing" });
    const versions = sandbox.StarryRoleManagement({ sessionId: "existing", target });
    const view = JSON.stringify([details, versions]);
    assert.match(view, /Ada/);
    assert.match(view, kind === "installed" ? /本机固定版本/ : /历史角色/);
    assert.doesNotMatch(view, /iframe|webview|https?:\/\/|\.webp|data:image|授权页面/);
    assert.deepEqual(requests, []);
  });
}

test("role browsing and selection have no residual cloud image, snapshot or source request", () => {
  assert.doesNotMatch(source, /api[./]starry\.role-(?:source|cover)|action:\s*"versions"/);
  assert.equal(source.split("api/starry.role-background?session=").length, 2, "one fixed-device consumer");
  assert.match(source, /action:\s*"installed-list"/);
});

test("owners can check the current version in the role tab and leaving cancels the result", async () => {
  const edition = "b".repeat(64);
  const target = { kind: "installed_role", id: edition, pairingId: "a".repeat(64) };
  const ref = { current: null };
  let state, dispose, calls = [], respond;
  const sandbox = {
    react: {
      Fragment: "fragment", createElement: (type, props, ...children) => ({ type, props, children }),
      useState: () => [state, value => { state = value; }],
      useRef: () => ref, useEffect: create => { dispose = create(); },
    },
    AbortController, Button: "button", InstalledRolePicker: () => null,
    window: { __DSH_REMOTE_ACCESS__: { owner: false } },
    roleOperation: (input, signal) => { calls.push({ input, signal }); return new Promise(done => { respond = done; }); },
  };
  runInNewContext(source.slice(start, end), sandbox);
  const management = () => sandbox.StarryRoleManagement({ sessionId: "session-current", target, pendingEdits: true });
  assert.doesNotMatch(JSON.stringify(management()), /InstalledRoleCheck|检查当前版本/);
  sandbox.window.__DSH_REMOTE_ACCESS__.owner = true;
  const control = management().children[2].children[0];
  assert.equal(control.type.name, "InstalledRoleCheck");
  assert.equal(calls.length, 0);
  const draw = () => control.type(control.props);
  const verify = draw().children[0].props.onClick;
  const request = verify();
  assert.equal(JSON.stringify(calls[0].input), '{"action":"installed-check","sourceId":"session-current"}');
  respond({ status: "readable", editionId: edition });
  await request;
  assert.match(state.message, /可读取.*运行仍须/);
  const late = verify();
  dispose();
  assert.equal(calls[1].signal.aborted, true);
  respond({ status: "readable", editionId: "c".repeat(64) });
  await late;
  assert.match(state.message, /正在检查/);
});


test("installed backdrop reads only its session, isolates late bytes and honors per-session preferences", async () => {
  const roles = { a: { kind: "installed_role", pairingId: "a".repeat(64), id: "b".repeat(64) }, b: { kind: "installed_role", pairingId: "a".repeat(64), id: "c".repeat(64) }, legacy: { pendingRecovery: true } };
  const calls = [], urls = [], revoked = [], storage = new Map(), listeners = new Map();
  let next, cleanup, timer, image, status = 200, delayBlob;
  const events = { addEventListener: (e, fn) => listeners.set(e,fn), removeEventListener: e => listeners.delete(e) };
  const sandbox = { react: {
    useState: () => [image,v => { image=v; }], useSyncExternalStore: (_sub,read) => read(),
    useEffect: fn => { next = fn; }, createElement: (type, props) => ({ type, props }),
  }, Button: "button", appearance: v => v, useRoleSummary: (_, id) => roles[id], createPortal: v => v,
  window: { ...events, __DSH_REMOTE_ACCESS__: { owner: true }, localStorage: { getItem: k => storage.get(k), setItem: (k,v) => storage.set(k,v) },
    setTimeout: fn => { timer=fn; return 1; }, clearTimeout: () => { timer=null; }, dispatchEvent: () => {} },
  document: { ...events, hidden: false }, CustomEvent: class {}, AbortController,
  URL: { createObjectURL: () => { const url = `blob:${urls.length}`; urls.push(url); return url; }, revokeObjectURL: u => revoked.push(u) },
  fetch: async (url, init) => { calls.push([url, init]); return { status, blob: () => delayBlob || Promise.resolve({ type: "image/png" }) }; } };
  runInNewContext(source.slice(source.indexOf("    var backdropPreferenceEvent"), start),sandbox);
  const draw = id => sandbox.InstalledRoleBackdrop({ sessionId: id });
  const mount = id => { const first = draw(id); cleanup?.(); cleanup = next(); return first; };
  const flush = () => new Promise(setImmediate);
  mount("legacy"); assert.equal(timer, undefined); assert.equal(calls.length, 0);
  sandbox.window.__DSH_REMOTE_ACCESS__.owner=false; mount("a"); assert.equal(calls.length,0); assert.equal(timer,undefined);
  sandbox.window.__DSH_REMOTE_ACCESS__.owner=true; mount("a"); timer(); await flush();
  assert.equal(calls[0][0],"api/starry.role-background?session=a"); assert.equal(calls[0][1].credentials,"same-origin");
  assert.equal(draw("a").props.src,"blob:0");
  status=403; listeners.get("focus")(); await flush(); assert.equal(draw("a"),null); assert.deepEqual(revoked,["blob:0"]);
  status=200; let finish; delayBlob=new Promise(done => { finish=done; }); listeners.get("focus")(); await flush();
  assert.equal(mount("b"),null); finish({ type: "image/png" }); await flush(); assert.equal(draw("b"),null);
  delayBlob=null; timer(); await flush(); assert.equal(draw("b").props.src,"blob:1");
  const toggle = id => sandbox.InstalledBackdropToggle({ sessionId: id }).props;
  assert.equal(toggle("b")["aria-pressed"],true); toggle("b").onClick(); assert.equal(toggle("b")["aria-pressed"],false);
  assert.equal(mount("b"),null); assert.equal(timer,null); assert.equal(toggle("a")["aria-pressed"],true);
  assert.deepEqual(urls,revoked);
});
