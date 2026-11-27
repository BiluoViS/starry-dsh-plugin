import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { createHash, webcrypto } from "node:crypto";
import test from "node:test";
import { Context } from "@deepseek-ai/cordis";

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
            SettingsForm: "native-settings-form", SettingsSecretField: "native-secret-field", SettingsValueField: "native-value-field",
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
    layout: {
      selectPanel: id => { ctx.selected = id; },
      panelInfo: { getSnapshot: () => ({ activePanelId: ctx.selected ?? null }),
        subscribe: () => () => {} },
    },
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
  assert.ok(pendingSettings.some(entry => entry.services.join() === "slots,sessions,uiWorkspace,layout"));
  assert.equal(registrations.has("plugins.row.config:@starry/dsh-plugin#starry"), false);
  assert.equal(registrations.get("sidebar.panellist:starry-skills").options.label(), "Skill");
});

test("native Starry row settings keep redacted credentials when saving the budget", async () => {
  const hooks = [];
  let cursor = 0;
  const api = loadClient(null, new Map(), null, { react: {
    useState: initial => {
      const index = cursor++;
      if (!(index in hooks)) hooks[index] = initial;
      return [hooks[index], next => { hooks[index] = typeof next === "function" ? next(hooks[index]) : next; }];
    },
  } });
  const { registrations, pendingSettings } = registerClient(api);
  const descriptor = { ns: "starry", revision: 7, secrets: [{ path: ["apiKey"], set: true }] };
  const mirror = {
    getSnapshot: () => ({ view: { namespaces: [descriptor] } }),
    subscribe: () => () => {},
  };
  pendingSettings.find(entry => entry.services.join() === "slots,configForms").apply({
    configForms: { describe: () => mirror },
  });
  const entry = registrations.get("plugins.row.config:@starry/dsh-plugin#starry");
  const writes = [];
  let accepted = true;
  const form = {
    state: { status: "ready", writable: true, revision: 7, value: { injectRatio: 0.7, baseUrl: "https://starry.example" } },
    async mutate(ops, revision) { writes.push([structuredClone(ops), revision]); return accepted; },
  };
  const render = () => {
    cursor = 0;
    const page = entry.renderer({ view: "page", form, ...entry.options.inject() });
    return page.type(page.props);
  };
  const field = (tree, id) => tree.props.children.find(child => child?.props.id === id).props;
  let tree = render();
  assert.equal(tree.type, "native-settings-form");
  assert.equal(field(tree, "starry-api-key").configured, true);
  assert.equal(field(tree, "starry-api-key").text, "");
  field(tree, "starry-inject-ratio").onEdit("0.5");
  tree = render();
  assert.equal(tree.props.state.invalid, false);
  await tree.props.onSave();
  assert.deepEqual(writes[0], [[{ op: "set", path: ["injectRatio"], value: 0.5 }], 7]);

  field(render(), "starry-api-key").onEdit("updated-placeholder");
  field(render(), "starry-base-url").onEdit("https://manual.example");
  accepted = false;
  await render().props.onSave();
  assert.deepEqual(writes[1], [[
    { op: "set", path: ["baseUrl"], value: "https://manual.example" },
    { op: "set", path: ["apiKey"], value: "updated-placeholder" },
  ], 7]);
  assert.equal(render().props.state.failed, true);
  assert.equal(field(render(), "starry-api-key").text, "updated-placeholder");

  render().props.children.find(child => child?.props.children === "恢复默认连接").props.onClick();
  accepted = true;
  await render().props.onSave();
  assert.deepEqual(writes[2], [[{ op: "unset", path: ["baseUrl"] }, { op: "unset", path: ["apiKey"] }], 7]);
});

test("cold role summaries hydrate in bounded batches and retry a rejected host read", async () => {
  const intervals = [], reads = [], pending = new Map();
  let observer, released = false, rejectThree = true;
  const api = loadClient(null, new Map(), null, {
    setInterval: fn => { intervals.push(fn); return intervals.length; },
  });
  const { pendingSettings, cleanups } = registerClient(api);
  const snapshot = { ids: ["one", "two", "three", "ordinary"], byId: {
    one: { id: "one" }, two: { id: "two" }, three: { id: "three" },
    ordinary: { id: "ordinary", projectionValues: { "starry.role": null } },
  }, projectionsBySession: {} };
  pendingSettings.find(entry => entry.services.join() === "sessions").apply({
    sessions: {
      list: {
        getSnapshot: () => snapshot,
        subscribe: fn => { observer = fn; return () => { released = true; }; },
      },
      refreshProjections: id => {
        reads.push(id);
        if (id === "three" && rejectThree) {
          rejectThree = false;
          throw new Error("host projections temporarily unavailable");
        }
        return new Promise(resolve => pending.set(id, () => {
          snapshot.byId[id].projectionValues = { "starry.role": "角色", "starry.role-appearance": {} };
          observer();
          resolve();
        }));
      },
      using: () => { throw new Error("cold summaries must not activate a session"); },
    },
  });
  assert.deepEqual(reads, ["one", "two"]);
  pending.get("one")();
  pending.get("two")();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(reads, ["one", "two", "three"]);
  observer();
  assert.equal(reads.length, 3, "a rejected read waits for the retry interval");
  intervals[0]();
  assert.deepEqual(reads, ["one", "two", "three", "three"]);
  pending.get("three")();
  await new Promise(resolve => setImmediate(resolve));
  observer();
  intervals[0]();
  assert.equal(reads.length, 4, "settled role summaries and ordinary sessions are not read repeatedly");
  cleanups.forEach(fn => fn());
  assert.equal(released, true);
  snapshot.ids.push("late");
  snapshot.byId.late = { id: "late" };
  observer();
  assert.equal(reads.length, 4, "unloading stops further reads");
});

test("Skill reads do not restart when retaining a session replaces its summary object", async () => {
  const effects = [], states = [];
  let index = 0, reads = 0, callback;
  let summary = { id: "one", displayTitle: "One" };
  const api = loadClient(null, new Map(), null, {
    fetch: async () => {
      reads++;
      return { ok: true, json: async () => ({ sessionId: "one", skills: [], warnings: [] }) };
    },
    react: {
      useState: initial => {
        const position = index++;
        if (!(position in states)) states[position] = initial;
        return [states[position], next => { states[position] = typeof next === "function" ? next(states[position]) : next; }];
      },
      useEffect: (effect, dependencies) => { effects.push({ effect, dependencies }); },
    },
  });
  const { registrations, pendingSettings } = registerClient(api);
  const sessions = {
    list: { getSnapshot: () => ({ ids: ["one"], byId: { one: summary } }) },
    using: async (_id, _options, read) => {
      summary = { ...summary, retainedBy: { controllerOperation: 1 } };
      return await read({ ready: Promise.resolve() });
    },
  };
  pendingSettings.find(entry => entry.services.join() === "sessions,workspaces,uiWorkspace,layout,connection").apply({
    sessions, workspaces: { list: { getSnapshot: () => ({ items: [] }) } },
    uiWorkspace: { selection: { getSnapshot: () => ({ sessionId: "one" }) } },
  });
  const node = registrations.get("main:starry-skills").renderer();
  const render = () => { index = 0; node.type(node.props); return effects.at(-1); };
  const first = render();
  callback = first.effect();
  await new Promise(resolve => setImmediate(resolve));
  const afterRetain = render();
  assert.equal(afterRetain.dependencies.length, first.dependencies.length);
  assert.ok(afterRetain.dependencies.every((value, position) => Object.is(value, first.dependencies[position])),
    "host retain notifications must not restart the fetch effect");
  assert.equal(reads, 1);
  callback();
});

test("unified Skill view reads a retained session, refreshes and discards late replies after selection changes", async () => {
  let active = "one", callbacks = [], intervals = [], states = [], stateIndex = 0;
  const replies = new Map(), reads = [];
  const api = loadClient(null, new Map(), null, {
    fetch: async (url, options) => {
      const id = new URL(url, "https://dsh.example/").searchParams.get("session");
      reads.push({ id, options });
      return await new Promise(resolve => replies.set(id, resolve));
    },
    setInterval: fn => { intervals.push(fn); return intervals.length; },
    react: {
      useState: initial => {
        const index = stateIndex++;
        if (!(index in states)) states[index] = initial;
        return [states[index], next => { states[index] = typeof next === "function" ? next(states[index]) : next; }];
      },
      useEffect: effect => { callbacks.push(effect); },
    },
  });
  const { registrations, pendingSettings } = registerClient(api);
  const snapshot = { ids: ["one", "two"], byId: {
    one: { id: "one", displayTitle: "会话一", projectionValues: {} },
    two: { id: "two", displayTitle: "会话二", projectionValues: {} },
  } };
  const held = [], released = [];
  pendingSettings.find(entry => entry.services.join() === "sessions,workspaces,uiWorkspace,layout,connection").apply({
    sessions: { list: { getSnapshot: () => snapshot }, using: async (id, _options, callback) => {
      held.push(id);
      try { return await callback({ ready: Promise.resolve() }); }
      finally { released.push(id); }
    } },
    workspaces: { list: { getSnapshot: () => ({ items: [], archivedSessionIds: [] }) } },
    uiWorkspace: { selection: { getSnapshot: () => ({ sessionId: active }) } },
  });
  const panel = registrations.get("main:starry-skills");
  const render = () => {
    stateIndex = 0;
    const node = panel.renderer();
    return node.type(node.props);
  };
  render();
  const stopFirst = callbacks.pop()();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads[0].id, "one");
  active = "two";
  stopFirst();
  render();
  const stopSecond = callbacks.pop()();
  await new Promise(resolve => setImmediate(resolve));
  const catalog = id => ({ sessionId: id, role: null, warnings: [], skills: [] });
  replies.get("two")({ ok: true, json: async () => catalog("two") });
  await new Promise(resolve => setImmediate(resolve));
  replies.get("one")({ ok: true, json: async () => catalog("one") });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(states[2].sessionId, "two", "late results cannot overwrite the current session");
  assert.equal(reads[0].options.signal.aborted, true);
  intervals[1]();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(reads.map(item => item.id), ["one", "two", "two"]);
  assert.deepEqual(held, ["one", "two", "two"]);
  replies.get("two")({ ok: true, json: async () => catalog("two") });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(released.length, held.length);
  stopSecond();
});

test("Skill menus target live sessions and expose a separate slash viewer", async () => {
  const api = loadClient();
  const { registrations, pendingSettings, ctx } = registerClient(api);
  const role = (id, char) => ({ id, displayTitle: id, projectionValues: {
    "starry.role": "同名角色", "starry.role-appearance": { library: "account:a", id: char },
  } });
  const snapshot = { ids: ["one", "two"], byId: { one: role("one", "a"), two: role("two", "b") } };
  const workspaces = { items: [{ workspaceId: "shared", path: "/Documents", sessionIds: ["one", "two"] }],
    pinnedSessionIds: [], archivedSessionIds: [] };
  const services = {
    sessions: { list: { getSnapshot: () => snapshot } }, workspaces: { list: { getSnapshot: () => workspaces } },
    uiWorkspace: { selection: { getSnapshot: () => ({ sessionId: "one" }) } },
  };
  pendingSettings.find(entry => entry.services.join() === "sessions,workspaces,uiWorkspace").apply(services);
  const menus = new Map();
  pendingSettings.find(entry => entry.services.join() === "contextMenus").apply({
    contextMenus: { register: entry => { menus.set(entry.id, entry); return () => menus.delete(entry.id); } },
  });
  const target = { sessionId: "two" };
  const action = menus.get("starry.skills.session").resolve(target)[0];
  assert.equal(action.label, "查看 Skill");
  action.run();
  assert.equal(ctx.selected, "starry-skills");
  pendingSettings.find(entry => entry.services.join() === "sessions,workspaces,uiWorkspace,layout,connection").apply(services);
  const node = registrations.get("main:starry-skills").renderer();
  const view = node.type(node.props);
  assert.equal(view.props.children[0].props.children[1].props.children, "two");
  delete snapshot.byId.two;
  assert.equal(menus.get("starry.skills.session").resolve(target).length, 0,
    "a removed session does not fall back to another role");
  let source;
  pendingSettings.find(entry => entry.services.join() === "inputTriggers").apply({
    inputTriggers: { registerSource: entry => { source = entry; return () => { source = null; }; } },
  });
  const options = { query: "starry", signal: new AbortController().signal };
  assert.equal((await source.candidates({ sessionId: "one" }, options)).length, 1);
  assert.equal(source.name, "starry-skills");
  assert.equal(source.onPick({ session: { sessionId: "one" } }).text, "");
});

test("global Skill button and overflow menu activation reset explicit targets for text and keyboard clicks", () => {
  const { registrations, pendingSettings, ctx } = registerClient(loadClient(null, new Map(), null, {
    react: { useEffect: () => {} },
  }));
  const snapshot = { ids: ["one", "two"], byId: {
    one: { id: "one", displayTitle: "会话一" },
    two: { id: "two", displayTitle: "会话二" },
  } };
  const services = {
    sessions: { list: { getSnapshot: () => snapshot } },
    workspaces: { list: { getSnapshot: () => ({ items: [], archivedSessionIds: [] }) } },
    uiWorkspace: { selection: { getSnapshot: () => ({ sessionId: "two" }) } },
  };
  pendingSettings.find(entry => entry.services.join() === "sessions,workspaces,uiWorkspace").apply(services);
  const menus = new Map();
  pendingSettings.find(entry => entry.services.join() === "contextMenus").apply({
    contextMenus: { register: entry => { menus.set(entry.id, entry); return () => menus.delete(entry.id); } },
  });
  pendingSettings.find(entry => entry.services.join() === "sessions,workspaces,uiWorkspace,layout,connection").apply(services);
  const selectedTitle = () => {
    const node = registrations.get("main:starry-skills").renderer();
    return node.type(node.props).props.children[0].props.children[1].props.children;
  };
  const icon = registrations.get("sidebar.panellist:starry-skills").renderer({});
  const handlers = new Map();
  const button = {
    addEventListener: (type, handler, capture) => {
      assert.equal(type, "click"); assert.equal(capture, true);
      handlers.set(handler, handler);
    },
    removeEventListener: (type, handler, capture) => {
      assert.equal(type, "click"); assert.equal(capture, true);
      handlers.delete(handler);
    },
  };
  icon.props.ref({ closest: selector => {
    assert.equal(selector, "button, [role='menuitem']");
    return button;
  } });
  for (const target of ["label", "keyboard", "overflow-menu"]) {
    menus.get("starry.skills.session").resolve({ sessionId: "one" })[0].run();
    assert.equal(selectedTitle(), "会话一", "explicit menu targets remain supported");
    for (const handler of handlers.values()) handler({ target, detail: target === "keyboard" ? 0 : 1 });
    ctx.layout.selectPanel("starry-skills");
    assert.equal(selectedTitle(), "会话二", "global activation restores the current session");
  }
  icon.props.ref(null);
  assert.equal(handlers.size, 0, "unmount removes the parent listener");
});

test("native role tab retains its guest across tabs and follows the native content bounds", () => {
  const target = { id: "real-character", library: "account:0123456789abcdef0123456789abcdef" };
  const role = { projectionValues: {
    "starry.role": "Ada", "starry.role-appearance": target,
  } };
  const list = { byId: { role, another: role, ordinary: { projectionValues: {} } } };
  const location = "https://dustarry.com/app/#/me";
  const frame = { matches: () => true, scrollLeft: 0, scrollTop: 0,
    getBoundingClientRect: () => ({ left: 0, top: 0 }) };
  let rect = { left: 240, top: 76, width: 800, height: 600 };
  const element = { closest: () => ({ parentElement: frame }), getBoundingClientRect: () => rect };
  const states = [null, null, null];
  const viewCleanups = [];
  let resize;
  let slotRender = false, stateIndex = 0;
  const api = loadClient(location, new Map(), null, {
    ResizeObserver: class {
      constructor(callback) { resize = callback; }
      observe() {}
      disconnect() {}
    },
    react: {
    useState: value => {
      if (!slotRender) return [typeof value === "function" ? value() : value, () => {}];
      const index = stateIndex++;
      return [states[index], next => { states[index] = next; }];
    },
    useRef: () => ({ current: element }),
    useEffect: effect => { if (slotRender) effect(); },
    useLayoutEffect: effect => { const cleanup = effect(); if (!slotRender && cleanup) viewCleanups.push(cleanup); },
    useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
  } });
  const { registrations, pendingSettings, ctx } = registerClient(api);
  let selected = "role";
  pendingSettings.find(entry => entry.services.join() === "slots,sessions,uiWorkspace,layout").apply({
    ...ctx,
    sessions: { list: { getSnapshot: () => list } },
    uiWorkspace: { selection: { getSnapshot: () => ({ sessionId: selected }) } },
  });
  const entry = registrations.get("conversation.view:starry-character");
  assert.equal(entry.options.label(), "角色");
  assert.equal(entry.options.order, 20);
  const config = registrations.get("conversation.view:starry-conversation-config");
  assert.equal(config.options.label(), "对话配置");
  assert.ok(config.options.order > entry.options.order);
  assert.equal(config.options.inject("role").sessionId, "role");
  assert.ok(registrations.has("main:starry-conversation-config"));
  assert.equal(registrations.has("conversation.session.header.utilities:starry"), false);
  assert.ok(registrations.has("shell.overlay:starry-role-backdrop"));
  ctx.selected = null;
  entry.renderer(entry.options.inject("role"));
  const main = registrations.get("main:starry-character");
  assert.equal(main.renderer(), null);
  const shell = registrations.get("shell.overlay:starry-role-backdrop");
  const renderLayer = () => {
    let layer;
    slotRender = true;
    for (let repeat = 0; repeat < 3; repeat++) {
      stateIndex = 0;
      layer = shell.renderer({ ...shell.options.inject(),
        usePanelInfo: select => select({ activePanelId: ctx.selected }),
      });
    }
    slotRender = false;
    return layer.props.children.at(-1);
  };
  const render = node => node.child.props.children.type(node.child.props.children.props);
  const opened = renderLayer();
  assert.equal(opened.child.props.hidden, false);
  const panel = render(opened);
  assert.deepEqual({ ...opened.child.props.style },
    { position: "absolute", gridArea: "auto", left: 240, top: 76, width: 800, height: 600 });
  assert.deepEqual(Array.from(panel.props.toolbarAction, action =>
    typeof action.type === "function" ? action.type.name : action.props.children),
  ["StarryRoleUseStatus", "显示会话背景"], "native overlay does not add a standalone back button");
  viewCleanups.pop()();
  assert.equal(selected, "role");
  const closed = renderLayer();
  assert.equal(closed.child.props.hidden, true);
  assert.equal(closed.child.props.inert, "");
  assert.equal(closed.container, opened.container);
  assert.equal(closed.child.props.children.type, opened.child.props.children.type);
  assert.equal(closed.child.props.children.props.key, opened.child.props.children.props.key);
  entry.renderer(entry.options.inject("role"));
  const reopened = renderLayer();
  assert.equal(reopened.child.props.hidden, false);
  assert.equal(reopened.child.props.inert, undefined);
  assert.equal(reopened.child.props.children.props.key, opened.child.props.children.props.key);
  rect = { left: 300, top: 100, width: 700, height: 500 };
  resize();
  assert.equal(renderLayer().child.props.style.width, 700);
  const toggle = node => node.props.toolbarAction.find(action => action.props.children === "显示会话背景").props;
  assert.equal(toggle(panel)["aria-pressed"], true);
  toggle(panel).onClick();
  assert.equal(toggle(render(renderLayer()))["aria-pressed"], false);
  selected = "another";
  // A stale mount must never expose the previous role in another session.
  assert.equal(renderLayer().child.props.hidden, true);
  entry.renderer(entry.options.inject("another"));
  const replacement = renderLayer();
  assert.equal(toggle(render(replacement))["aria-pressed"], true);
  assert.notEqual(replacement.child.props.children.props.key, opened.child.props.children.props.key);
  const guest = panel.type(panel.props).props.children.at(-1);
  assert.equal(guest.props.src, "https://dustarry.com/app/#/character?id=real-character&library=account%3A0123456789abcdef0123456789abcdef&edit=false");
  // Disposing an old occurrence must not clear a newer native mount.
  viewCleanups.shift()();
  assert.equal(renderLayer().child.props.hidden, false);
  selected = "ordinary";
  entry.renderer(entry.options.inject("ordinary"));
  const ordinary = render(renderLayer());
  assert.match(ordinary.props.children.at(-1).props.children, /当前会话未关联角色/);
  ctx.selected = "starry-me";
  assert.equal(renderLayer().child.props.hidden, true);
});

test("durable role projections partition sidebar data without changing workspace ownership", () => {
  const rows = ["ordinary", "role", "blank", "archived"].map(id => ({ id }));
  const subscribers = new Set(), cleanups = [];
  let snapshot = { ids: rows.map(row => row.id), byId: Object.fromEntries(
    rows.map(row => [row.id, { id: row.id, displayTitle: "Ada", workspaceId: "workspace",
      retainedBy: row.id === "role" ? { mainView: 1 } : {},
      blank: row.id === "blank", archived: row.id === "archived",
      projectionValues: { "starry.role": row.id === "ordinary" ? null : "Ada",
        "starry.role-appearance": { backendId: "https://api.starry.example", accountId: "1001", id: "ada" } } }]),
  ) };
  const source = {
    getSnapshot() { assert.equal(this, source); return snapshot; },
    subscribe: listener => { subscribers.add(listener); return () => subscribers.delete(listener); },
  };
  const api = loadClient(null, new Map(), null, {
    react: {
      useState: value => [typeof value === "function" ? value() : value, () => {}],
      useEffect: effect => cleanups.push(effect()),
      useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
    },
  });
  const { registrations, pendingSettings, ctx } = registerClient(api);
  const opened = [];
  const factories = [];
  let workspaceSnapshot = { items: [{ workspaceId: "workspace", title: "Ada", path: "/roles/Ada",
    sessionIds: rows.map(row => row.id) }], pinnedSessionIds: [], archivedSessionIds: ["archived"] };
  const workspaces = { getSnapshot() {
    assert.equal(this, workspaces);
    return workspaceSnapshot;
  },
    subscribe: () => () => {} };
  pendingSettings.find(entry => entry.services.includes("workspaces") && entry.services.length === 3).apply({
    sessions: { list: source },
    workspaces: { list: workspaces },
    uiWorkspace: { openSession: id => opened.push(id) },
  });
  const rendered = renderSidebar(registrations, { wide: true,
    useSessionStatus: read => read(new Map()), useWorkspaceAccess: () => true,
    usePanelInfo: read => read({ activePanelId: null }),
    renderFactorySlot: (name, props) => {
      assert.equal(name, "contextMenu.button", "role controls use only the official menu factory");
      factories.push({ name, props });
      return { name, props };
    } });
  const section = rendered.props.children[0];
  const groups = section.type(section.props).props.children[1].props.children;
  const sectionHeader = section.type(section.props).props.children[0];
  const addRole = sectionHeader.props.children[2];
  assert.equal(addRole.props["aria-label"], "新增角色");
  assert.equal(addRole.props.children.type(addRole.props.children.props).props.children.length, 3,
    "header uses a person-plus icon");
  let prevented = false, headerStopped = false;
  addRole.props.onClick({ preventDefault: () => { prevented = true; },
    stopPropagation: () => { headerStopped = true; } });
  assert.equal(prevented && headerStopped, true, "adding does not collapse the section");
  assert.equal(ctx.selected, "starry-me", "the header action opens the role library");
  assert.equal(groups.length, 1, "all role sessions in the workspace share one parent");
  const group = groups[0].type(groups[0].props);
  const groupLabel = group.props.children[0].props.children.find(
    child => child?.props?.className === "starry-role-group-label",
  );
  assert.equal(groupLabel.props.children, "Ada");
  const groupRows = node => node.props.children.find(child => child?.props?.className === "starry-role-group-sessions").props.children;
  const roleButtons = groupRows(group);
  assert.deepEqual(Array.from(roleButtons, button => button.key || button.props.title), ["Ada", "Ada", "Ada"]);
  assert.equal(roleButtons[0].props["aria-current"], "page");
  roleButtons[0].props.children[0].props.onClick();
  assert.deepEqual(opened, ["role"]);
  assert.equal(factories.length, 3);
  for (const [index, id] of ["role", "blank", "archived"].entries()) {
    assert.equal(factories[index].name, "contextMenu.button");
    assert.equal(factories[index].props.target.kind, "session");
    assert.equal(factories[index].props.target.value.sessionId, id);
    let stopped = false;
    roleButtons[index].props.children[1].props.onClick({ stopPropagation: () => { stopped = true; } });
    assert.equal(stopped, true);
  }
  assert.equal(opened.length, 1, "actions do not navigate");
  assert.equal(roleButtons[2].props["data-archived"], true);
  roleButtons[2].props.children[0].props.onClick();
  assert.equal(opened.length, 1, "archived conversations require restoration before opening");
  workspaceSnapshot = { ...workspaceSnapshot, pinnedSessionIds: ["blank"] };
  const regrouped = section.type(section.props).props.children[1].props.children;
  const reordered = groupRows(regrouped[0].type(regrouped[0].props));
  assert.equal(reordered[0].props["data-pinned"], true);
  assert.equal(reordered[0].props.children[1].props.children.props.target.value.sessionId, "blank",
    "blank rows use the same official menu control");
  const native = () => renderSidebar(registrations, { wide: true }).props.children[1].props;
  assert.deepEqual(Array.from(native().useSessions(value => value.ids)), ["ordinary"]);
  assert.deepEqual(Array.from(native().useWorkspaces(value => value.items[0].sessionIds)), ["ordinary"]);
  assert.ok(Object.values(snapshot.byId).every(session => session.workspaceId === "workspace"));
  snapshot = { ...snapshot, byId: { ...snapshot.byId, role: {
    ...snapshot.byId.role, projectionValues: { "starry.role": null },
  } } };
  assert.deepEqual(Array.from(native().useSessions(value => value.ids)), ["ordinary", "role"],
    "projection updates restore ordinary source entries");
  for (const cleanup of cleanups) cleanup?.();
  assert.equal(subscribers.size, 0);
});

test("blank role detail entry lives in the native menu and revalidates its selected session", () => {
  const { pendingSettings, ctx, cleanups } = registerClient(loadClient());
  let snapshot = { byId: {
    blank: { blank: true, projectionValues: { "starry.role": "Ada" } },
    filled: { blank: false, projectionValues: { "starry.role": "Ada" } },
    ordinary: { blank: true, projectionValues: {} },
  } };
  let archived = [];
  const sessions = { getSnapshot: () => snapshot }, workspaces = { getSnapshot: () => ({ archivedSessionIds: archived }) };
  const opened = [];
  pendingSettings.find(entry => entry.services.length === 3 && entry.services.includes("workspaces")).apply({
    sessions: { list: sessions }, workspaces: { list: workspaces },
    uiWorkspace: { openSession: id => opened.push(id) },
  });
  let contribution, registered = false;
  pendingSettings.find(entry => entry.services.join() === "contextMenus").apply({
    contextMenus: { register: entry => {
      contribution = entry; registered = true;
      return () => { registered = false; };
    } },
  });
  assert.equal(contribution.target, "session");
  assert.deepEqual(Array.from(contribution.observe()), [sessions, workspaces]);
  for (const id of ["filled", "ordinary", "missing"])
    assert.equal(contribution.resolve({ sessionId: id }).length, 0);
  const action = contribution.resolve({ sessionId: "blank" })[0];
  assert.equal(action.label, "打开角色详情");
  assert.equal(action.disabled, false);
  action.run();
  assert.deepEqual(opened, ["blank"]);
  assert.equal(ctx.selected, "starry-character");
  const configure = contribution.resolve({ sessionId: "blank" })[1];
  assert.equal(configure.label, "对话配置");
  configure.run();
  assert.equal(ctx.selected, "starry-conversation-config");
  assert.deepEqual(opened, ["blank", "blank"]);
  archived = ["blank"];
  assert.equal(contribution.resolve({ sessionId: "blank" })[0].disabled, true);
  action.run();
  configure.run();
  assert.equal(opened.length, 2, "a stale menu must not open an archived session");
  archived = [];
  snapshot = { byId: { ...snapshot.byId, blank: { blank: true, projectionValues: {} } } };
  action.run();
  configure.run();
  assert.equal(opened.length, 2, "a stale menu must not open an ordinary session as a role");
  cleanups.forEach(cleanup => cleanup());
  assert.equal(registered, false);
});

test("partition omits dedicated role accounts but preserves mixed unloaded and project workspaces", () => {
  const managed = id => `/Users/test/Documents/Starry/角色工作区/${id.repeat(64)}`;
  let workspaceSnapshot = { items: [
    { workspaceId: "roles", path: managed("a"), sessionIds: ["role"] },
    { workspaceId: "mixed", path: managed("b"), sessionIds: ["role", "ordinary"] },
    { workspaceId: "empty", path: managed("c"), sessionIds: [] },
    { workspaceId: "unknown", path: managed("d"), sessionIds: ["unloaded"] },
    { workspaceId: "project", title: "Ada", path: "/Users/test/Documents", sessionIds: ["role"] },
  ], pinnedSessionIds: [], archivedSessionIds: [] };
  const snapshot = { ids: ["role", "ordinary"], byId: {
    role: { id: "role", projectionValues: { "starry.role": "Ada" } },
    ordinary: { id: "ordinary", projectionValues: {} },
  } };
  const subscribers = new Set(), cleanups = [];
  const list = read => ({ getSnapshot: read, subscribe: listener => {
    const changed = () => listener();
    subscribers.add(changed); return () => subscribers.delete(changed);
  } });
  const api = loadClient(null, new Map(), null, {
    react: {
      useState: value => [value, () => {}],
      useEffect: effect => cleanups.push(effect()),
    },
  });
  const { registrations, pendingSettings } = registerClient(api);
  pendingSettings.find(entry => entry.services.includes("workspaces") && entry.services.length === 3).apply({
    sessions: { list: list(() => snapshot) },
    workspaces: { list: list(() => workspaceSnapshot) },
    uiWorkspace: { openSession() {} },
  });
  const native = () => renderSidebar(registrations, { wide: true }).props.children[1].props;
  assert.deepEqual(Array.from(native().useSessions(value => value.ids)), ["ordinary"]);
  assert.deepEqual(Array.from(native().useWorkspaces(value => value.items), value => value.workspaceId),
    ["mixed", "unknown", "project"]);
  assert.deepEqual(Array.from(native().useWorkspaces(value => value.items[0].sessionIds)), ["ordinary"]);
  assert.deepEqual(Array.from(native().useWorkspaces(value => value.items[1].sessionIds)), ["unloaded"]);
  workspaceSnapshot = { ...workspaceSnapshot, items: workspaceSnapshot.items.map(workspace =>
    workspace.workspaceId === "roles" ? { ...workspace, sessionIds: ["role", "ordinary"] } : workspace) };
  assert.deepEqual(Array.from(native().useWorkspaces(value => value.items), value => value.workspaceId),
    ["roles", "mixed", "unknown", "project"]);
  for (const cleanup of cleanups) cleanup?.();
  assert.equal(subscribers.size, 0);
});

test("native ordering keeps invisible members and account preferences through sort and drag", () => {
  const snapshot = { phase: "ready", ids: ["r", "a", "b", "r2", "c"], byId: {
    r: { id: "r", projectionValues: { "starry.role": "Ada" } },
    r2: { id: "r2", projectionValues: { "starry.role": "Grace" } },
    a: { id: "a" }, b: { id: "b" }, c: { id: "c" },
  } };
  const workspaces = { phase: "ready", items: [
    { workspaceId: "mixed", sessionIds: ["r", "a", "b"] },
    { workspaceId: "roles", sessionIds: ["r2"] },
  ] };
  const view = { sessionOrderByAccount: {
    mixed: ["a", "r", "b"], roles: ["r2"],
    __flat_session_order__: ["r", "a", "b", "r2", "c"], "": ["c"],
  } };
  const { registrations, pendingSettings } = registerClient(loadClient());
  pendingSettings.find(entry => entry.services.length === 3 && entry.services.includes("workspaces")).apply({
    sessions: { list: { getSnapshot: () => snapshot } },
    workspaces: { list: { getSnapshot: () => workspaces } }, uiWorkspace: {},
  });
  const calls = [];
  const native = renderSidebar(registrations, {
    useStore: select => select(view),
    actions: Object.fromEntries(["retainAccountKeys", "syncSessionOrders", "setOrderBy", "setSessionOrder"]
      .map(name => [name, (...args) => calls.push({ name, args })])),
  }).props.children[1].props;
  const orders = { mixed: ["b", "a"], "": ["c"], __flat_session_order__: ["c", "b", "a"] };
  native.actions.retainAccountKeys(["mixed"]);
  assert.deepEqual(Array.from(calls.pop().args[0]).sort(), ["", "__flat_session_order__", "mixed", "roles"]);
  native.actions.setSessionOrder("mixed", ["b", "a"], orders);
  const drag = calls.pop();
  assert.deepEqual(Array.from(drag.args[1]), ["b", "r", "a"]);
  assert.deepEqual(Array.from(drag.args[2].roles), ["r2"]);
  assert.deepEqual(Array.from(drag.args[2].__flat_session_order__), ["r", "c", "b", "r2", "a"]);
  native.actions.setOrderBy("manual", orders);
  assert.deepEqual(Array.from(calls.pop().args[1].mixed), ["b", "r", "a"]);
  native.actions.syncSessionOrders(orders);
  assert.deepEqual(Array.from(calls.pop().args[0].roles), ["r2"]);
  assert.deepEqual(workspaces.items[0].sessionIds, ["r", "a", "b"]);
  assert.deepEqual(view.sessionOrderByAccount.mixed, ["a", "r", "b"], "adapter does not mutate the store");
  snapshot.phase = "loading"; snapshot.ids = ["a", "b"];
  native.actions.syncSessionOrders({ __flat_session_order__: ["b", "a"] });
  assert.deepEqual(Array.from(calls.pop().args[0].__flat_session_order__), ["r", "b", "a", "r2", "c"],
    "a partial session baseline must not erase members that have not loaded");
});

test("partition composes public native children and follows registration and unload lifetimes", async () => {
  const { registrations, pendingSettings, ctx, cleanups } = registerClient(loadClient());
  const original = ctx.slots.entries("sidebar.workspaces")[0];
  const hostStore = { identity: "native" }, hostInject = () => ({ permission: "host" });
  original.store = hostStore; original.inject = hostInject; original.locale = "native.locale";
  pendingSettings.find(entry => entry.services.length === 3 && entry.services.includes("workspaces")).apply({
    sessions: { list: {} }, workspaces: { list: {} }, uiWorkspace: {},
  });
  const wrapper = ctx.slots.entriesOfSlot("sidebar.workspaces")[0];
  assert.equal(ctx.slots.entries("sidebar.workspaces").length, 2, "native ledger is retained");
  assert.equal(wrapper.store, hostStore);
  assert.equal(wrapper.inject, hostInject);
  assert.equal(wrapper.locale, "native.locale");
  assert.ok(Object.keys(wrapper.children).every(name => name.startsWith("@starry/dsh-plugin/sidebar/")));
  const source = "sidebar.workspaces.session.row.action";
  const hook = { hooks: { permission: "host.permission" } };
  const releaseAction = ctx.slots.register({ name: source, id: "archive",
    inject: hostInject, store: hostStore, locale: "native.locale",
    children: { "native.action.detail": { kind: "single", scope: "root", inject: hook } },
  }, () => null);
  await new Promise(resolve => setImmediate(resolve));
  const alias = Object.keys(wrapper.children).find(name => name.endsWith(source));
  const mirrored = ctx.slots.entries(alias)[0];
  assert.equal(mirrored.inject, hostInject);
  assert.equal(mirrored.store, hostStore);
  assert.equal(mirrored.locale, "native.locale");
  assert.equal(Object.values(mirrored.children)[0].inject, hook);
  const calls = [];
  const mounted = mirrored.component({ renderSlot: (...args) => calls.push(args) });
  mounted.props.renderSlot("native.action.detail", { value: 1 }, { hookContext: "session" });
  assert.ok(calls[0][0].startsWith("@starry/dsh-plugin/sidebar/"));
  assert.equal(calls[0][2].hookContext, "session");
  releaseAction();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ctx.slots.entries(alias).length, 0);
  cleanups.forEach(cleanup => cleanup());
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(ctx.slots.entriesOfSlot("sidebar.workspaces"), [original], "unload restores the native owner");
  assert.equal(registrations.has("sidebar.session.action:starry-roles"), false);
});

test("native owner may arrive late and hot reload without keeping stale composition", async () => {
  const { pendingSettings, ctx, cleanups } = registerClient(loadClient());
  const original = ctx.slots.entries("sidebar.workspaces")[0];
  ctx.slots.disposeNative();
  pendingSettings.find(entry => entry.services.length === 3 && entry.services.includes("workspaces")).apply({
    sessions: { list: {} }, workspaces: { list: {} }, uiWorkspace: {},
  });
  assert.equal(ctx.slots.entries("sidebar.workspaces").length, 0);
  let dispose = ctx.slots.register({ name: "sidebar.workspaces", children: original.children }, original.component);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ctx.slots.entries("sidebar.workspaces").length, 2);
  const first = ctx.slots.entriesOfSlot("sidebar.workspaces")[0];
  dispose();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ctx.slots.entries("sidebar.workspaces").length, 0);
  dispose = ctx.slots.register({ name: "sidebar.workspaces", children: original.children }, original.component);
  await new Promise(resolve => setImmediate(resolve));
  const next = ctx.slots.entriesOfSlot("sidebar.workspaces")[0];
  assert.notEqual(next, first);
  assert.notEqual(Object.keys(next.children)[0], Object.keys(first.children)[0]);
  cleanups.forEach(cleanup => cleanup());
  dispose();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ctx.slots.entries("sidebar.workspaces").length, 0);
});

test("one native search filters both partitions and excludes remote role hits from ordinary results", async () => {
  const state = [], refs = [], memos = [];
  let stateIndex = 0, refIndex = 0, memoIndex = 0;
  const snapshot = { ids: ["r", "a"], byId: {
    r: { id: "r", displayTitle: "角色的对话", retainedBy: {}, projectionValues: { "starry.role": "Ada" } },
    a: { id: "a", displayTitle: "Ada", projectionValues: {} },
  } };
  const workspaces = { items: [{ workspaceId: "w", sessionIds: ["r", "a"] }],
    pinnedSessionIds: [], archivedSessionIds: [] };
  const { registrations, pendingSettings } = registerClient(loadClient(null, new Map(), null, { react: {
    useEffect: () => {},
    useMemo: (compute, deps) => {
      const index = memoIndex++;
      if (!memos[index] || !deps.every((dep, offset) => Object.is(dep, memos[index].deps[offset])))
        memos[index] = { value: compute(), deps };
      return memos[index].value;
    },
    useState: value => {
      const index = stateIndex++;
      if (!(index in state)) state[index] = typeof value === "function" ? value() : value;
      return [state[index], next => { state[index] = next; }];
    },
    useRef: value => { const index = refIndex++; return refs[index] ||= { current: value }; },
  } }));
  pendingSettings.find(entry => entry.services.length === 3 && entry.services.includes("workspaces")).apply({
    sessions: { list: { getSnapshot: () => snapshot, subscribe: () => () => {} } },
    workspaces: { list: { getSnapshot: () => workspaces, subscribe: () => () => {} } }, uiWorkspace: {},
  });
  const result = { items: [{ sessionId: "r", snippet: "moon" }, { sessionId: "a", snippet: "moon" }], hasMore: true };
  const search = async (_query, signal) => { assert.equal(signal, controller.signal); return result; };
  const render = () => {
    stateIndex = 0; refIndex = 0; memoIndex = 0;
    return renderSidebar(registrations, { wide: true,
      useSessionStatus: select => select(new Map()), usePanelInfo: select => select({ activePanelId: null }),
      useWorkspaceAccess: () => false, renderFactorySlot: () => null,
      searchSessions: search,
      open: () => {},
    });
  };
  const controller = new AbortController();
  let sidebar = render();
  sidebar.props.onChangeCapture({ target: { tagName: "INPUT", placeholder: "search.placeholder", value: "moon" } });
  sidebar = render();
  const nativeSearch = sidebar.props.children[1].props.searchSessions;
  const filtered = await nativeSearch("moon", controller.signal);
  assert.deepEqual(Array.from(filtered.items, value => value.sessionId), ["a"]);
  assert.equal(filtered.hasMore, true, "host pagination evidence is preserved");
  sidebar = render();
  assert.equal(sidebar.props.children[1].props.searchSessions, nativeSearch,
    "publishing role matches must not restart the native search effect");
  const section = sidebar.props.children[0];
  const groups = section.type(section.props).props.children[1].props.children;
  assert.equal(groups.length, 1,
    "remote content matches appear in the role partition");
  const group = groups[0].type(groups[0].props);
  assert.equal(group.props.open, true, "search reveals matches in collapsed groups");
  sidebar.props.onKeyDownCapture({ key: "Escape", target: { tagName: "INPUT", placeholder: "search.placeholder" } });
  assert.equal(render().props.children[0].props.query, "");
  render().props.onChangeCapture({ target: { tagName: "INPUT", placeholder: "search.placeholder", value: "missing" } });
  sidebar = render();
  assert.equal(sidebar.props.children[0].type(sidebar.props.children[0].props).props.children[1].props.children.length, 0);
  sidebar.props.onClickCapture({ target: { closest: () => ({ getAttribute: () => "search.clear" }) } });
  assert.equal(render().props.children[0].props.query, "");
  assert.deepEqual(result.items.map(item => item.sessionId), ["r", "a"], "remote result is not mutated");
});

test("role groups use backend, account and card across workspaces, retaining collapse on restore", () => {
  const target = { library: "account:0123456789abcdef0123456789abcdef", id: "character-a",
    backendId: "https://api.starry.example", accountId: "1001" };
  const role = (id, title, updatedAt, character = target) => ({
    id, displayTitle: title, updatedAt, retainedBy: {}, projectionValues: {
      "starry.role": "同名角色", "starry.role-appearance": character,
    },
  });
  let snapshot = { ids: ["a1", "a2", "b1", "c1", "other"], byId: {
    a1: role("a1", "第一次对话", 1), a2: role("a2", "第二次对话", 2),
    b1: role("b1", "另一个角色的对话", 3, { ...target, id: "character-b" }),
    c1: role("c1", "另一工作区的对话", 4),
    other: { id: "other", displayTitle: "同名角色", projectionValues: {} },
  } };
  let workspaceSnapshot = { items: [
    { workspaceId: "wa", title: "Documents", sessionIds: ["a1", "a2", "b1", "other"] },
    { workspaceId: "wc", title: "另一个文件夹", sessionIds: ["c1"] },
  ], pinnedSessionIds: [], archivedSessionIds: [] };
  const stored = new Map();
  const states = [];
  const api = loadClient(null, stored, null, { react: {
    useRef: () => ({ current: null }),
    useState: value => [typeof value === "function" ? value() : value === null ? {} : value, value => states.push(value)],
    useEffect: () => {},
    useSyncExternalStore: (_subscribe, read) => read(),
  } });
  const { registrations, pendingSettings } = registerClient(api);
  pendingSettings.find(entry => entry.services.includes("workspaces") && entry.services.length === 3).apply({
    sessions: { list: { getSnapshot: () => snapshot, subscribe: () => () => {} } },
    workspaces: { list: { getSnapshot: () => workspaceSnapshot, subscribe: () => () => {} } },
    uiWorkspace: { openSession: () => {} },
  });
  const sidebar = renderSidebar(registrations, {
    wide: true, renderFactorySlot: () => null,
    useSessionStatus: read => read(new Map()), useWorkspaceAccess: () => true,
    usePanelInfo: read => read({ activePanelId: null }),
  });
  const section = sidebar.props.children[0];
  const render = () => section.type(section.props).props.children[1].props.children;
  let groups = render();
  assert.equal(groups.length, 2, "the same card shares one group across workspaces");
  assert.ok(groups.every(group => group.props.group.title === "同名角色"),
    "group labels use character names even when the workspace is Documents");
  const shared = groups.find(group => group.props.group.sessions.length === 3);
  assert.deepEqual(Array.from(shared.props.group.sessions, session => session.id), ["c1", "a2", "a1"]);
  assert.equal(shared.props.group.workspaces.get("c1").workspaceId, "wc");
  assert.equal(shared.props.group.workspaces.get("a2").workspaceId, "wa");
  assert.equal(shared.props.group.title, "同名角色", "renamed conversations do not rename their parent");
  for (const id of ["wa", "wc"]) {
    stored.set("@starry/dsh-plugin/role-workspace:" + JSON.stringify([id, target.library, target.id]), "closed");
  }
  stored.set("@starry/dsh-plugin/role-workspace:" + JSON.stringify(["a1", target.library, target.id]), "open");
  const node = shared.type(shared.props);
  assert.equal(node.props.open, true, "an open preference follows a session that has since been attached");
  const iconSlot = node.props.children[0].props.children.find(
    child => child?.props?.className === "starry-role-slot starry-role-person",
  );
  const icon = iconSlot.props.children;
  assert.equal(icon.type(icon.props).type, "svg");
  assert.equal(icon.type(icon.props).props.children[0].type, "circle", "parent uses the person icon");
  node.props.onToggle({ currentTarget: { open: false } });
  assert.equal(states.at(-2), false);
  assert.equal(shared.type(shared.props).props.open, false, "restoring a group reads its saved collapse state");
  snapshot = { ...snapshot, ids: [...snapshot.ids, "a3"],
    byId: { ...snapshot.byId, a3: role("a3", "新会话", 5) } };
  workspaceSnapshot = { ...workspaceSnapshot, items: workspaceSnapshot.items.map(workspace =>
    workspace.workspaceId === "wa" ? { ...workspace, sessionIds: [...workspace.sessionIds, "a3"] } : workspace) };
  groups = render();
  const extended = groups.find(group => group.props.group.sessions.length === 4);
  assert.equal(extended.props.group.key, shared.props.group.key, "new conversations reuse the parent");
  assert.equal(extended.type(extended.props).props.open, false, "list refresh preserves collapse");
  snapshot.byId.a3 = { ...snapshot.byId.a3, retainedBy: { mainView: 1 } };
  const active = render().find(group => group.props.group.sessions.length === 4);
  assert.equal(active.type(active.props).props.open, true, "restored active conversation is visible");
  workspaceSnapshot = { ...workspaceSnapshot, items: workspaceSnapshot.items.map(workspace =>
    workspace.workspaceId === "wa" ? { ...workspace, title: "角色工作区新名字" } : workspace) };
  assert.equal(render().find(group => group.props.group.sessions.length === 4).props.group.title, "同名角色",
    "workspace renames do not replace the character name");
  assert.ok(groups.every(group => group.props.group.sessions.every(session => session.id !== "other")));
});

test("role folder expands in batches and creates another conversation from its durable selection", async () => {
  const ids = Array.from({ length: 12 }, (_, i) => `r${i}`);
  const snapshot = { ids: [...ids, "blank"], byId: Object.fromEntries([...ids, "blank"].map((id, i) =>
    [id, { id, blank: id === "blank", displayTitle: `Conversation ${i}`, updatedAt: 100 - i,
      retainedBy: {}, projectionValues: { "starry.role": "Ada", "starry.role-appearance": {
        library: "account:0123456789abcdef0123456789abcdef", id: "ada", backendId: "https://api.starry.example", accountId: "1001",
      } } }])) };
  let workspace = { items: [{ workspaceId: "wa", path: "/roles/Ada", title: "Documents",
    sessionIds: snapshot.ids }], pinnedSessionIds: [], archivedSessionIds: [] };
  const states = [];
  let inGroup = false, cursor = 0, allowed = true, activePanelId = null, selectionAvailable = true, failSubmit = false;
  const statuses = new Map();
  const calls = [];
  const submitIds = [];
  const api = loadClient(null, new Map(), null, { crypto: webcrypto,
    react: {
      useRef: () => ({ current: null }),
      useState: initial => {
        if (!inGroup) return [typeof initial === "function" ? initial() : initial === null ? {} : initial, () => {}];
        const index = cursor++;
        if (!(index in states)) states[index] = typeof initial === "function" ? initial() : initial;
        return [states[index], value => { states[index] = value; }];
      },
      useEffect: () => {},
      useSyncExternalStore: (_subscribe, read) => read(),
    },
    fetch: async (url, options) => {
      assert.equal(url, "api/starry.role-operations");
      assert.equal(options.credentials, "same-origin");
      assert.equal(options.cache, "no-store");
      const input = JSON.parse(options.body);
      assert.equal(input.sourceId, "r0");
      assert.equal(input.kind, "new");
      assert.equal(input.action, "start");
      assert.equal(input.role, undefined, "the native owner reads the durable selection");
      calls.push("start");
      submitIds.push(input.requestId);
      return !selectionAvailable ? new Response("route missing", { status: 404 })
        : failSubmit ? Response.json({ status: "error", message: "连接 Starry 服务失败" })
        : !workspace.items.length ? Response.json({ status: "error", message: "原会话的工作区不可用" })
        : Response.json({ status: "committed", sessionId: "next" });
    },
  });
  const { registrations, pendingSettings } = registerClient(api);
  const services = {
    workspaces: { list: { getSnapshot: () => workspace, subscribe: () => () => {} } },
    sessions: {
      list: { getSnapshot: () => snapshot, subscribe: () => () => {} },
    },
    uiWorkspace: { openSession: id => { calls.push(`open:${id}`); } },
  };
  pendingSettings.find(entry => entry.services.join() === "uiWorkspace").apply(services);
  pendingSettings.find(entry => entry.services.includes("workspaces") && entry.services.length === 3).apply(services);
  const sidebar = renderSidebar(registrations, {
    wide: true, renderFactorySlot: () => null,
    useSessionStatus: read => read(statuses), useWorkspaceAccess: () => allowed,
    usePanelInfo: read => read({ activePanelId }),
  });
  const section = sidebar.props.children[0];
  const render = () => {
    inGroup = false;
    const groups = section.type(section.props).props.children[1].props.children;
    inGroup = true; cursor = 0;
    return groups[0].type(groups[0].props);
  };
  const rows = node => node.props.children[2].props.children;
  const overflow = node => node.props.children[4];
  let node = render();
  assert.equal(rows(node).length, 6, "five content rows plus the blank row");
  overflow(node).props.onClick();
  assert.equal(rows(render()).length, 11);
  overflow(render()).props.onClick();
  assert.equal(rows(render()).length, 13);
  overflow(render()).props.onClick();
  assert.equal(rows(render()).length, 6);
  statuses.set("r8", { completionUnread: true, running: false });
  assert.equal(rows(render()).length, 10, "unread completion raises the visible watermark");
  statuses.delete("r8");
  assert.equal(rows(render()).length, 10, "automatic raises persist until collapse");
  node = render();
  node.props.onToggle({ currentTarget: { open: false } });
  assert.equal(render().props.open, false);
  assert.equal(rows(render()).length, 6, "collapse resets overflow");
  const newButton = render().props.children[0].props.children[3].props.children[0];
  let stopped = false;
  newButton.props.onClick({ preventDefault() {}, stopPropagation: () => { stopped = true; } });
  assert.equal(stopped, true);
  assert.equal(render().props.open, true, "preparation status is visible after creating from a folded group");
  assert.equal(render().props.children[0].props.children[3].props.children[0].props.disabled, true);
  for (let tick = 0; tick < 5; tick++) await new Promise(setImmediate);
  assert.deepEqual(calls, ["start", "open:next"]);
  assert.equal(render().props.children[5], null);
  calls.length = 0;
  failSubmit = true;
  render().props.children[0].props.children[3].props.children[0].props.onClick({
    preventDefault() {}, stopPropagation() {},
  });
  for (let tick = 0; tick < 5; tick++) await new Promise(setImmediate);
  assert.deepEqual(calls, ["start"]);
  assert.match(render().props.children[5].props.children, /连接 Starry/);
  const failedRequest = submitIds.at(-1);
  failSubmit = false;
  calls.length = 0;
  render().props.children[0].props.children[3].props.children[0].props.onClick({
    preventDefault() {}, stopPropagation() {},
  });
  for (let tick = 0; tick < 5; tick++) await new Promise(setImmediate);
  assert.deepEqual(calls, ["start", "open:next"],
    "retrying from the group continues its original receiving session");
  assert.equal(submitIds.at(-1), failedRequest);
  snapshot.byId.r0.retainedBy = { mainView: 1 };
  assert.equal(rows(render())[0].props["aria-current"], "page");
  activePanelId = "starry-me";
  assert.equal(rows(render())[0].props["aria-current"], undefined,
    "switching panels clears the conversation highlight like the native workspace");
  activePanelId = null;
  calls.length = 0;
  selectionAvailable = false;
  render().props.children[0].props.children[3].props.children[0].props.onClick({
    preventDefault() {}, stopPropagation() {},
  });
  for (let tick = 0; tick < 5; tick++) await new Promise(setImmediate);
  assert.deepEqual(calls, ["start"], "unavailable host route never opens another session");
  assert.match(render().props.children[5].props.children, /角色服务不可用/);
  calls.length = 0;
  selectionAvailable = true;
  const owningWorkspace = workspace;
  const createFromRemovedWorkspace = render().props.children[0].props.children[3].props.children[0].props.onClick;
  workspace = { ...workspace, items: [] };
  createFromRemovedWorkspace({ preventDefault() {}, stopPropagation() {} });
  for (let tick = 0; tick < 5; tick++) await new Promise(setImmediate);
  assert.deepEqual(calls, ["start"], "missing source ownership cannot silently register another workspace");
  assert.match(render().props.children[5].props.children, /原会话的工作区不可用/);
  workspace = owningWorkspace;
  allowed = false;
  assert.equal(render().props.children[0].props.children[3].props.children[0], false,
    "workspace creation access controls the new conversation action");
});

test("web role entry waits for the host to commit before navigating", async () => {
  const calls = [];
  const role = { version: 2, title: "Ada", backendId: "https://api.starry.example", accountId: "1001",
    assetLocators: ["account:alice#character/ada"], expectedVersions: {} };
  let workspaceAvailable = true, accepted = true;
  const api = loadClient("https://starry.example/", new Map(), null, {
    fetch: async (url, options) => {
      assert.equal(url, "api/starry.role-operations");
      assert.equal(options.method, "POST");
      const input = JSON.parse(options.body);
      assert.equal(input.kind, "new");
      assert.equal(input.action, "start");
      assert.deepEqual(input.role, role);
      calls.push("start");
      return !workspaceAvailable ? Response.json({ message: "无法准备角色工作区" }, { status: 500 })
        : accepted ? Response.json({ status: "committed", sessionId: "normal-session" })
        : Response.json({ status: "error", message: "角色库不可用" });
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
  const operation = pendingSettings.find(entry => entry.services.join() === "uiWorkspace");
  operation.apply({
    uiWorkspace: { openSession: id => { calls.push(`open:${id}`); } },
  });
  assert.equal(registrations.has("sidebar.workspaces:undefined"), true,
    "command service registration does not own the sidebar");
  const receive = api.listeners.get("message");
  const event = { source: child, origin: "https://starry.example", data: {
    type: "starry.conversation.start", version: 1, roleProtocol: 1, requestId: "request-1", role,
  } };
  receive({ ...event, data: { ...event.data, roleProtocol: undefined } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, []);
  assert.equal(replies.at(-1).retryable, false);
  assert.match(replies.at(-1).message, /请更新 Starry 网页/);
  receive(event);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ["start", "acknowledged", "open:normal-session"]);
  assert.equal(replies.at(-1).ok, true);
  calls.length = 0;
  accepted = false;
  receive({ ...event, data: { ...event.data, requestId: "request-2" } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ["start"]);
  assert.equal(replies.at(-1).ok, false);
  assert.equal(replies.at(-1).message, "角色库不可用");
  receive({ ...event, origin: "https://attacker.example" });
  assert.deepEqual(calls, ["start"], "foreign page cannot launch a role session");
  calls.length = 0;
  workspaceAvailable = false;
  receive({ ...event, data: { ...event.data, requestId: "request-3" } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ["start"], "failed provisioning cannot use an existing project");
  assert.equal(replies.at(-1).message, "无法准备角色工作区");
});

test("duplicates and renderer reload reconcile the same native preparation request", async () => {
  const stored = new Map();
  const role = { version: 2, title: "Ada", backendId: "https://api.starry.example", accountId: "1001",
    assetLocators: ["account:alice#character/ada"], expectedVersions: {} };
  let opened = 0, completeStatus, committed = false;
  const requests = [];
  const gate = new Promise(resolve => { completeStatus = resolve; });
  const operation = {
    uiWorkspace: { openSession: () => { opened++; } },
  };
  function page() {
    const api = loadClient("https://starry.example/", stored, null, {
      setTimeout: callback => { callback(); return 1; },
      fetch: async (url, options) => {
        assert.equal(url, "api/starry.role-operations");
        const input = JSON.parse(options.body);
        assert.equal(input.requestId, "same-request");
        requests.push(input.action);
        if (input.action === "status") await gate;
        return Response.json(committed ? { status: "committed", sessionId: "receiving" }
          : { status: "authorizing", message: "正在准备",
            authorizationUrl: "https://api.starry.example/oauth/authorize?state=public" });
      },
    });
    const registered = registerClient(api);
    registered.pendingSettings.find(entry => entry.services.join() === "uiWorkspace").apply(operation);
    const frame = registered.registrations.get("main:starry").renderer().props.children.at(-1);
    const replies = [];
    const child = { postMessage: value => replies.push(value) };
    frame.props.ref.current = { contentWindow: child };
    return { api, frame, replies, send: () => api.listeners.get("message")({
      source: child, origin: "https://starry.example", data: {
        type: "starry.conversation.start", version: 1, roleProtocol: 1, requestId: "same-request", role,
      },
    }) };
  }
  const original = page();
  original.send(); original.send();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(requests, ["start", "status"]);
  assert.equal(original.replies.at(-1).type, "starry.conversation.progress");
  original.api.cleanups.forEach(cleanup => cleanup());
  original.frame.props.ref.current = null;
  committed = true;
  completeStatus();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(opened, 0, "unloaded page cannot acknowledge or navigate");
  const reloaded = page();
  reloaded.send();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(requests, ["start", "status", "start"], "a reload reconciles the same request with the host");
  assert.equal(opened, 1);
  assert.equal(reloaded.replies.at(-1).ok, true);
});

test("Cordis launcher stops when its navigation service is disposed", async () => {
  const root = new Context();
  const registrations = new Map();
  const calls = [];
  const api = loadClient("https://starry.example/", new Map(), null, {
    fetch: async (url, options) => {
      assert.equal(url, "api/starry.role-operations");
      assert.deepEqual(JSON.parse(options.body).role, role);
      calls.push("start");
      return Response.json({ status: "committed", sessionId: "normal-session" });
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
      ctx.provide("workspaces", { list: { getSnapshot: () => ({
        phase: "ready", items: [{ workspaceId: "workspace", sessionIds: [] }],
      }) } });
      ctx.provide("sessions", {
        list: { getSnapshot: () => ({ phase: "ready", ids: [], byId: {} }), subscribe: () => () => {} },
      });
    });
    await root.plugin(api);
    const frame = registrations.get("main:starry").renderer().props.children.at(-1);
    const child = { postMessage: value => replies.push(value) };
    frame.props.ref.current = { contentWindow: child };
    const receive = api.listeners.get("message");
    async function request(requestId) {
      receive({ source: child, origin: "https://starry.example", data: {
        type: "starry.conversation.start", version: 1, roleProtocol: 1, requestId, role,
      } });
      await new Promise(resolve => setImmediate(resolve));
    }
    await request("before-namespace");
    assert.equal(replies.at(-1).ok, false);
    assert.equal(replies.at(-1).message, "DSH 会话服务尚未准备好");
    assert.deepEqual(calls, [], "do not create a session before navigation is available");

    const navigation = await root.plugin(ctx => {
      ctx.provide("uiWorkspace", { openSession: id => calls.push(`open:${id}`) });
    });
    await request("ready-namespace");
    assert.equal(replies.at(-1).ok, true);
    assert.deepEqual(calls, ["start", "open:normal-session"]);

    const callsBeforeDisposal = calls.length;
    await navigation.dispose();
    await request("removed-namespace");
    assert.equal(replies.at(-1).ok, false);
    assert.equal(replies.at(-1).message, "DSH 会话服务尚未准备好");
    assert.equal(calls.length, callsBeforeDisposal, "disposing navigation also releases the launcher");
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

test("desktop remembers by default, restores once, clears on logout and preserves opt-out", async () => {
  const origin = "https://dustarry.com";
  const preferences = new Map();
  let clock = Date.now();
  let stored, activeAccount = "1000", enrolledKey, enrollments = 0, signed = 0, cleared = false, intent = [];
  const verifier = webcrypto.getRandomValues(new Uint8Array(32));
  const challenge = createHash("sha256").update(Buffer.from(verifier).toString("base64url")).digest("base64url");
  const indexedDB = {
    open() {
      const opening = { result: { close() {}, transaction() {
        const transaction = { objectStore: () => ({
          get: () => ({ result: stored }),
          put(value) { stored = value; return {}; },
          delete() { stored = undefined; return {}; },
        }) };
        queueMicrotask(() => transaction.oncomplete());
        return transaction;
      } } };
      queueMicrotask(() => opening.onsuccess());
      return opening;
    },
  };
  const mount = async (host = { protocol: "dsh-app:", hostname: "app" }) => {
    const state = [], refs = [], effects = [];
    let cursor = 0, refCursor = 0, timer, renderingGuest = false;
    const react = {
      useState(value) { if (!renderingGuest) return [typeof value === "function" ? value() : value, () => {}];
        const at = cursor++; if (!(at in state)) state[at] = typeof value === "function" ? value() : value;
        return [state[at], next => { state[at] = next; }]; },
      useRef(value) { return renderingGuest ? refs[refCursor++] ||= { current: value } : { current: value }; },
      useEffect(effect) { if (renderingGuest) effects.push(effect); },
    };
    const browser = {
      acquire: async () => ({ lease: "fixture-lease", partition: "temporary-guest" }),
      release: async () => {},
      onOpenRequested: () => () => {},
    };
    const api = loadClient(origin, preferences, { protocolVersion: 1, browser }, {
      react, crypto: webcrypto, indexedDB, location: host, setInterval: callback => { timer = callback; return 1; },
      Date: class extends Date { static now() { return clock; } },
    });
    const page = registerClient(api).registrations.get("main:starry").renderer();
    const native = page.props.children.at(-1);
    renderingGuest = true;
    function render() { cursor = 0; refCursor = 0; effects.length = 0; return native.type(native.props); }
    render();
    const dispose = effects[0]();
    await new Promise(setImmediate);
    const guest = {
      getURL: () => origin + "/",
      addEventListener() {},
      removeEventListener() {},
      async executeJavaScript(script) {
        if (script.includes("__starryConversationMailbox")) return intent.splice(0);
        if (script.includes('"type":"starry.device.cleared"')) { cleared = true; return null; }
        const matches = [...script.matchAll(/window\.postMessage\((\{.*?\}),location\.origin\)/g)];
        const message = JSON.parse(matches.at(-1)[1]);
        assert.equal(Object.hasOwn(message, "verifier"), false, "Web verifier never crosses to the renderer");
        if (message.type === "starry.device.enroll") {
          enrollments++;
          const raw = Buffer.from(message.publicKey, "base64url");
          enrolledKey = await webcrypto.subtle.importKey("raw", raw, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
          return { ok: true, keyId: createHash("sha256").update(raw).digest("base64url"),
            accountId: activeAccount, expiresAt: clock + 600000 };
        }
        if (message.type === "starry.device.probe") return { status: "anonymous", requestId: message.requestId, challenge };
        if (message.type === "starry.device.restore") {
          signed++;
          const payload = ["starry.dsh.restore.v1", origin, "https://api.dustarry.com", stored.keyId, challenge, message.signedAt];
          assert.equal(await webcrypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" },
            enrolledKey, Buffer.from(message.signature, "base64url"), Buffer.from(payload.join("\n"))), true);
          activeAccount = stored.accountId;
          return { status: "restored" };
        }
        return { accountId: activeAccount, avatarKey: "", username: activeAccount ? "Alice" : "" };
      },
    };
    render().props.ref(guest);
    const tick = async () => { timer(); await new Promise(setImmediate); };
    return { native, tick, dispose };
  };
  let app = await mount({ protocol: "https:", hostname: "app" });
  await app.tick();
  assert.equal(enrollments, 0, "ordinary browser never enrolls");
  app.dispose();
  app = await mount();
  await app.tick();
  for (let attempt = 0; !stored && attempt < 20; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(stored.privateKey.extractable, false);
  assert.equal(enrollments, 1, "authenticated desktop guest enrolls without a button click");
  app.dispose();
  activeAccount = "";
  app = await mount({ protocol: "https:", hostname: "app" });
  await app.tick();
  assert.equal(signed, 0, "regular browser renderer cannot invoke device login");
  app.dispose();
  app = await mount();
  await app.tick();
  for (let attempt = 0; !activeAccount && attempt < 20; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(activeAccount, "1000");
  await app.tick();
  assert.equal(signed, 1, "focus and poll do not keep issuing new sessions");
  intent = [{ type: "starry.device.clear", version: 1, accountId: "1000" }];
  await app.tick();
  assert.equal(stored, undefined);
  assert.equal(cleared, true, "device removal is acknowledged to the guest");
  await app.tick();
  assert.equal(enrollments, 1, "an old signed-in snapshot during logout must not re-enroll");
  activeAccount = "";
  await app.tick();
  activeAccount = "1000";
  await app.tick();
  for (let attempt = 0; !stored && attempt < 20; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(enrollments, 2, "a later sign-in can enroll again");
  app.native.props.deviceControl.current();
  await app.tick();
  assert.equal(stored, undefined);
  app.dispose();
  app = await mount();
  await app.tick();
  assert.equal(enrollments, 2, "an explicit opt-out survives plugin restart");
  app.native.props.deviceControl.current();
  await app.tick();
  for (let attempt = 0; !stored && attempt < 20; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(enrollments, 3, "turning the preference on re-enrolls the signed-in account");
  clock += 600001;
  await app.tick();
  await app.tick();
  assert.equal(stored, undefined, "expired permission is removed");
  assert.equal(enrollments, 3, "polling an existing session must not extend device permission");
  app.dispose();
});

async function deviceRetryFixture(t, initialReply) {
  const origin = "https://dustarry.com";
  const pair = await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  let clock = Date.now(), rendering = null, reply = initialReply, restores = 0, probes = 0, intent = [];
  let stored = { privateKey: pair.privateKey, keyId: "device-key", accountId: "1000", expiresAt: clock + 600000 };
  const indexedDB = { open() {
    const opening = { result: { close() {}, transaction() {
      const transaction = { objectStore: () => ({
        get: () => ({ result: stored }),
        put(value) { stored = value; return {}; },
        delete() { stored = undefined; return {}; },
      }) };
      queueMicrotask(() => transaction.oncomplete());
      return transaction;
    } } };
    queueMicrotask(() => opening.onsuccess());
    return opening;
  } };
  const api = loadClient(origin, new Map(), {
    protocolVersion: 1, browser: {
      acquire: async () => ({ lease: webcrypto.randomUUID(), partition: "temporary" }),
      release: async () => {}, onOpenRequested: () => () => {},
    },
  }, {
    crypto: webcrypto, indexedDB, location: { protocol: "dsh-app:", hostname: "app" },
    Date: class extends Date { static now() { return clock; } },
    setInterval(callback) { rendering.timer = callback; return 1; },
    react: {
      useState(value) {
        if (!rendering) return [typeof value === "function" ? value() : value, () => {}];
        const at = rendering.stateCursor++;
        if (!(at in rendering.states)) rendering.states[at] = typeof value === "function" ? value() : value;
        const owner = rendering;
        return [owner.states[at], next => { owner.states[at] = next; }];
      },
      useRef(value) { return rendering ? rendering.refs[rendering.refCursor++] ||= { current: value } : { current: value }; },
      useEffect(effect) { if (rendering) rendering.effects.push(effect); },
    },
  });
  const native = registerClient(api).registrations.get("main:starry").renderer().props.children.at(-1);
  async function mount() {
    const owner = { states: [], refs: [], effects: [], stateCursor: 0, refCursor: 0, timer: null };
    function render() {
      rendering = owner; owner.stateCursor = owner.refCursor = 0; owner.effects.length = 0;
      return native.type(native.props);
    }
    render();
    const dispose = owner.effects[0]();
    t.after(dispose);
    await new Promise(setImmediate);
    const events = new Map();
    let handled = false;
    const guest = {
      getURL: () => origin + "/",
      addEventListener: (type, callback) => events.set(type, callback),
      removeEventListener: type => events.delete(type),
      async executeJavaScript(script) {
        if (script.includes("__starryConversationMailbox")) return intent.splice(0);
        if (script.includes('"type":"starry.device.cleared"')) return null;
        const messages = [...script.matchAll(/window\.postMessage\((\{.*?\}),location\.origin\)/g)];
        const message = JSON.parse(messages.at(-1)[1]);
        if (message.type === "starry.device.probe") {
          probes++;
          return handled ? { status: "settled" }
            : { status: "anonymous", requestId: message.requestId, challenge: "a".repeat(43) };
        }
        if (message.type === "starry.device.restore") {
          handled = true; restores++;
          return typeof reply === "function" ? reply() : reply;
        }
        return { accountId: "", avatarKey: "", username: "" };
      },
    };
    render().props.ref(guest);
    async function tick() {
      owner.timer();
      for (let i = 0; i < 20; i++) await new Promise(resolve => setTimeout(resolve, 2));
    }
    return { tick, dispose, navigate() { handled = false; events.get("dom-ready")(); } };
  }
  return { mount, advance() { clock += 5001; }, setReply(value) { reply = value; },
    clear() { intent.push({ type: "starry.device.clear", version: 1, accountId: "1000" }); },
    get restores() { return restores; }, get probes() { return probes; }, get stored() { return stored; } };
}

for (const [name, initialReply] of [
  ["unavailable", { status: "unavailable" }], ["timeout", null],
  ["guest rejection", () => { throw new Error("guest gone"); }],
]) {
  test(`device restore retries after ${name} in a fresh guest without reloading the plugin`, async t => {
    const fixture = await deviceRetryFixture(t, initialReply);
    let app = await fixture.mount();
    await app.tick();
    assert.equal(fixture.restores, 1);
    fixture.advance();
    await app.tick();
    assert.equal(fixture.restores, 1, "the consumed verifier is never retried in the same document");
    app.dispose();
    app = await fixture.mount();
    fixture.setReply({ status: "restored" });
    await app.tick();
    assert.equal(fixture.restores, 2, "the same loaded plugin can retry using a fresh guest");
    app.dispose();
    fixture.advance();
    app = await fixture.mount();
    await app.tick();
    assert.equal(fixture.restores, 2, "successful restore stays terminal even if the profile reply is delayed");
    assert.ok(fixture.stored, "transient errors and success retain the device key");
  });
}

test("device retry is limited across guests and permits a new document after navigation", async t => {
  const fixture = await deviceRetryFixture(t, { status: "unavailable" });
  let app = await fixture.mount();
  await app.tick();
  app.dispose();
  app = await fixture.mount();
  await app.tick();
  assert.equal(fixture.restores, 1, "fresh guests obey the retry interval");
  fixture.advance();
  await app.tick();
  assert.equal(fixture.restores, 2);
  fixture.setReply({ status: "revoked" });
  app.navigate();
  fixture.advance();
  await app.tick();
  assert.equal(fixture.restores, 3);
  assert.equal(fixture.stored, undefined, "revocation clears the device key");
  fixture.advance();
  app.dispose();
  app = await fixture.mount();
  await app.tick();
  assert.equal(fixture.restores, 3, "revocation cannot be undone by a fresh guest");
});

test("logout during an outstanding restore prevents a new guest from retrying it", async t => {
  let finish;
  const fixture = await deviceRetryFixture(t, () => new Promise(resolve => { finish = resolve; }));
  let app = await fixture.mount();
  await app.tick();
  assert.equal(fixture.restores, 1);
  fixture.clear();
  await app.tick();
  app.dispose();
  fixture.advance();
  app = await fixture.mount();
  finish({ status: "unavailable" });
  await app.tick();
  assert.equal(fixture.stored, undefined);
  assert.equal(fixture.restores, 1, "late failure must not reset the explicit logout state");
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
  component.props.active = false;
  render();
  timer();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 4, "retained hidden guest does not poll");
  assert.equal(released, 0, "hiding does not release the native lease");
  component.props.active = true;
  render();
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
  assert.equal(sent[0].message.host.roleProtocol, 1);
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
    assert.equal(footer.type(footer.props).props["aria-current"], "page");
    ctx.layout.selectPanel("starry-me");
    assert.equal(footer.type(footer.props).props["aria-current"], undefined,
      "leaving the profile removes selection even if the button retains focus");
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
