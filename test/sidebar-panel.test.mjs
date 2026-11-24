import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { createHash, webcrypto } from "node:crypto";
import test from "node:test";
import { Context, symbols } from "@deepseek-ai/cordis";

const clientSource = readFileSync(new URL("../client/index.js", import.meta.url), "utf8");

function loadClient(savedUrl, stored = new Map(), desktop = null, runtime = {}) {
  let api;
  if (savedUrl) stored.set("@starry/dsh-plugin/web-url:v2", savedUrl);
  const listeners = new Map();
  const refs = [];
  const cleanups = [];
  const jsx = (type, props) => ({ type, props });
  const react = { useState: value => [
    typeof value === "function" ? value() : value,
    () => {},
  ],
    useMemo: compute => compute(),
    useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
    useRef: value => { const ref = { current: value }; refs.push(ref); return ref; },
    useEffect: effect => { const cleanup = effect(); if (cleanup) cleanups.push(cleanup); },
  };
  runInNewContext(clientSource, {
    URL,
    URLSearchParams,
    TextEncoder,
    CustomEvent: class {
      constructor(type, options) { this.type = type; this.detail = options.detail; }
    },
    Promise,
    AbortController,
    console,
    fetch: runtime.fetch,
    document: runtime.document,
    ResizeObserver: runtime.ResizeObserver,
    Date: runtime.Date || Date,
    window: {
      dshDesktop: desktop,
      crypto: runtime.crypto,
      indexedDB: runtime.indexedDB,
      location: runtime.location,
      btoa,
      setTimeout: runtime.setTimeout || setTimeout,
      clearTimeout,
      sessionStorage: {
        getItem: key => stored.get("session:" + key),
        setItem: (key, value) => stored.set("session:" + key, value),
      },
      setInterval: runtime.setInterval || (() => 1),
      clearInterval: runtime.clearInterval || (() => {}),
      addEventListener: (name, listener) => listeners.set(name, listener),
      removeEventListener: name => listeners.delete(name),
      dispatchEvent: event => listeners.get(event.type)?.(event),
      localStorage: {
        getItem: key => stored.get(key), setItem: (key, value) => stored.set(key, value),
        removeItem: key => stored.delete(key),
      },
      __ModuleLoader__: { load: entry => {
        api = entry.factory(name => {
          if (name === "react") return { ...react, ...runtime.react };
          if (name === "react-dom") return { createPortal: (child, container) => ({ child, container }) };
          if (name === "react/jsx-runtime") return { jsx, jsxs: jsx, Fragment: "Fragment" };
          if (name === "@deepseek-ai/dsh-client-ui-primitives") return {
            relativeTime: () => ({ unit: "now", n: 0 }),
            IconTriangleRightFillRegular: "triangle", IconNewChatOutlineRegular: "new-chat",
            IconPinFillRegular: "pin", StateDot: "state-dot",
          };
          throw new Error(`Unexpected require: ${name}`);
        });
      } },
    },
  });
  return Object.assign(api, { stored, listeners, refs, cleanups });
}

function registerClient(api) {
  const registrations = new Map();
  const pendingSettings = [];
  const cleanups = [];
  const ctx = {
    slots: testSlots(registrations),
    effect: effect => { const cleanup = effect(); if (cleanup) cleanups.push(cleanup); return cleanup; },
    inject: (services, apply) => pendingSettings.push({ services, apply: values => apply({ ...ctx, ...values }) }),
    layout: { selectPanel: id => { ctx.selected = id; } },
  };
  assert.equal(api.apply(ctx), undefined, "Cordis apply must not return a disposer");
  return { registrations, pendingSettings, ctx, cleanups };
}

function testSlots(registrations, native = {}) {
  const ledger = new Map(), listeners = new Map();
  const slots = {
    inject: (_name, register) => register(),
    subscribe: (name, listener) => {
      const set = listeners.get(name) || new Set();
      listeners.set(name, set); set.add(listener);
      return () => set.delete(listener);
    },
    entries: name => ledger.get(name) || [],
    entriesOfSlot: name => {
      const entries = slots.entries(name);
      return name === "sidebar.workspaces" ? entries.slice(0, 1) : entries;
    },
    register: (options, renderer) => {
      const key = `${options.name}:${options.key || options.id}`;
      const entry = { ...options, options, component: renderer };
      const entries = [...slots.entries(options.name), entry]
        .sort((a, b) => (a.options.priority || 0) - (b.options.priority || 0));
      ledger.set(options.name, entries);
      registrations.set(key, { options, renderer });
      const notify = () => queueMicrotask(() => listeners.get(options.name)?.forEach(fn => fn()));
      notify();
      return () => {
        ledger.set(options.name, slots.entries(options.name).filter(value => value !== entry));
        if (registrations.get(key)?.renderer === renderer) registrations.delete(key);
        notify();
      };
    },
  };
  slots.disposeNative = slots.register({ name: "sidebar.workspaces", children: {
    "sidebar.workspaces.directoryFlow": { kind: "single", scope: "root" },
    "sidebar.workspaces.session.row.action": { kind: "list", scope: "root" },
  }, ...native }, native.component || (() => null));
  return slots;
}

function renderSidebar(registrations, props = {}) {
  const entry = registrations.get("sidebar.workspaces:undefined").renderer(props);
  const role = entry.props.roleProps;
  return entry.type({ ...entry.props,
    useSessions: select => select(role.sessions.getSnapshot()),
    useWorkspaces: select => select(role.workspaces.getSnapshot()),
    useStore: select => select({ sessionOrderByAccount: {}, archivedFilter: "all" }),
    actions: {}, t: key => key, ...props,
  });
}

test("official sidebar entry and main panel register without settings or remote access", () => {
  const { registrations, pendingSettings } = registerClient(loadClient());
  assert.equal(registrations.get("sidebar.panellist:starry").options.id, "starry");
  assert.equal(registrations.get("sidebar.panellist:starry").options.label(), "Starry");
  assert.equal(registrations.get("main:starry").options.key, "starry");
  assert.equal(pendingSettings.length, 2);
  assert.equal(registrations.has("settings.plugin.item"), false);
});

test("role entry creates an ordinary session, requires plugin acceptance, then navigates", async () => {
  const calls = [];
  const role = { version: 2, title: "Ada", backendId: "https://api.starry.example", accountId: "1001",
    assetLocators: ["account:alice#character/ada"], expectedVersions: {} };
  let workspaceAvailable = true;
  const api = loadClient("https://starry.example/", new Map(), null, {
    fetch: async (url, options) => {
      assert.equal(url, "api/starry.role-workspace");
      assert.equal(options.method, "POST");
      assert.deepEqual(JSON.parse(options.body), role);
      calls.push("workspace");
      return workspaceAvailable
        ? Response.json({ workspaceId: "role-workspace" })
        : Response.json({ message: "无法准备角色工作区" }, { status: 500 });
    },
  });
  const { registrations, pendingSettings } = registerClient(api);
  const page = registrations.get("main:starry").renderer();
  const frame = page.props.children.at(-1);
  const replies = [];
  const child = { postMessage: value => {
    if (value.ok) calls.push("acknowledged");
    replies.push(value);
  } };
  frame.props.ref.current = { contentWindow: child };
  let accepted = true;
  const operation = pendingSettings.find(entry => entry.services.includes("sessions"));
  operation.apply({
    workspaces: { list: { getSnapshot: () => ({ phase: "ready", items: [
      { workspaceId: "selected-workspace", sessionIds: ["active"] },
      { workspaceId: "other-workspace", sessionIds: ["recent"] },
    ] }) } },
    sessions: {
      list: { getSnapshot: () => ({ phase: "ready", ids: ["active", "recent"], byId: {
        active: { id: "active", retainedBy: { mainView: 1 }, updatedAt: 1 },
        recent: { id: "recent", retainedBy: {}, updatedAt: 2 },
      } }), subscribe: () => () => {} },
      create: async options => { assert.equal(options.workspaceId, "role-workspace"); calls.push("create"); return "normal-session"; },
      using: async (id, options, callback) => {
        assert.equal(id, "normal-session");
        assert.equal(options.source, "controllerOperation");
        await callback({ ready: Promise.resolve({
          session: { rename: async title => { calls.push(`rename:${title}`); return { ok: true }; } },
        }) });
        calls.push("released");
      },
    },
    remote: { commands: { execute: async (id, line, attachments) => {
      assert.equal(id, "normal-session");
      const input = JSON.parse(line.substring("/starry-role ".length));
      assert.equal(input.version, 2);
      if (input.action === "submit") assert.deepEqual(input.role, role);
      assert.equal(attachments.length, 0);
      calls.push(input.action);
      return { ok: true, value: { result: accepted
        ? { kind: "success", text: JSON.stringify({ status: input.action === "submit" ? "ready" : "committed" }) }
        : { kind: "error", text: "角色库不可用" } } };
    } } },
    uiWorkspace: { openSession: id => { calls.push(`open:${id}`); } },
  });
  assert.equal(registrations.has("sidebar.session.action:starry-roles"), true);
  const receive = api.listeners.get("message");
  const event = { source: child, origin: "https://starry.example", data: {
    type: "starry.conversation.start", version: 1, requestId: "request-1", role,
  } };
  receive(event);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ["workspace", "create", "submit", "commit", "rename:Ada", "released", "acknowledged", "open:normal-session"]);
  assert.equal(replies.at(-1).ok, true);
  calls.length = 0;
  accepted = false;
  receive({ ...event, data: { ...event.data, requestId: "request-2" } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ["workspace", "create", "submit"]);
  assert.equal(replies.at(-1).ok, false);
  assert.equal(replies.at(-1).message, "角色库不可用");
  receive({ ...event, origin: "https://attacker.example" });
  assert.deepEqual(calls, ["workspace", "create", "submit"], "foreign page cannot launch a role session");
  calls.length = 0;
  workspaceAvailable = false;
  receive({ ...event, data: { ...event.data, requestId: "request-3" } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ["workspace"], "failed provisioning cannot use an existing project");
  assert.equal(replies.at(-1).message, "无法准备角色工作区");
});

test("retries and a reloaded page reuse the same receiving session while preparation continues", async () => {
  const stored = new Map();
  const role = { version: 2, title: "Ada", backendId: "https://api.starry.example", accountId: "1001",
    assetLocators: ["account:alice#character/ada"], expectedVersions: {} };
  let prepared = 0, created = 0, submits = 0, commits = 0, renamed = 0, opened = 0, completeStatus;
  const gate = new Promise(resolve => { completeStatus = resolve; });
  const operation = {
    workspaces: { list: { getSnapshot: () => ({ phase: "ready", items: [{ workspaceId: "only-workspace", sessionIds: [] }] }) } },
    sessions: {
      list: { getSnapshot: () => ({ phase: "ready", ids: ["receiving"], byId: {} }) },
      create: async options => { assert.equal(options.workspaceId, "role-workspace"); created++; return "receiving"; },
      using: async (_id, _options, use) => use({ ready: Promise.resolve({
        session: { rename: async () => { renamed++; return { ok: true }; } },
      }) }),
    },
    remote: { commands: { execute: async (id, line) => {
      assert.equal(id, "receiving");
      const input = JSON.parse(line.substring("/starry-role ".length));
      if (input.action === "submit") submits++;
      if (input.action === "commit") commits++;
      const data = input.action === "status" ? await gate
        : { status: input.action === "submit" && submits === 1 ? "authorizing"
          : input.action === "submit" ? "committed" : "committed",
          message: "正在准备", authorizationUrl: "https://api.starry.example/oauth/authorize?state=public" };
      return { ok: true, value: { result: { kind: "success", text: JSON.stringify(data) } } };
    } } },
    uiWorkspace: { openSession: () => { opened++; } },
  };
  function page() {
    const api = loadClient("https://starry.example/", stored, null, {
      setTimeout: callback => { callback(); return 1; },
      fetch: async () => {
        prepared++;
        return Response.json({ workspaceId: "role-workspace" });
      },
    });
    const registered = registerClient(api);
    registered.pendingSettings.find(entry => entry.services.includes("sessions")).apply(operation);
    const frame = registered.registrations.get("main:starry").renderer().props.children.at(-1);
    const replies = [];
    const child = { postMessage: value => replies.push(value) };
    frame.props.ref.current = { contentWindow: child };
    return { api, frame, replies, send: () => api.listeners.get("message")({
      source: child, origin: "https://starry.example", data: {
        type: "starry.conversation.start", version: 1, requestId: "same-request", role,
      },
    }) };
  }
  const original = page();
  original.send(); original.send();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(created, 1);
  assert.equal(submits, 1);
  assert.equal(original.replies.at(-1).type, "starry.conversation.progress");
  original.api.cleanups.forEach(cleanup => cleanup());
  original.frame.props.ref.current = null;
  completeStatus({ status: "ready", message: "角色已准备好" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(commits, 1);
  assert.equal(opened, 0, "unloaded page cannot acknowledge or navigate");
  const reloaded = page();
  reloaded.send();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(created, 1, "sessionStorage restores the original receiver after browser module reload");
  assert.equal(prepared, 1, "retrying the same request does not provision another workspace");
  assert.equal(commits, 1, "a committed session is not committed twice");
  assert.equal(renamed, 2);
  assert.equal(opened, 1);
  assert.equal(reloaded.replies.at(-1).ok, true);
});

test("Cordis role launcher waits for the command namespace and releases it when unavailable", async () => {
  const root = new Context();
  const registrations = new Map();
  const calls = [];
  const api = loadClient("https://starry.example/", new Map(), null, {
    fetch: async () => {
      calls.push("workspace");
      return Response.json({ workspaceId: "workspace" });
    },
  });
  const replies = [];
  const role = { version: 2, title: "Ada", backendId: "https://api.starry.example", accountId: "1001",
    assetLocators: ["account:alice#character/ada"], expectedVersions: {} };
  try {
    await root.plugin(ctx => {
      ctx.provide("slots", testSlots(registrations));
      ctx.provide("layout", { selectPanel() {} });
      ctx.provide("connection", {});
      ctx.provide("uiWorkspace", { openSession: id => calls.push(`open:${id}`) });
      ctx.provide("workspaces", { list: { getSnapshot: () => ({
        phase: "ready", items: [{ workspaceId: "workspace", sessionIds: [] }],
      }) } });
      ctx.provide("sessions", {
        list: { getSnapshot: () => ({ phase: "ready", ids: [], byId: {} }), subscribe: () => () => {} },
        create: async options => { assert.equal(options.workspaceId, "workspace"); calls.push("create"); return "normal-session"; },
        using: async (_id, _options, callback) => callback({ ready: Promise.resolve({
          session: { rename: async title => { calls.push(`rename:${title}`); return { ok: true }; } },
        }) }),
      });
      // Cordis resolves remote namespaces as independently injected services.
      ctx.provide("remote", { ctx, [symbols.tracker]: { property: "ctx", associate: "remote" } });
    });
    await root.plugin(api);
    const frame = registrations.get("main:starry").renderer().props.children.at(-1);
    const child = { postMessage: value => replies.push(value) };
    frame.props.ref.current = { contentWindow: child };
    const receive = api.listeners.get("message");
    async function request(requestId) {
      receive({ source: child, origin: "https://starry.example", data: {
        type: "starry.conversation.start", version: 1, requestId, role,
      } });
      await new Promise(resolve => setImmediate(resolve));
    }
    await request("before-namespace");
    assert.equal(replies.at(-1).ok, false);
    assert.equal(replies.at(-1).message, "DSH 会话服务尚未准备好");
    assert.deepEqual(calls, [], "do not create a session until command service is ready");

    const commands = await root.plugin(ctx => {
      ctx.provide("remote.commands", { execute: async (id, line, attachments) => {
        assert.equal(id, "normal-session");
        const input = JSON.parse(line.substring("/starry-role ".length));
        if (input.action === "submit") assert.deepEqual(input.role, role);
        assert.equal(attachments.length, 0);
        calls.push(input.action);
        return { ok: true, value: { result: { kind: "success",
          text: JSON.stringify({ status: input.action === "submit" ? "ready" : "committed" }) } } };
      } });
    });
    await request("ready-namespace");
    assert.equal(replies.at(-1).ok, true);
    assert.deepEqual(calls, ["workspace", "create", "submit", "commit", "rename:Ada", "open:normal-session"]);

    const callsBeforeDisposal = calls.length;
    await commands.dispose();
    await request("removed-namespace");
    assert.equal(replies.at(-1).ok, false);
    assert.equal(replies.at(-1).message, "DSH 会话服务尚未准备好");
    assert.equal(calls.length, callsBeforeDisposal, "disposing the namespace also releases the launcher");
    assert.equal(registrations.has("main:starry"), true, "Starry page remains available");
  } finally {
    await root.fiber.dispose();
  }
});

test("desktop uses the supported native guest, while web keeps its iframe", () => {
  const api = loadClient("https://starry.example/", new Map(), {
    protocolVersion: 1,
    browser: { acquire() { throw new Error("render must not acquire until mount"); } },
  });
  const { registrations } = registerClient(api);
  for (const [id, path] of [["starry", "/"], ["starry-cluster", "/cluster"],
    ["starry-square", "/square"], ["starry-me", "/me"], ["starry-profile", "/profile"]]) {
    const page = registrations.get(`main:${id}`).renderer();
    assert.equal(page.props.children.some(child => child?.type === "iframe"), false);
    const native = page.props.children.at(-1);
    assert.equal(typeof native.type, "function");
    assert.equal(new URL(native.props.url).pathname, path);
  }
});

test("native guest bootstraps its lease, preserves its page during OAuth, caches avatars and releases on unmount", async () => {
  const states = [], refs = [], effects = [];
  const lease = { lease: "approved-lease", partition: "approved-partition" };
  let active = false, stateIndex = 0, refIndex = 0;
  const react = {
    useState(initial) {
      if (!active) return [typeof initial === "function" ? initial() : initial, () => {}];
      const index = stateIndex++;
      if (!(index in states)) states[index] = initial;
      return [states[index], value => { states[index] = value; }];
    },
    useRef(initial) {
      if (!active) return { current: initial };
      return refs[refIndex++] ||= { current: initial };
    },
    useEffect(effect, deps) { if (active) effects.push({ effect, deps }); },
  };
  let timer, requestedOpen, released = 0, unsubscribed = false;
  const storage = new Map(), handlers = new Map(), navigated = [];
  let url = "about:blank#approved-lease", reads = 0, avatarReads = 0;
  let avatarScript;
  let profile = { type: "starry.profile", version: 1, accountId: "1000",
    avatarKey: "avatar-one", username: "Alice" };
  const avatar = "data:image/png;base64,aGVsbG8=";
  const guest = {
    getURL: () => url,
    loadURL: async destination => { navigated.push(destination); url = destination; },
    addEventListener: (name, listener) => handlers.set(name, listener),
    removeEventListener: name => handlers.delete(name),
    executeJavaScript: async script => {
      assert.equal(script.includes("localStorage"), false, "native reads only the display bridge");
      assert.equal(script.includes('location.origin!=="https://starry.example"'), true);
      if (script.includes("__starryConversationMailbox")) {
        assert.equal(script.includes("e.source!==window||e.origin!==location.origin"), true);
        return null;
      }
      assert.equal(script.includes("starry.host.connect"), true);
      assert.equal(script.includes('"runtime":"webview"'), true);
      if (script.includes("starry.avatar.request")) {
        avatarScript = script;
        avatarReads++;
        return { type: "starry.avatar", version: 1, accountId: profile.accountId,
          avatarKey: profile.avatarKey, avatar };
      }
      reads++;
      return profile;
    },
  };
  const desktop = { protocolVersion: 1, browser: {
    acquire: async identity => { assert.equal(identity, "@starry/dsh-plugin:https://starry.example"); return lease; },
    release: async id => { assert.equal(id, lease.lease); released++; },
    onOpenRequested: (id, listener) => {
      assert.equal(id, lease.lease); requestedOpen = listener;
      return () => { unsubscribed = true; };
    },
  } };
  const api = loadClient("https://starry.example/", storage, desktop, {
    react, setInterval: callback => { timer = callback; return 1; },
    clearInterval: id => { assert.equal(id, 1); timer = null; },
  });
  const { registrations } = registerClient(api);
  const component = registrations.get("main:starry").renderer().props.children.at(-1);
  active = true;
  const render = () => {
    stateIndex = 0; refIndex = 0; effects.length = 0;
    return component.type(component.props);
  };
  render();
  const cleanup = effects[0].effect();
  await new Promise(resolve => setImmediate(resolve));
  const element = render();
  assert.equal(element.type, "webview");
  assert.equal(element.props.src, "about:blank#approved-lease");
  assert.equal(element.props.partition, lease.partition);
  assert.equal(element.props.name, lease.lease);
  assert.equal(element.props.allowpopups, "");
  element.props.ref(guest);
  handlers.get("dom-ready")();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(url, "https://starry.example/");
  timer();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(JSON.parse(storage.get("@starry/dsh-plugin/profile")).avatar, avatar);
  timer();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(avatarReads, 1, "metadata refresh never fetches cached avatar bytes");
  requestedOpen("https://github.com/login/oauth/authorize?state=test");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(new URL(url).hostname, "starry.example", "OAuth gets a second guest and preserves this page");
  timer();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 4, "the role page stays alive and continues its profile poll");
  requestedOpen("javascript:alert(1)");
  assert.equal(new URL(url).hostname, "starry.example");
  url = "https://starry.example/web/auth-complete";
  profile = { ...profile, accountId: "", username: "" };
  timer();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(storage.has("@starry/dsh-plugin/profile"), false);
  element.props.ref(null);
  cleanup();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(released, 1);
  assert.equal(unsubscribed, true);
  assert.equal(timer, null);
  assert.equal(handlers.size, 0);

  // Exercise the production guest script with a reply after its bounded wait.
  const received = new Set(), sent = [];
  let expire;
  const simulatedWindow = {
    addEventListener: (_name, listener) => received.add(listener),
    removeEventListener: (_name, listener) => received.delete(listener),
    postMessage: message => sent.push(message),
  };
  const environment = {
    window: simulatedWindow, location: { origin: "https://starry.example" },
    setTimeout: callback => { expire = callback; return 1; },
    clearTimeout: () => {},
  };
  const deliver = data => {
    for (const listener of [...received]) {
      listener({ source: simulatedWindow, origin: "https://starry.example", data });
    }
  };
  const waiting = runInNewContext(avatarScript, environment);
  expire();
  assert.equal(await waiting, null);
  deliver({ type: "starry.avatar", version: 1, accountId: "1000",
    avatarKey: "avatar-one", avatar, accessToken: "must-not-be-forwarded" });
  const recovered = runInNewContext(avatarScript, environment);
  assert.equal(recovered.avatar, avatar);
  assert.equal("accessToken" in recovered, false);
  assert.equal(sent.filter(message => message.type === "starry.avatar.request").length, 1);
  deliver({ type: "starry.avatar", version: 1, accountId: "1000",
    avatarKey: "avatar-one", avatar });
  deliver({ type: "starry.profile", version: 1, accountId: "", avatarKey: "" });
  assert.equal(simulatedWindow.__starryPresentationReplies.avatar, null);
});

test("iframe declares its host and retries failed thumbnails without crossing origins", () => {
  const api = loadClient("https://starry.example/");
  const { registrations } = registerClient(api);
  const page = registrations.get("main:starry").renderer();
  const frame = page.props.children.find(child => child?.type === "iframe");
  const sent = [];
  const contentWindow = { postMessage: (message, origin) => sent.push({ message, origin }) };
  frame.props.ref.current = { contentWindow };
  frame.props.onLoad();
  assert.equal(sent[0].message.type, "starry.host.connect");
  assert.equal(sent[0].message.host.id, "dsh");
  assert.equal(sent[0].message.host.runtime, "iframe");
  const receive = api.listeners.get("message");
  const metadata = { type: "starry.profile", version: 1, accountId: "1000",
    avatarKey: "avatar-one", username: "Alice" };
  const deliver = data => receive({ source: contentWindow, origin: "https://starry.example", data });
  deliver(metadata);
  deliver({ type: "starry.avatar", version: 1, accountId: "1000",
    avatarKey: "avatar-one", avatar: "" });
  deliver(metadata);
  assert.equal(sent.filter(item => item.message.type === "starry.avatar.request").length, 2);
  assert.equal(sent.every(item => item.origin === "https://starry.example"), true);
});

test("the production consent component bootstraps a second lease and releases it independently", async () => {
  const scopes = new Map(), opens = new Map(), released = [];
  let active, position = 0, acquired = 0;
  const react = {
    useState(initial) {
      const scope = scopes.get(active), index = position++;
      if (!(index in scope.values)) scope.values[index] = typeof initial === "function" ? initial() : initial;
      return [scope.values[index], value => { scope.values[index] = value; }];
    },
    useRef(initial) {
      const scope = scopes.get(active), index = position++;
      return scope.values[index] ||= { current: initial };
    },
    useEffect(effect) { position++; scopes.get(active).effects.push(effect); },
  };
  const desktop = { protocolVersion: 1, browser: {
    acquire: async identity => {
      assert.equal(identity, "@starry/dsh-plugin:https://starry.example");
      return { lease: "lease-" + ++acquired, partition: "same-approved-partition" };
    },
    onOpenRequested: (lease, callback) => { opens.set(lease, callback); return () => opens.delete(lease); },
    release: async lease => { released.push(lease); },
  } };
  const api = loadClient("https://starry.example/", new Map(), desktop, { react });
  const { registrations } = registerClient(api);
  function render(name, element) {
    active = name; position = 0;
    if (!scopes.has(name)) scopes.set(name, { values: [], effects: [] });
    scopes.get(name).effects = [];
    return element.type(element.props);
  }
  const pageComponent = { type: registrations.get("main:starry").renderer, props: {} };
  let page = render("page", pageComponent);
  const pageCleanup = scopes.get("page").effects.map(effect => effect());
  const primaryComponent = page.props.children.at(-1);
  render("primary", primaryComponent);
  const primaryCleanup = scopes.get("primary").effects[0]();
  await new Promise(resolve => setImmediate(resolve));
  const primary = render("primary", primaryComponent);
  opens.get("lease-1")("https://api.starry.example/oauth/authorize?state=consent");
  page = render("page", pageComponent);
  const consentComponent = page.props.children.find(child => child?.type?.name === "StarryConsent");
  assert.ok(consentComponent);
  const overlay = render("consent", consentComponent);
  const guestComponent = overlay.props.children.props.children.find(child => child?.type?.name === "StarryConsentGuest");
  render("consent-guest", guestComponent);
  const cleanup = scopes.get("consent-guest").effects[0]();
  await new Promise(resolve => setImmediate(resolve));
  const guestElement = render("consent-guest", guestComponent);
  assert.equal(guestElement.props.partition, primary.props.partition);
  assert.equal(guestElement.props.src, "about:blank#lease-2");
  const handlers = new Map(), navigations = [];
  const guest = {
    getURL: () => "about:blank#lease-2",
    addEventListener: (name, callback) => handlers.set(name, callback),
    removeEventListener: name => handlers.delete(name),
    loadURL: async url => { navigations.push(url); },
  };
  guestElement.props.ref(guest);
  assert.deepEqual(navigations, [], "acquisition and mounting do not navigate before the host binds the lease");
  handlers.get("dom-ready")();
  assert.deepEqual(navigations, ["https://api.starry.example/oauth/authorize?state=consent"]);
  guestElement.props.ref(null);
  cleanup();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(released, ["lease-2"]);
  assert.equal(opens.has("lease-1"), true);
  assert.equal(handlers.size, 0);
  primaryCleanup();
  pageCleanup.forEach(dispose => { if (dispose) dispose(); });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(released, ["lease-2", "lease-1"]);
});

test("the panel restores the configured webpage without receiving a gateway key", () => {
  const { registrations } = registerClient(loadClient("https://starry.example/library"));
  const page = registrations.get("main:starry").renderer();
  const frame = page.props.children.find(child => child?.type === "iframe");
  assert.equal(frame.props.src, "https://starry.example/library");
  assert.equal(frame.props.title, "Starry");
  assert.equal(frame.props.referrerPolicy, "no-referrer");
  assert.equal(frame.props.sandbox.includes("allow-top-navigation"), false);
});

test("default and unsafe stored addresses open the online Starry site", () => {
  for (const address of [undefined,
    "javascript:alert(1)", "https://user:secret@example.com/",
    "https://example.com/?token=secret", "https://example.com/#secret",
  ]) {
    const { registrations } = registerClient(loadClient(address));
    const page = registrations.get("main:starry").renderer();
    const frame = page.props.children.find(child => child?.type === "iframe");
    assert.equal(frame.props.src, "https://dustarry.com/");
  }
});

test("the old preview default migrates without discarding other saved addresses", () => {
  for (const [old, explicit, expected] of [
    ["http://127.0.0.1:6193/", null, "https://dustarry.com/"],
    ["https://custom.example/", null, "https://custom.example/"],
    ["http://127.0.0.1:6193/", "http://127.0.0.1:6193/", "http://127.0.0.1:6193/"],
  ]) {
    const initial = new Map([["@starry/dsh-plugin/web-url", old]]);
    const { registrations } = registerClient(loadClient(explicit, initial));
    const page = registrations.get("main:starry").renderer();
    assert.equal(page.props.children.at(-1).props.src, expected);
  }
});

test("three sidebar destinations use real routes and footer selects the registered profile panel", () => {
  for (const base of ["https://dustarry.com/", "http://127.0.0.1:6193/", "https://starry.example/#/"]) {
    const { registrations, ctx } = registerClient(loadClient(base));
    for (const [id, label, route] of [
      ["starry-cluster", "星团", "/cluster"], ["starry-square", "广场", "/square"],
      ["starry-me", "我的", "/me"],
    ]) {
      assert.equal(registrations.get(`sidebar.panellist:${id}`).options.label(), label);
      const page = registrations.get(`main:${id}`).renderer();
      const frame = page.props.children.find(child => child?.type === "iframe");
      const url = new URL(frame.props.src);
      assert.equal(url.origin, new URL(base).origin);
      assert.equal(base.includes("#") ? url.hash : url.pathname,
        base.includes("#") ? `#${route}` : route);
    }
    const footer = registrations.get("sidebar.footer.action:starry-profile").renderer({ wide: true });
    footer.props.onClick();
    assert.equal(ctx.selected, "starry-profile");
    const profile = registrations.get("main:starry-profile").renderer();
    assert.equal(profile.props.children.at(-1).props.src, base + "profile");
  }
});

test("avatar bytes persist, cache hits make no request, account changes and logout invalidate display", () => {
  const storage = new Map();
  const avatar = "data:image/png;base64,aGVsbG8=";
  function mount() {
    const api = loadClient("https://starry.example/", storage);
    const { registrations } = registerClient(api);
    const page = registrations.get("main:starry").renderer();
    const frame = page.props.children.at(-1);
    const sent = [];
    const source = { postMessage: (message, origin) => sent.push({ message, origin }) };
    frame.props.ref.current = { contentWindow: source };
    const receive = (data, origin = "https://starry.example", sender = source) =>
      api.listeners.get("message")({ data: { version: 1, ...data }, origin, source: sender });
    const footer = () => {
      const element = registrations.get("sidebar.footer.action:starry-profile").renderer({ wide: true });
      return element.type(element.props);
    };
    return { api, receive, sent, footer };
  }
  const first = mount();
  const profile = { type: "starry.profile", accountId: "1000", avatarKey: "one", username: "Alice" };
  first.receive(profile, "https://evil.example");
  first.receive(profile, "https://starry.example", {});
  assert.equal(first.sent.length, 0, "foreign origin/source cannot drive the bridge");
  first.receive({ type: "starry.profile.ready" });
  assert.equal(first.sent.pop().message.type, "starry.profile.connect");
  first.receive(profile);
  assert.equal(first.sent.pop().message.type, "starry.avatar.request");
  first.receive({ type: "starry.avatar", accountId: "1000", avatarKey: "one", avatar });
  assert.equal(first.footer().props.children[0].props.src, avatar);
  first.api.cleanups.forEach(cleanup => cleanup());
  const second = mount();
  second.receive(profile);
  assert.equal(second.sent.length, 0, "restored avatar bytes avoid another fetch request");
  second.receive({ ...profile, avatarKey: "two" });
  assert.equal(second.sent.pop().message.avatarKey, "two");
  second.receive({ ...profile, accountId: "1001", username: "Bob", avatarKey: "three" });
  assert.notEqual(second.footer().props.children[0].type, "img");
  second.receive({ type: "starry.avatar", accountId: "1000", avatarKey: "one", avatar });
  assert.notEqual(second.footer().props.children[0].type, "img", "late old-account response is rejected");
  second.receive({ ...profile, accountId: "", username: "" });
  assert.equal(storage.has("@starry/dsh-plugin/profile"), false);
});
