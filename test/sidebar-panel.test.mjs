import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { createHash, webcrypto } from "node:crypto";
import test from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { builtInRolePresets, defaultRolePreset } from "../lib/dsh/conversation-config.js";

const clientSource = readFileSync(new URL("../client/index.js", import.meta.url), "utf8");

function loadClient(savedUrl, stored = new Map(), desktop = null, runtime = {}) {
  let api;
  let summaries;
  const access = runtime.accessBaseline ?? {};
  if (savedUrl) stored.set("@starry/dsh-plugin/web-url:v2", savedUrl);
  const listeners = new Map();
  const refs = [];
  const cleanups = [];
  let hookScope;
  const jsx = (type, props, key) => ({ type, props, ...(key === undefined ? {} : { key: String(key) }) });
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
      constructor(type, options) { this.type = type; this.detail = options?.detail; }
    },
    Promise,
    structuredClone,
    AbortController,
    console,
    fetch: async (url, options) => {
      if (summaries && url === 'api/starry.role-operations') {
        const request = JSON.parse(options.body);
        if (request.action === 'summaries') {
          const items = await summaries(request.sessionIds);
          return { ok: true, json: async () => ({ items }) };
        }
      }
      return runtime.fetch(url, options);
    },
    document: runtime.document,
    ResizeObserver: runtime.ResizeObserver,
    Date: runtime.Date || Date,
    performance,
    window: {
      dshDesktop: desktop,
      __DSH_REMOTE_ACCESS__: access,
      crypto: runtime.crypto,
      indexedDB: runtime.indexedDB,
      location: runtime.location,
      innerWidth: runtime.innerWidth || 1200,
      innerHeight: runtime.innerHeight || 800,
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
          if (name === "react") {
            const hooks = { ...react, ...runtime.react };
            for (const name of ["useState", "useRef", "useEffect", "useLayoutEffect"]) {
              const fallback = hooks[name];
              hooks[name] = (...args) => (hookScope?.[name] ?? fallback)(...args);
            }
            return hooks;
          }
          if (name === "react-dom") return { createPortal: (child, container) => ({ child, container }) };
          if (name === "react/jsx-runtime") return { jsx, jsxs: jsx, Fragment: "Fragment" };
          if (name === "@deepseek-ai/dsh-client-ui-primitives") return {
            Menu: "native-menu", MenuItemButton: "native-menu-item", Modal: "native-modal", Button: "native-button",
            SettingsForm: "native-settings-form", SettingsSecretField: "native-secret-field", SettingsValueField: "native-value-field",
            IconEllipsisOutlineRegular: "ellipsis", IconTrashOutlineRegular: "trash",
            IconEyeOutlineRegular: "eye", IconLayersOutlineRegular: "layers",
            relativeTime: () => ({ unit: "now", n: 0 }),
            IconTriangleRightFillRegular: "triangle", IconNewChatOutlineRegular: "new-chat",
            IconPinFillRegular: "pin", StateDot: "state-dot",
          };
          throw new Error(`Unexpected require: ${name}`);
        });
      } },
    },
  });
  return Object.assign(api, { stored, listeners, refs, cleanups, access,
    withHooks(hooks, render) {
      const previous = hookScope;
      hookScope = hooks;
      try { return render(); }
      finally { hookScope = previous; }
    },
    respond(read) { summaries = read; },
  });
}

const revision = 'f'.repeat(64);
function installed(titleAtSelection = 'Ada', editionId = 'a'.repeat(64), pairingId = 'b'.repeat(64)) {
  return { status: 'active', editionId, pairingId, titleAtSelection, targetRevision: revision };
}
const recovery = { status: 'recovery' };
const flushSummaries = () => new Promise(resolve => setTimeout(resolve, 5));
async function mountSummaries(api, pending, list, rows, workspaces = { items: [] }) {
  api.access.owner = true;
  api.respond(ids => ids.map(sessionId => ({ sessionId, ...(rows[sessionId] ?? { status: 'unbound' }) })));
  const original = list.getSnapshot;
  list.getSnapshot = function () {
    const snapshot = original.call(this);
    const byId = Object.fromEntries(Object.entries(snapshot.byId).map(([id, row]) => [id, { id, ...row }]));
    return { ...snapshot, ids: snapshot.ids ?? Object.keys(byId), byId };
  };
  list.subscribe ??= () => () => {};
  let membershipChanged;
  pending.find(entry => entry.services.join() === 'sessions,workspaces').apply({
    sessions: { list }, workspaces: { list: { getSnapshot: () => workspaces, subscribe(fn) {
      membershipChanged = fn; return () => {};
    } } },
  });
  await flushSummaries();
  return membershipChanged;
}

function registerClient(api) {
  const registrations = new Map();
  const pendingSettings = [];
  const cleanups = [];
  const ctx = {
    on: (event, listener) => api.listeners.set(event, listener),
    slots: testSlots(registrations),
    effect: effect => { const cleanup = effect(); if (cleanup) cleanups.push(cleanup); return cleanup; },
    inject: (services, apply) => pendingSettings.push({ services, apply: values => apply({ ...ctx, ...values }) }),
    layout: {
      selectPanel: id => { ctx.selected = id; },
      panelInfo: { getSnapshot: () => ({ activePanelId: ctx.selected ?? null }),
        subscribe: () => () => {} },
    },
  };
  ctx.selectedViews = [];
  ctx.slots.register({ name: "conversation.session.header",
    store: { native: true },
    inject: (sessionId, actions) => ({ selectView: view => {
      ctx.selectedViews.push({ sessionId, view });
      actions.setView(view);
    } }),
  }, () => null);
  assert.equal(api.apply(ctx), undefined, "Cordis apply must not return a disposer");
  return { api, registrations, pendingSettings, ctx, cleanups };
}

// A scoped render/commit fixture, not a React or DOM reconciler. In particular,
// attach the overlay anchor before committing its layout effect, as React does.
function hookFixture(api) {
  let cursor = 0, pending = [];
  const slots = [];
  function effect(callback, deps) {
    const index = cursor++;
    const previous = slots[index];
    if (deps && previous?.deps && deps.length === previous.deps.length &&
      deps.every((value, i) => Object.is(value, previous.deps[i]))) return;
    pending.push(() => {
      previous?.dispose?.();
      slots[index] = { deps, dispose: callback() };
    });
  }
  return {
    render(element) {
      cursor = 0; pending = [];
      return api.withHooks({
        useState(initial) {
          const index = cursor++;
          slots[index] ??= { value: typeof initial === "function" ? initial() : initial };
          const slot = slots[index];
          slot.set ??= next => { slot.value = typeof next === "function" ? next(slot.value) : next; };
          return [slot.value, slot.set];
        },
        useRef(initial) { return slots[cursor++] ??= { current: initial }; },
        useEffect: effect, useLayoutEffect: effect,
      }, () => element.type(element.props));
    },
    commit() { for (const run of pending.splice(0)) run(); },
    dispose() { for (const slot of slots) slot?.dispose?.(); },
  };
}

function mountWebWindow(api, registrations, usePanelInfo, className = ".PIRFFq_frame") {
  const overlay = registrations.get("shell.overlay:starry-web-window");
  const component = { type: overlay.renderer, props: { ...overlay.options.inject(), usePanelInfo } };
  const hooks = hookFixture(api);
  const frame = { matches: selector => selector === className };
  const initial = hooks.render(component);
  assert.equal(initial.props.children[1], null, "the portal waits for the host frame");
  initial.props.children[0].props.ref.current = {
    closest: selector => selector === "[data-shell-overlay]" ? { parentElement: frame } : null,
  };
  hooks.commit();
  return {
    seat() {
      const portal = hooks.render(component).props.children[1];
      hooks.commit();
      if (!portal) return null;
      assert.equal(portal.container, frame);
      return portal.child;
    },
    dispose: hooks.dispose,
  };
}

function webPageComponent(api, registrations, id = "starry") {
  const window = mountWebWindow(api, registrations, select => select({ activePanelId: id }));
  return window.seat().props.children;
}

function renderWebPage(api, registrations, id) {
  const page = webPageComponent(api, registrations, id);
  return page.type(page.props);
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
  assert.ok(pendingSettings.some(entry => entry.services.join() === "slots,sessions,uiWorkspace,layout,workspaces"));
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

test("cold role summaries batch at 50 and retry failed reads on authority refresh", async () => {
  const timers = [], reads = [];
  let observer, released = false;
  const api = loadClient(null, new Map(), null, {
    accessBaseline: { owner: true },
    setTimeout: (fn, ms) => ms === 5000 ? setTimeout(fn, ms) : timers.push(fn),
  });
  const { pendingSettings, cleanups } = registerClient(api);
  const ids = Array.from({ length: 51 }, (_, i) => `session-${i}`);
  const snapshot = { ids, byId: Object.fromEntries(ids.map(id => [id, { id }])) };
  api.respond(batch => {
    reads.push(batch);
    if (reads.length === 1) throw new Error('temporarily unavailable');
    return batch.map(sessionId => ({ sessionId, status: 'unbound' }));
  });
  pendingSettings.find(entry => entry.services.join() === 'sessions,workspaces').apply({
    workspaces: { list: { getSnapshot: () => ({ items: [] }), subscribe: () => () => {} } },
    sessions: { list: { getSnapshot: () => snapshot, subscribe: fn => {
      observer = fn; return () => { released = true; };
    } }, using: assert.fail },
  });
  const pump = async () => { timers.shift()(); await new Promise(resolve => setImmediate(resolve)); };
  await pump(); await pump();
  assert.deepEqual(reads, [ids.slice(0, 50), ids.slice(50)]);
  observer(); assert.equal(timers.length, 0);
  api.listeners.get('connection/reset')();
  await pump(); await pump();
  assert.deepEqual(reads.slice(2).flat(), ids);
  observer(); assert.equal(timers.length, 0);
  cleanups.forEach(fn => fn());
  assert.equal(released, true);
  snapshot.ids.push('late'); snapshot.byId.late = { id: 'late' };
  observer(); assert.equal(timers.length, 0);
});

test("changing role version rereads config immediately and discards the prior response", async () => {
  const effects = [], states = [], reads = [], held = [], released = [];
  let stateIndex = 0;
  const h = (type, props, ...children) => ({ type, props: { ...props, children } });
  const api = loadClient(null, new Map(), null, {
    fetch: (_url, options) => new Promise(resolve => reads.push({ options, resolve })),
    react: {
      createElement: h,
      useCallback: callback => callback,
      useState: initial => {
        const index = stateIndex++;
        states[index] = initial;
        return [initial, next => { states[index] = next; }];
      },
      useEffect: effect => effects.push(effect),
    },
  });
  const { registrations, pendingSettings, ctx } = registerClient(api);
  const sessions = {
    list: { getSnapshot: () => ({ byId: { one: { projectionValues: {} } } }) },
    using: async (id, _options, read) => {
      held.push(id);
      try { return await read({ ready: Promise.resolve() }); }
      finally { released.push(id); }
    },
  };
  pendingSettings.find(entry => entry.services.join() === "slots,sessions,uiWorkspace,layout,workspaces").apply({
    ...ctx, sessions, workspaces: { list: {} }, uiWorkspace: { selection: { getSnapshot: () => ({ sessionId: "one" }) } },
  });
  const entry = registrations.get("conversation.view:starry-conversation-config");
  const seat = entry.renderer(entry.options.inject("one"));
  const panel = seat;
  stateIndex = 0;
  panel.type(panel.props);
  const cleanup = effects.at(-1)();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads.length, 1);
  api.listeners.get("starry:role-changed")({ detail: "another" });
  assert.equal(reads.length, 1, "other sessions do not invalidate this config");
  api.listeners.get("starry:role-changed")({ detail: "one" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads.length, 2);
  assert.equal(reads[0].options.signal.aborted, true);
  const response = version => ({ ok: true, json: async () => ({
    scope: "role", selection: version, sessionRevision: 1, applied: {},
  }) });
  reads[1].resolve(response("new"));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(states[0].selection, "new");
  reads[0].resolve(response("old"));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(states[0].selection, "new", "late old config cannot overwrite the selected version");
  assert.deepEqual(held, ["one", "one"]);
  assert.deepEqual(released, ["one", "one"], "all host references are released");
  cleanup();
  assert.equal(reads[1].options.signal.aborted, true);
  assert.equal(api.listeners.has("starry:role-changed"), false);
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

function findElement(node, predicate) {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const child of node) { const found = findElement(child, predicate); if (found) return found; }
    return null;
  }
  return predicate(node) ? node : findElement(node.props?.children, predicate);
}

test("config version navigation stays in place and works before local config loads", async () => {
  const states = [];
  let index = 0;
  const api = loadClient(null, new Map(), null, { react: {
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    useCallback: fn => fn, useEffect: () => {},
    useState: initial => {
      const key = index++;
      if (!(key in states)) states[key] = initial;
      return [states[key], next => { states[key] = typeof next === "function" ? next(states[key]) : next; }];
    },
  } });
  const { registrations, pendingSettings, ctx } = registerClient(api);
  const list = { getSnapshot: () => ({ byId: { one: {} } }) };
  await mountSummaries(api, pendingSettings, list, { one: installed() });
  pendingSettings.find(entry => entry.services.join() === "slots,sessions,uiWorkspace,layout,workspaces").apply({
    ...ctx, sessions: { list }, workspaces: { list: {} }, uiWorkspace: { selection: {} },
  });
  const entry = registrations.get("conversation.view:starry-conversation-config");
  const panel = entry.renderer(entry.options.inject("one"));
  assert.equal(panel.type.name, "StarryConfigPanel", "there is no separate version toolbar");
  const render = () => { index = 0; return panel.type(panel.props); };
  const initial = render();
  const button = findElement(initial, node => node.type === "button" && node.props.children.includes("角色版本"));
  assert.ok(button, "version management is reachable even before config reads succeed");
  states[1] = { preset: { name: "unsaved", blocks: [] } };
  button.props.onClick();
  const current = render();
  const versions = findElement(current, node => node.type?.name === "StarryRoleManagement");
  assert.equal(versions.props.newOnly, undefined);
  assert.equal(versions.props.sessionId, "one");
  assert.equal(ctx.selected, undefined, "navigation does not select another host panel");
  assert.equal(states[1].preset.name, "unsaved", "local navigation preserves the draft");
  findElement(current, node => node.type === "button" && node.props.children.includes("提示词预设")).props.onClick();
  assert.equal(findElement(render(), node => node.type?.name === "StarryRoleManagement"), null);
  assert.equal(states[1].preset.name, "unsaved");
});

test("role version entries select recovery once without mounting the legacy editor", async () => {
  const states = [], effects = [], opened = [];
  let index = 0;
  const api = loadClient(null, new Map(), null, { react: {
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    useCallback: fn => fn,
    useLayoutEffect: effect => effect(),
    useEffect: effect => effects.push(effect),
    useState: initial => {
      const key = index++;
      if (!(key in states)) states[key] = typeof initial === "function" ? initial() : initial;
      return [states[key], next => { states[key] = typeof next === "function" ? next(states[key]) : next; }];
    },
  } });
  const { registrations, pendingSettings, ctx } = registerClient(api);
  const identity = { backendId: "https://api.starry.example", accountId: "1001", id: "ada",
    library: "account:0123456789abcdef0123456789abcdef" };
  const snapshot = { ids: ["one", "blank"], byId: Object.fromEntries(["one", "blank"].map(id => [id, {
    id, blank: id === "blank", workspaceId: "workspace",
    projectionValues: { "starry.role": "Ada", "starry.role-appearance": identity },
  }])) };
  const source = value => ({ getSnapshot: () => value, subscribe: () => () => {} });
  const sessions = { list: source(snapshot) };
  await mountSummaries(api, pendingSettings, sessions.list, { one: recovery, blank: recovery });
  const workspaces = { list: source({ items: [{ id: "workspace", sessionIds: snapshot.ids }],
    archivedSessionIds: [] }) };
  const uiWorkspace = { selection: source({ sessionId: "one" }), openSession: id => opened.push(id) };
  const menus = new Map();
  pendingSettings.find(entry => entry.services.join() === "slots,sessions,uiWorkspace,layout,workspaces").apply({
    ...ctx, sessions, workspaces, uiWorkspace,
  });
  pendingSettings.find(entry => entry.services.join() === "sessions,workspaces,uiWorkspace").apply({
    sessions, workspaces, uiWorkspace,
  });
  pendingSettings.find(entry => entry.services.join() === "contextMenus").apply({
    contextMenus: { register: entry => { menus.set(entry.id, entry); return () => menus.delete(entry.id); } },
  });
  const config = registrations.get("conversation.view:starry-conversation-config");
  const panel = config.renderer(config.options.inject("one"));
  assert.equal(panel.type, "section", "cloud history does not mount writable account settings");
  const target = { key: JSON.stringify(['recovery', 'one']), sessionId: "one" };
  menus.get("starry.role.actions").resolve(target)[1].run();
  assert.equal(ctx.selected, null);
  const navigation = registrations.get("conversation.session.header.utilities:starry-config-navigation");
  const header = ctx.slots.entriesOfSlot("conversation.session.header")[0];
  assert.equal(navigation.options.store, header.store, "navigation shares the native per-session store");
  const navProps = id => navigation.options.inject(id, { setView: () => {} });
  navigation.renderer(navProps("blank"));
  assert.equal(ctx.selectedViews.length, 0, "another session cannot consume the request");
  navigation.renderer(navProps("one"));
  assert.deepEqual(ctx.selectedViews, [{ sessionId: "one", view: "starry-conversation-config" }]);
  navigation.renderer(navProps("one"));
  assert.equal(ctx.selectedViews.length, 1, "returning to chat does not reopen the config tab");
  assert.ok(findElement(panel, node => node.type?.name === "StarryRoleManagement"));
  assert.equal(menus.get("starry.role.actions").resolve({ ...target, sessionId: "blank" }).length, 0);
  menus.get("starry.role.actions").resolve({ key: JSON.stringify(['recovery', 'blank']), sessionId: "blank" })[1].run();
  assert.equal(ctx.selected, "starry-conversation-config", "blank sessions reuse the same configuration component");
  const blankPanel = config.renderer(config.options.inject("blank"));
  states.length = 0; index = 0;
  assert.ok(findElement(blankPanel, node => node.type?.name === "StarryRoleManagement"));
  navigation.renderer(navProps("blank"));
  assert.equal(ctx.selectedViews.length, 1, "blank sessions do not leave a deferred navigation request");
  assert.deepEqual(opened, ["one", "blank"]);
});

test("config row icons reorder and delete drafts without applying changes", () => {
  const states = [];
  let index = 0;
  const api = loadClient(null, new Map(), null, { fetch: () => {
    assert.fail("row actions must not write to the host");
  }, react: {
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    useCallback: fn => fn, useEffect: () => {},
    useState: initial => {
      const key = index++;
      if (!(key in states)) states[key] = initial;
      return [states[key], next => { states[key] = typeof next === "function" ? next(states[key]) : next; }];
    },
  } });
  const { registrations, pendingSettings, ctx } = registerClient(api);
  pendingSettings.find(entry => entry.services.join() === "slots,sessions,uiWorkspace,layout,workspaces").apply({
    ...ctx, sessions: { list: { getSnapshot: () => ({ byId: { one: { projectionValues: {} } } }) } },
    workspaces: { list: {} }, uiWorkspace: { selection: {} },
  });
  const entry = registrations.get("conversation.view:starry-conversation-config");
  const panel = entry.renderer(entry.options.inject("one"));
  const render = () => { index = 0; return panel.type(panel.props); };
  render();
  const rows = ["A", "B", "C"].map(name => ({ name, enabled: true, text: name,
    group: "", pattern: name, flags: "", replacement: name, value: name }));
  const applied = { preset: { name: "preset", blocks: rows }, rules: rows, replies: rows, variables: rows };
  states[0] = { applied, scope: "role", selection: "one", sessionRevision: 1,
    defaultPreset: defaultRolePreset(), builtInPresets: builtInRolePresets(), library: { presets: [], personas: [], defaults: [] } };
  const listRows = tree => findElement(tree, node => node.props?.className === "starry-config-list")
    .props.children[0].filter(node => node.props.className === "starry-config-row");
  const action = (row, label) => findElement(row, node => node.type === "button" && node.props["aria-label"] === label);
  for (const pane of ["preset", "rules"]) {
    states[1] = null; states[2] = pane; states[3] = 0;
    let rendered = listRows(render());
    assert.equal(findElement(rendered, node => node.type === "details"), null);
    assert.equal(action(rendered[0], "上移").props.disabled, true);
    assert.equal(action(rendered[2], "下移").props.disabled, true);
    action(rendered[0], "上移").props.onClick();
    assert.equal(states[1], null, "an out-of-bounds move leaves the draft untouched");
    action(rendered[0], "下移").props.onClick();
    const currentRows = () => pane === "preset" ? states[1].preset.blocks : states[1].rules;
    assert.equal(currentRows().map(row => row.name).join(), "B,A,C");
    assert.equal(states[3], 1, "the editor follows the moved row");
    rendered = listRows(render());
    action(rendered[1], "上移").props.onClick();
    assert.equal(currentRows().map(row => row.name).join(), "A,B,C");
    action(listRows(render())[1], "删除").props.onClick();
    assert.equal(currentRows().map(row => row.name).join(), "A,C");
    assert.equal(states[3], 0);
  }
  for (const pane of ["replies", "variables"]) {
    states[1] = null; states[2] = pane;
    const rendered = listRows(render());
    assert.equal(action(rendered[0], "上移"), null);
    assert.equal(action(rendered[0], "下移"), null);
    action(rendered[0], pane === "variables" ? "移除覆盖" : "删除").props.onClick();
    assert.equal(states[1][pane].map(row => row.name).join(), "B,C");
  }
  assert.equal(applied.preset.blocks.map(row => row.name).join(), "A,B,C");
  assert.equal(applied.rules.length, 3);
  assert.equal(applied.replies.length, 3);
  assert.equal(applied.variables.length, 3);
});

function configHarness(runtime = {}) {
  const states = [], effects = [], requests = [], refs = [];
  let index = 0, refIndex = 0, panelStateCount = 0;
  const api = loadClient(null, new Map(), null, { ...runtime,
    fetch: async (url, options) => {
      requests.push(options);
      if (runtime.fetch) return runtime.fetch(url, options);
      return { ok: true, json: async () => states[0] };
    },
    react: {
      createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
      useCallback: fn => fn, useEffect: effect => effects.push(effect),
      useRef: initial => {
        const key = refIndex++;
        return refs[key] ||= { current: initial };
      },
      useState: initial => {
        const key = index++;
        if (!(key in states)) states[key] = initial;
        return [states[key], next => { states[key] = typeof next === "function" ? next(states[key]) : next; }];
      },
    },
  });
  const { registrations, pendingSettings, ctx } = registerClient(api);
  pendingSettings.find(entry => entry.services.join() === "slots,sessions,uiWorkspace,layout,workspaces").apply({
    ...ctx, sessions: { list: { getSnapshot: () => ({ byId: { one: { projectionValues: {} } } }) },
      using: async (_id, _options, callback) => callback({ ready: Promise.resolve() }) },
    workspaces: { list: {} }, uiWorkspace: { selection: {} },
  });
  const entry = registrations.get("conversation.view:starry-conversation-config");
  const panel = entry.renderer(entry.options.inject("one"));
  const render = () => {
    index = 0; refIndex = 0;
    const tree = panel.type(panel.props);
    panelStateCount = index;
    return tree;
  };
  render();
  const preset = { name: "saved preset", blocks: [{ name: "block", text: "ABCD", enabled: true }] };
  const persona = { name: "saved persona", description: "ABCD" };
  states[0] = { applied: { preset, persona, rules: [], replies: [], variables: [{ name: "city", value: "local" }] },
    defaultPreset: defaultRolePreset(), builtInPresets: builtInRolePresets(),
    scope: "role", selection: "one", sessionRevision: 1, libraryRevision: 1,
    library: { presets: [{ id: "p1", value: preset }, { id: "p2", value: { name: "other", blocks: [] } }],
      personas: [{ id: "u1", value: persona }], defaults: [{ name: "city", value: "shared" }] } };
  return { api, states, effects, requests, refs, render, panel,
    renderChild: (node, stateBase = panelStateCount, refBase = 3) => {
      index = stateBase; refIndex = refBase;
      return node.type(node.props);
    } };
}

test("a cutover cancels a pending config action and re-enables the mounted panel", async () => {
  const pending = [];
  const { api, states, effects, render } = configHarness({
    fetch: (_url, options) => new Promise(resolve => pending.push({ options, resolve })),
  });
  const original = states[0];
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const answer = (index, data) => pending[index].resolve({ ok: true, json: async () => data });
  const preview = () => findElement(render(), item => item.type === "button" && item.props.children.includes("当前配置预览"));
  const cleanup = effects.at(-1)();
  await flush();
  answer(0, original);
  await flush();
  preview().props.onClick();
  await flush();
  assert.equal(preview().props.disabled, true);
  api.listeners.get("starry:role-changed")({ detail: "one" });
  await flush();
  assert.equal(pending[1].options.signal.aborted, true);
  assert.equal(preview(), null, "no actions can use the old selection during reload");
  answer(2, { ...original, selection: "updated" });
  await flush();
  assert.equal(preview().props.disabled, false);
  preview().props.onClick();
  await flush();
  assert.equal(JSON.parse(pending[3].options.body).selection, "updated");
  answer(1, { preset: "stale", blocks: [], warnings: [] });
  await flush();
  assert.equal(preview().props.disabled, true, "the cancelled action cannot unlock the newer action");
  answer(3, { preset: "updated", blocks: [], warnings: [] });
  await flush();
  assert.equal(preview().props.disabled, false);
  assert.equal(states[6].preset, "updated");
  cleanup();
});

test("an incomplete current preview keeps the editor visible and can be retried", async () => {
  let attempt = 0;
  const { states, effects, render } = configHarness({
    fetch: async (_url, options) => ({ ok: true, json: async () => {
      if (!options.body) return view;
      const block = { name: "角色核心", text: "预览正文" };
      if (++attempt === 2) block.messages = [{ role: "system", position: "beforeHistory", text: block.text }];
      return { preset: "已应用预设", warnings: [], blocks: [block] };
    } }),
  });
  const view = states[0];
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const preview = tree => findElement(tree, node => node.type === "button" && node.props.children.includes("当前配置预览"));
  const cleanup = effects.at(-1)();
  await flush();
  preview(render()).props.onClick();
  await flush();
  const failed = render();
  assert.ok(findElement(failed, node => node.type === "nav" && node.props["aria-label"] === "配置分类"));
  assert.ok(findElement(failed, node => node.props?.role === "status" && node.props.children.some(text => /预览结果格式不正确/.test(text))));
  assert.equal(preview(failed).props.disabled, false);
  preview(failed).props.onClick();
  await flush();
  const success = render();
  assert.ok(findElement(success, node => node.type === "pre" && node.props.children.includes("预览正文")));
  findElement(success, node => node.type === "button" && node.props.children.includes("关闭预览")).props.onClick();
  assert.equal(findElement(render(), node => node.props?.className === "starry-config-preview"), null);
  cleanup();
});

test("a failed Rust preview clears stale output without closing the editor", async () => {
  let previewCount = 0;
  const { states, effects, render } = configHarness({
    fetch: async (_url, options) => {
      if (!options.body) return { ok: true, json: async () => view };
      if (++previewCount === 1) return { ok: true, json: async () => ({ preset: "old", warnings: [], blocks: [] }) };
      return { ok: false, json: async () => ({ message: "本机 Rust 编译组件不可用" }) };
    },
  });
  const view = states[0];
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const preview = () => findElement(render(), item => item.type === "button" && item.props.children.includes("当前配置预览"));
  const cleanup = effects.at(-1)();
  await flush();
  preview().props.onClick();
  await flush();
  assert.equal(states[6].preset, "old");
  preview().props.onClick();
  await flush();
  assert.equal(states[6], null);
  assert.equal(preview().props.disabled, false);
  assert.ok(findElement(render(), item => item.props?.role === "status" && item.props.children.includes("本机 Rust 编译组件不可用")));
  cleanup();
});

test("fixed edition labels local JavaScript rule samples and results separately from Rust preview", async () => {
  const { states, effects, render, requests } = configHarness({
    fetch: async (_url, options) => ({ ok: true, json: async () => options.body ? { text: "离线替换" } : view }),
  });
  const view = states[0];
  view.applied.rules = [{ name: "示例", pattern: "a", flags: "g", replacement: "b", enabled: true }];
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const cleanup = effects.at(-1)();
  await flush();
  states[2] = "rules";
  const button = label => findElement(render(), item => item.type === "button" && item.props.children.includes(label));
  assert.ok(button("试跑规则"));
  assert.equal(button("离线试跑（JavaScript）"), null);
  view.fixedEdition = true;
  assert.equal(button("试跑规则"), null);
  assert.ok(findElement(render(), item => item.type === "label" && item.props.children.includes("离线 JavaScript 样例")));
  assert.ok(findElement(render(), item => item.type === "small" && item.props.children.some(child => /不能验证固定版 Rust/.test(child))));
  button("离线试跑（JavaScript）").props.onClick();
  await flush();
  assert.equal(JSON.parse(requests.at(-1).body).action, "test");
  const status = findElement(render(), item => item.props.role === "status" &&
    findElement(item, inner => inner.type === "strong" && inner.props.children.includes("JavaScript 离线结果（非 Rust）")));
  assert.ok(status);
  assert.ok(findElement(status, item => item.type === "pre" && item.props.children.includes("离线替换")));
  cleanup();
});

test("config pickers show selection and keep library deletion separate from drafts", () => {
  const { states, render, requests } = configHarness();
  for (const [pane, label] of [["preset", "选择提示词预设"], ["persona", "选择用户人设"]]) {
    states[1] = null; states[2] = pane;
    const node = render();
    const picker = findElement(node, child => child.type?.name === "StarryMenu" && child.props.label === label);
    assert.ok(picker);
    assert.equal(picker.props.wide, true);
    const localIndex = pane === "preset" ? 5 : 1;
    if (pane === "preset") {
      assert.deepEqual(Array.from(picker.props.items.slice(0, 5), item => item.label),
        ["自然聊天", "场景演绎", "长篇叙事互动", "小说协作", "影视剧本创作"]);
      assert.ok(picker.props.items.slice(0, 5).every(item => !item.remove));
    }
    assert.equal(picker.props.items[localIndex].checked, true);
    assert.equal(typeof picker.props.items[localIndex].remove, "function");
    assert.equal(findElement(picker, child => child.type === "details"), null, "the picker is not a disclosure");
    picker.props.items[0].run();
    assert.equal(states[1][pane]?.name ?? null, pane === "preset" ? "自然聊天" : null);
    picker.props.items[localIndex].run();
    assert.equal(states[1][pane].name, states[0].applied[pane].name);
    assert.notEqual(states[1], states[0].applied, "selection changes a draft only");
  }
  states[2] = "preset";
  const more = findElement(render(), child => child.type?.name === "StarryMenu" && child.props.label === "更多预设操作");
  assert.equal(Array.from(more.props.items, item => item?.label).filter(Boolean).join(),
    "导入,导出,另存为本地预设,将已应用预设设为新会话默认");
  assert.equal(requests.length, 0);
});

test("system prompt list keeps host sections in order and separate from preset edits", () => {
  const { states, render } = configHarness();
  const preset = states[0].builtInPresets[1].value;
  states[0].applied.preset = preset;
  states[15] = preset.blocks.map(block => ({ ...block, status: block.kind === "persona" ? "empty" : "enabled" }));
  states[0].native = { sections: [{ name: "host:base", text: "BASE_TEXT" }, { name: "host:policy", text: "POLICY_TEXT" }] };
  const listRows = () => findElement(render(), node => node.props?.["aria-label"] === "系统提示组装顺序").props.children[0]
    .filter(node => node.props.className === "starry-config-row");
  const toggle = label => findElement(render(), node => node.props?.["aria-label"] === label);
  assert.equal(toggle("展开DSH 原生系统提示").props["aria-expanded"], false);
  assert.equal(toggle("收起Starry 预设").props["aria-expanded"], true);
  assert.equal(listRows().length, preset.blocks.length);
  toggle("展开DSH 原生系统提示").props.onClick();
  const rows = listRows();
  const rowButton = row => row.props.children[0];
  assert.equal(Array.from(rows.slice(0, 3), row => rowButton(row).props.children[0]).join(), "host:base,host:policy,角色卡系统提示");
  for (const row of rows.slice(0, 2)) {
    assert.equal(row.props.children[1].props.children[0], "DSH · 只读");
    assert.equal(row.props.children.length, 2, "native rows have no edit or ordering controls");
  }
  rowButton(rows[1]).props.onClick();
  const native = findElement(render(), node => node.props?.["aria-label"] === "DSH 原生段正文");
  assert.equal(findElement(native, node => node.type === "pre").props.children[0], "POLICY_TEXT");
  assert.ok(findElement(native, node => node.type === "button" && node.props.children.includes("复制正文")));
  assert.equal(findElement(native, node => ["textarea", "input"].includes(node.type)), null);
  assert.equal(states[1], null, "selecting a native segment never changes the draft");
  const core = rows[3], persona = rows[4];
  assert.equal(findElement(rows[2], node => node.props?.["aria-label"] === "上移").props.disabled, true,
    "the first preset row cannot be moved into the native group");
  assert.equal(findElement(core, node => node.type === "input").props.disabled, true);
  assert.equal(findElement(core, node => node.props?.["aria-label"] === "删除").props.disabled, true);
  assert.equal(persona.props.style.opacity, 0.55);
  toggle("收起Starry 预设").props.onClick();
  assert.deepEqual(Array.from(listRows(), row => rowButton(row).props.children[0]), ["host:base", "host:policy"]);
  assert.equal(findElement(render(), node => node.type === "button" && node.props.children.includes("添加分段")), null);
  toggle("收起DSH 原生系统提示").props.onClick();
  assert.equal(listRows().length, 0);
  assert.equal(findElement(render(), node => node.props?.["aria-label"] === "DSH 原生段正文"), null);
  toggle("展开Starry 预设").props.onClick();
  assert.equal(listRows().length, preset.blocks.length);
  assert.equal(states[1], null, "disclosure does not change the draft");
  const picker = findElement(render(), node => node.type?.name === "StarryMenu" && node.props.label === "选择提示词预设");
  assert.equal(picker.props.items[1].checked, true);
  assert.equal(picker.props.items.some(item => item.label === "本会话不使用"), false);
});

test("preset shows four independent read-only request sections with one shared replay", async () => {
  const actual = { system: "MERGED_HISTORY", model: "model", messageCount: 3,
    runtime: ["RUNTIME_HISTORY"], injections: ["INJECTION_HISTORY"], tools: [{ name: "tool_history" }] };
  let finishReplay;
  const { states, refs, render, requests } = configHarness({ fetch: async () => new Promise(resolve => {
    finishReplay = () => resolve({ ok: true, json: async () => ({ actual }) });
  }) });
  refs[0].current = new AbortController();
  const history = () => findElement(render(), node => node.props?.["aria-label"] === "上次发送");
  const section = label => findElement(history(), node => node.type === "details" && node.props.children[0].props.children[0].startsWith(label));
  const toggle = (label, open) => section(label).props.onToggle({ currentTarget: { open } });
  const labels = ["合并后的系统提示", "运行上下文", "世界书与 Skill", "工具定义"];
  for (const label of labels) assert.equal(section(label).props.open, false);
  assert.equal(requests.length, 0);

  toggle("运行上下文", true);
  toggle("工具定义", true);
  assert.ok(findElement(section("运行上下文"), node => node.props?.role === "status"));
  await new Promise(resolve => setImmediate(resolve));
  finishReplay();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(requests.map(request => JSON.parse(request.body).action), ["inspect-request"]);
  assert.equal(section("合并后的系统提示").props.open, false);
  toggle("运行上下文", false);
  assert.equal(section("工具定义").props.open, true, "closing one section keeps another open");
  toggle("合并后的系统提示", true);
  toggle("运行上下文", true);
  toggle("世界书与 Skill", true);
  for (const [label, text] of labels.map((label, index) => [label,
    ["MERGED_HISTORY", "RUNTIME_HISTORY", "INJECTION_HISTORY", "tool_history"][index]])) {
    assert.match(findElement(section(label), node => node.type === "pre").props.children[0], new RegExp(text));
    assert.equal(findElement(section(label), node => ["button", "textarea", "input"].includes(node.type)), null);
  }
  assert.equal(requests.length, 1, "opening the remaining sections reuses the same replay");
  assert.equal(states[1], null);
  assert.equal(states[0].native, undefined, "merged historical text does not masquerade as current host sections");
});

test("request disclosures distinguish a failed replay from an empty history and can retry", async () => {
  let result = { actual: null, actualError: "回放失败" };
  const { refs, render } = configHarness({ fetch: async () => ({ ok: true, json: async () => result }) });
  refs[0].current = new AbortController();
  const locate = text => findElement(render(), node => node.props?.children?.includes(text));
  findElement(render(), node => node.type === "details").props.onToggle({ currentTarget: { open: true } });
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(locate("回放失败"));
  assert.equal(locate("尚无可回放的模型请求记录。"), null);
  result = { actual: null, actualError: null };
  locate("重试读取").props.onClick();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(locate("尚无可回放的模型请求记录。"));
  assert.equal(locate("回放失败"), null);
});

test("local defaults stay visible and save independently of session overrides", async () => {
  const { refs, states, render, requests } = configHarness();
  states[2] = "variables";
  let node = render();
  const defaults = findElement(node, child => child.props?.["aria-label"] === "本地默认值");
  assert.equal(defaults.type, "section");
  assert.ok(findElement(node, child => child.type === "h3" && child.props.children.includes("本会话覆盖")));
  const fields = defaults.props.children[2][0].props.children;
  fields[1].props.children[1].props.onChange({ target: { value: "changed shared" } });
  assert.equal(states[12][0].value, "changed shared");
  assert.equal(states[1], null, "default editing does not create a session draft");
  assert.equal(states[0].applied.variables[0].value, "local");
  node = render();
  findElement(node, child => child.type === "button" && child.props.children.includes("放弃默认值修改")).props.onClick();
  assert.equal(states[12], null);
  refs[0].current = new AbortController();
  states[1] = { ...states[0].applied, variables: [{ name: "city", value: "changed local" }] };
  states[12] = [{ name: "city", value: "changed shared" }];
  findElement(render(), child => child.type === "button" && child.props.children.includes("保存本地默认值")).props.onClick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(JSON.parse(requests[0].body).action, "defaults");
  assert.equal(states[12], null);
  assert.equal(states[1].variables[0].value, "changed local", "saving defaults preserves the session draft");
});

test("variable catalogue shows field explanations values states and aliases without editing builtins", () => {
  const { states, render, renderChild } = configHarness();
  states[2] = "variables";
  states[13] = [
    { name: "char.personality", macro: "{{char.personality}}", label: "角色性格", group: "角色字段",
      description: "角色性格与行为习惯。", value: "冷静", status: "available", aliases: ["{{personality}}"] },
    { name: "input", macro: "{{input}}", label: "本轮输入", group: "会话",
      description: "当前上下文未提供", value: "", status: "unavailable", aliases: [] },
  ];
  const component = findElement(render(), node => node.type?.name === "StarryVariableCatalogue");
  const tree = renderChild(component);
  assert.ok(findElement(tree, node => node.type === "code" && node.props.children.includes("{{char.personality}}")));
  assert.ok(findElement(tree, node => node.props?.["data-status"] === "available"));
  assert.ok(findElement(tree, node => node.props?.["data-status"] === "unavailable"));
  assert.ok(findElement(tree, node => node.type === "pre" && node.props.children.includes("冷静")));
  assert.equal(findElement(tree, node => node.type === "textarea"), null);
  assert.equal(states[1], null, "reading builtin values leaves the session draft untouched");
});

test("macro insertion replaces the textarea selection and restores the caret", () => {
  const timers = [], { render } = configHarness({ setTimeout: callback => timers.push(callback) });
  const node = findElement(render(), child => child.type?.name === "StarryMacroField");
  let changed, focused = 0, range;
  const field = node.type({ ...node.props, value: "前AB后", change: value => { changed = value; },
    variables: [
      { label: "角色名称", macro: "{{char.name}}", status: "available", aliases: ["{{char}}"] },
      { label: "用户名称", macro: "{{user}}", status: "available", aliases: [] },
    ] });
  const textarea = findElement(field, child => child.type === "textarea");
  textarea.props.ref.current = { selectionStart: 1, selectionEnd: 3, isConnected: true,
    focus: () => focused++, setSelectionRange: (start, end) => { range = [start, end]; } };
  const menu = findElement(field, child => child.type?.name === "StarryMenu");
  menu.props.items[0].run();
  assert.equal(changed, "前{{char.name}}后");
  timers.pop()();
  assert.equal(focused, 1);
  assert.deepEqual(range, [14, 14]);
  textarea.props.ref.current.selectionStart = textarea.props.ref.current.selectionEnd = 0;
  menu.props.items[1].run();
  assert.equal(changed, "{{user}}前AB后", "insertion uses the cursor rather than appending");
});

test("config menus delegate popup, keyboard and focus behavior to native DSH primitives", () => {
  const { render } = configHarness();
  const menuNode = findElement(render(), child => child.type?.name === "StarryMenu");
  const node = menuNode.type(menuNode.props);
  assert.equal(node.type, "native-menu");
  assert.equal(node.props.portal, true);
  assert.equal(node.props.autoFocus, true);
  assert.equal(node.props.contextual, true);
  assert.equal(node.props.minWidthFromAnchor, true);
  node.props.anchor.props.ref.current = { name: "original trigger" };
  assert.equal(node.props.returnFocus(), node.props.anchor.props.ref.current);
  assert.equal(findElement(node, child => child.props?.popover), null);
  let selected = 0, removed = 0;
  const localIndex = menuNode.props.items.findIndex(item => item.remove);
  menuNode.props.items[localIndex].run = () => selected++;
  menuNode.props.items[localIndex].remove = () => removed++;
  const choice = node.props.children[1][localIndex];
  assert.equal(choice.props.children[0].type, "native-menu-item");
  assert.equal(choice.props.children[0].props.selected, true);
  choice.props.children[0].props.onSelect();
  assert.equal(selected, 1);
  choice.props.children[1].props.onClick();
  assert.equal(removed, 1, "inline deletion does not activate the selection");
  assert.equal(selected, 1);
});

test("legacy version management offers only explicit installed selection and never cloud snapshots", async () => {
  let selection;
  const api = loadClient(null, new Map(), null, {
    accessBaseline: { owner: true }, react: {
      createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
      useCallback: fn => fn,
      useEffect: () => {},
      useState: initial => [selection ?? initial, () => {}],
    },
  });
  const { registrations, pendingSettings, ctx } = registerClient(api);
  const list = { getSnapshot: () => ({ byId: { one: { projectionValues: { 'starry.role': 'Ada' } } } }) };
  await mountSummaries(api, pendingSettings, list, { one: recovery });
  pendingSettings.find(entry => entry.services.join() === "slots,sessions,uiWorkspace,layout,workspaces").apply({
    ...ctx,
    sessions: { list },
    workspaces: { list: { getSnapshot: () => ({ items: [], archivedSessionIds: [] }) } },
    uiWorkspace: { selection: { getSnapshot: () => ({ sessionId: "one" }) } },
  });
  const entry = registrations.get("conversation.view:starry-conversation-config");
  const seat = entry.renderer(entry.options.inject("one"));
  assert.equal(seat.type, "section");
  const management = findElement(seat, node => node.type?.name === "StarryRoleManagement");
  const managed = management.type({ ...management.props, target: { ...management.props.target, accountId: "1001" } });
  const migration = findElement(managed, node => node.type?.name === "InstalledRolePicker");
  assert.equal(migration.props.sourceId, "one", "owner can select an installed edition from the active cloud session's version panel");
  assert.equal(findElement(managed, node => node.type?.name === "StarryRoleVersions"), null);
  assert.match(JSON.stringify(managed), /历史角色/);
  const installed = management.type({ ...management.props, target: { kind: "installed_role", id: "fixed" } });
  assert.match(JSON.stringify(installed), /fixed/);
  const installedUpdate = findElement(installed, node => node.type?.name === "InstalledRolePicker");
  assert.equal(installedUpdate.props.sourceId, "one");
  assert.equal(installedUpdate.props.currentEdition, "fixed");
});

test("confirmed library changes appear without a focus transition and offline checks preserve the list", async () => {
  let cursor = 0, available = true, renderingPicker = false;
  const hooks = [];
  const docEvents = new Map(), requests = [];
  const alpha = { id: "a".repeat(64), title: "Original" };
  const beta = { id: "b".repeat(64), title: "Installed later" };
  let roles = [alpha];
  const api = loadClient(null, new Map(), null, {
    accessBaseline: { owner: true },
    fetch: async (_url, { body }) => {
      requests.push(JSON.parse(body));
      if (!available) throw new Error("offline");
      return Response.json({ pairingId: "device", roles, next: "" });
    },
    document: {
      hidden: false,
      querySelector: () => ({}),
      addEventListener: (name, handler) => docEvents.set(name, handler),
      removeEventListener: name => docEvents.delete(name),
    },
    react: {
      createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
      useState(initial) {
        if (!renderingPicker) return [typeof initial === "function" ? initial() : initial, () => {}];
        const index = cursor++;
        if (!(index in hooks)) hooks[index] = initial;
        return [hooks[index], value => { hooks[index] = typeof value === "function" ? value(hooks[index]) : value; }];
      },
      useRef(initial) {
        if (!renderingPicker) return { current: initial };
        const index = cursor++;
        return hooks[index] ??= { current: initial };
      },
      useEffect(apply, deps) {
        if (!renderingPicker) { apply(); return; }
        const index = cursor++;
        const previous = hooks[index];
        if (previous && deps.every((value, position) => value === previous.deps[position])) return;
        previous?.dispose?.();
        hooks[index] = { deps, dispose: apply() };
      },
    },
  });
  const { registrations, pendingSettings, ctx } = registerClient(api);
  const list = { getSnapshot: () => ({ byId: { one: { projectionValues: { 'starry.role': 'Original' } } } }) };
  await mountSummaries(api, pendingSettings, list, { one: recovery });
  pendingSettings.find(entry => entry.services.join() === "slots,sessions,uiWorkspace,layout,workspaces").apply({
    ...ctx,
    sessions: { list },
    workspaces: { list: { getSnapshot: () => ({ items: [], archivedSessionIds: [] }) } },
    uiWorkspace: { selection: { getSnapshot: () => ({ sessionId: "one" }) } },
  });
  const view = registrations.get("conversation.view:starry-conversation-config");
  const manager = findElement(view.renderer(view.options.inject("one")), node => node.type?.name === "StarryRoleManagement");
  const picker = findElement(manager.type(manager.props), node => node.type?.name === "InstalledRolePicker");
  const render = () => {
    cursor = 0; renderingPicker = true;
    try { return picker.type(picker.props); }
    finally { renderingPicker = false; }
  };
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const open = () => findElement(render(), node => node.props.children?.includes("改用本机已安装版本")).props.onClick();
  const close = () => findElement(render(), node => node.type === "native-modal").props.onClose();
  const select = () => findElement(render(), node => node.type === "select");
  const text = () => JSON.stringify(render());
  // Render the real iframe alongside the owner picker. Its guest can request
  // a refresh, but the offered rows must still come from the Host read.
  const frame = renderWebPage(api, registrations).props.children.find(node => node?.type === "iframe");
  const child = { postMessage() {} };
  frame.props.ref.current = { contentWindow: child };
  const fromWeb = (origin, source, extra) => api.listeners.get("message")({
    origin, source, data: { type: "starry.device.editions-changed", version: 1, ...extra },
  });

  open(); await settle();
  assert.match(text(), /Original/);
  select().props.onChange({ target: { value: alpha.id } });
  api.listeners.get("focus")();
  await settle();
  assert.doesNotMatch(text(), /已同步/);

  roles = [alpha, beta];
  const count = requests.length;
  fromWeb("https://untrusted.example", child);
  fromWeb("https://dustarry.com", {});
  fromWeb("https://dustarry.com", child, { sessionId: "one", editionId: beta.id });
  assert.equal(requests.length, count);
  fromWeb("https://dustarry.com", child);
  fromWeb("https://dustarry.com", child);
  await settle();
  assert.equal(requests.length, count + 1);
  assert.match(text(), /Installed later/);
  assert.match(text(), /已同步/);
  assert.equal(select().props.value, alpha.id);

  available = false;
  close();
  assert.equal(findElement(render(), node => node.type === "native-modal"), null);
  await settle();
  open(); await settle();
  assert.match(text(), /Installed later/);
  assert.doesNotMatch(text(), /offline|已同步/);
  available = true;
  roles = [beta];
  close(); await settle();
  open(); await settle();
  assert.match(text(), /Installed later/);
  assert.match(text(), /已同步/);
  assert.doesNotMatch(text(), /Original/);
  assert.ok(requests.length >= 6);
  assert.ok(requests.every(request => request.action === "installed-list"));
});

test("read-only role tab isolates historical metadata across tabs and follows the native content bounds", async () => {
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
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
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
  const sessions = { getSnapshot: () => list };
  await mountSummaries(api, pendingSettings, sessions, { role: recovery, another: recovery });
  pendingSettings.find(entry => entry.services.join() === "slots,sessions,uiWorkspace,layout,workspaces").apply({
    ...ctx,
    sessions: { list: sessions },
    workspaces: { list: { getSnapshot: () => ({ items: [], archivedSessionIds: [] }) } },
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
  assert.equal(panel.type, "section"); assert.match(JSON.stringify(panel), /历史角色会话/);
  assert.equal(findElement(panel, n => ["iframe", "webview", "img"].includes(n.type)), null);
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
  selected = "another";
  // A stale mount must never expose the previous role in another session.
  assert.equal(renderLayer().child.props.hidden, true);
  entry.renderer(entry.options.inject("another"));
  const replacement = renderLayer();
  assert.notEqual(replacement.child.props.children.props.key, opened.child.props.children.props.key);
  // Disposing an old occurrence must not clear a newer native mount.
  viewCleanups.shift()();
  assert.equal(renderLayer().child.props.hidden, false);
  selected = "ordinary";
  entry.renderer(entry.options.inject("ordinary"));
  const ordinary = render(renderLayer());
  assert.match(String(ordinary.props.children.at(-1).props.children), /当前会话未关联角色/);
  ctx.selected = "starry-me";
  assert.equal(renderLayer().child.props.hidden, true);
  const composer = registrations.get("conversation.composer:undefined");
  assert.equal(composer.options.select({ sessionId: "ordinary" }), null);
  selected = "role";
  role.projectionValues["starry.role-appearance"] = { ...target, pendingRecovery: true };
  assert.equal(composer.options.select({ sessionId: "role" }).sessionId, "role");
  assert.equal(composer.options.select({ sessionId: "role", pendingInteraction: {} }), null);
  composer.options.inject("role").onRestore();
  assert.equal(ctx.selected, null, "recovery returns to the native conversation shell");
  assert.notEqual(render(renderLayer()).type.name, "StarryRoleManagement", "the role page has no standalone version branch");
  const navigation = registrations.get("conversation.session.header.utilities:starry-config-navigation");
  navigation.renderer(navigation.options.inject("role", { setView: view => assert.equal(view, "starry-conversation-config") }));
  assert.deepEqual(ctx.selectedViews, [{ sessionId: "role", view: "starry-conversation-config" }]);
  const configPanel = config.renderer(config.options.inject("role"));
  assert.ok(findElement(configPanel, node => node.type?.name === "StarryRoleManagement"));
});

test("owner summaries partition sidebar data without changing workspace ownership", async () => {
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
    document: { hidden: false, querySelector: () => ({}), addEventListener() {}, removeEventListener() {} },
    react: {
      useState: value => [typeof value === "function" ? value() : value, () => {}],
      useEffect: effect => cleanups.push(effect()),
      useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
    },
  });
  const { registrations, pendingSettings, cleanups: dispose } = registerClient(api);
  const summaries = { role: installed(), blank: installed(), archived: installed() };
  const opened = [];
  const factories = [];
  let workspaceSnapshot = { items: [{ workspaceId: "workspace", title: "Ada", path: "/roles/Ada",
    sessionIds: rows.map(row => row.id) }], pinnedSessionIds: [], archivedSessionIds: ["archived"] };
  const workspaces = { getSnapshot() {
    assert.equal(this, workspaces);
    return workspaceSnapshot;
  },
    subscribe: () => () => {} };
  await mountSummaries(api, pendingSettings, source, summaries, workspaceSnapshot);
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
  assert.ok(sectionHeader.props.children[2], "the owner can select a role");
  assert.equal(groups.length, 1, "all role sessions in the workspace share one parent");
  const group = groups[0].type(groups[0].props);
  const groupLabel = group.props.children[0].props.children.find(
    child => child?.props?.className === "starry-role-group-label",
  );
  assert.equal(groupLabel.props.children, "Ada");
  const groupRows = node => node.props.children.find(child => child?.props?.className === "starry-role-group-sessions").props.children;
  const roleButtons = groupRows(group);
  assert.deepEqual(Array.from(roleButtons, button => button.key), ["role", "blank", "archived"]);
  assert.equal(roleButtons[0].props["aria-current"], "page");
  roleButtons[0].props.children[0].props.onClick();
  assert.deepEqual(opened, ["role"]);
  assert.equal(factories.length, 4);
  assert.equal(factories[0].props.target.kind, "starry-role");
  for (const [index, id] of ["role", "blank", "archived"].entries()) {
    assert.equal(factories[index + 1].name, "contextMenu.button");
    assert.equal(factories[index + 1].props.target.kind, "session");
    assert.equal(factories[index + 1].props.target.value.sessionId, id);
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
  assert.deepEqual(Array.from(native().useSessions(value => value.ids)), ["ordinary"], 'projections cannot clear a binding');
  delete summaries.role;
  api.listeners.get('connection/reset')();
  await flushSummaries();
  assert.deepEqual(Array.from(native().useSessions(value => value.ids)), ["ordinary", "role"]);
  api.access.owner = false;
  const hidden = section.type(section.props).props.children[0];
  assert.ok(!hidden.props.children[2], 'an unverified owner never sees a role selector');
  dispose.forEach(fn => fn());
  for (const cleanup of cleanups) cleanup?.();
  assert.equal(subscribers.size, 0);
});

async function roleMenuHarness() {
  const h = (type, props, ...children) => ({ type, props: { ...props, children } });
  const api = loadClient(null, new Map(), null, { react: { createElement: h } });
  const { registrations, pendingSettings, ctx, cleanups } = registerClient(api);
  const identity = { backendId: "https://api.starry.example", accountId: "one", id: "ada" };
  const role = (id, accountId = "one") => ({ id, projectionValues: {
    "starry.role": "Ada", "starry.role-appearance": { ...identity, accountId },
  } });
  const snapshot = { ids: ["a", "b", "other", "ordinary"], byId: {
    a: role("a"), b: role("b"), other: role("other", "two"), ordinary: { id: "ordinary" },
  } };
  const workspace = { items: [{ workspaceId: "mixed", path: "/project", sessionIds: snapshot.ids }],
    archivedSessionIds: [], pinnedSessionIds: [] };
  const denied = new Set(), calls = [], opened = [], menus = new Map(), notices = [];
  let failure = null;
  const source = value => ({ getSnapshot: () => value, subscribe: () => () => {} });
  let notify;
  const list = { getSnapshot: () => snapshot, subscribe(fn) { notify = fn; return () => {}; } };
  await mountSummaries(api, pendingSettings, list, {
    a: installed(), b: installed(), other: installed('Ada', 'c'.repeat(64)), new: installed(),
  }, workspace);
  pendingSettings.find(entry => entry.services.length === 3 && entry.services.includes("workspaces")).apply({
    sessions: { list }, workspaces: { list: source(workspace) },
    uiWorkspace: {
      openSession: id => opened.push(id),
      archiveSession: async (id, options) => {
        calls.push({ id, options });
        if (id === failure) throw new Error("归档服务暂时失败");
        workspace.archivedSessionIds.push(id);
      },
    },
  });
  pendingSettings.find(entry => entry.services.join() === "contextMenus").apply({
    contextMenus: {
      register: entry => { menus.set(entry.id, entry); return () => menus.delete(entry.id); },
      notify: (...args) => notices.push(args),
    },
  });
  pendingSettings.find(entry => entry.services.join() === "remoteAccess").apply({
    remoteAccess: { source: (kind, id, action) => {
      assert.equal(kind, "session");
      assert.equal(action, "workspace/archiveSession");
      return { getSnapshot: () => !denied.has(id), subscribe: () => () => {} };
    } },
  });
  const target = { key: JSON.stringify(['installed_role', 'b'.repeat(64), 'a'.repeat(64)]), sessionId: "a" };
  const dialog = () => registrations.get("shell.overlay:starry-role-delete").renderer();
  const confirm = () => {
    const node = dialog();
    findElement(node.props.footer, child => child.type === "native-button"
      && child.props.children.includes("删除角色")).props.onClick();
    return new Promise(resolve => setImmediate(resolve));
  };
  return { ctx, snapshot, workspace, calls, opened, menus, notices, denied, target, dialog, confirm, cleanups,
    failOn: id => { failure = id; }, notify, role };
}

test("native role menu opens the captured role and requires confirmation before local removal", async () => {
  const { ctx, target, menus, opened, calls, dialog, confirm, workspace, snapshot, notices } = await roleMenuHarness();
  const actions = menus.get("starry.role.actions");
  assert.equal(actions.target, "starry-role");
  assert.equal(actions.resolve({ ...target, sessionId: "other" }).length, 0);
  assert.deepEqual(Array.from(actions.resolve(target), item => item.label), ["查看角色", "版本管理"]);
  actions.resolve(target)[1].run();
  assert.deepEqual(opened, ["a"]);
  assert.equal(ctx.selected, null, "version management uses the native conversation page");
  const deletion = menus.get("starry.role.delete").resolve(target)[0];
  assert.equal(deletion.label, "删除角色");
  assert.equal(deletion.danger && deletion.separatorBefore, true);
  deletion.run();
  assert.equal(calls.length, 0);
  assert.equal(dialog().type, "native-modal");
  assert.match(dialog().props.description, /2 个会话/);
  assert.match(dialog().props.description, /Starry 角色卡保留/);
  dialog().props.onClose();
  assert.equal(dialog(), null);
  assert.equal(calls.length, 0, "cancelling does not archive anything");
  deletion.run();
  await confirm();
  assert.deepEqual(calls.map(call => call.id), ["a", "b"], "other accounts and ordinary members stay untouched");
  assert.ok(calls.every(call => call.options.stopActivity === true));
  assert.deepEqual(workspace.archivedSessionIds, ["a", "b"]);
  assert.equal(snapshot.ids.length, 4, "logs and workspace membership are not removed");
  assert.equal(workspace.items[0].sessionIds.length, 4);
  assert.equal(dialog(), null);
  assert.equal(notices[0][1], true);
});

test("role removal rechecks permission, membership changes and retries only unarchived sessions", async () => {
  const harness = await roleMenuHarness();
  const { target, menus, denied, calls, dialog, confirm, snapshot, workspace, role } = harness;
  const contribution = menus.get("starry.role.delete");
  denied.add("b");
  assert.equal(contribution.resolve(target)[0].disabled, true);
  contribution.resolve(target)[0].run();
  assert.equal(dialog(), null);
  denied.clear();
  contribution.resolve(target)[0].run();
  denied.add("b");
  await confirm();
  assert.equal(calls.length, 0);
  assert.match(findElement(dialog(), node => node.props?.role === "alert").props.children[0], /权限/);
  denied.clear();
  snapshot.ids.push("new");
  snapshot.byId.new = role("new");
  harness.notify();
  await flushSummaries();
  await confirm();
  assert.equal(calls.length, 0, "new sessions outside the confirmation cannot be silently included");
  dialog().props.onClose();
  contribution.resolve(target)[0].run();
  harness.failOn("b");
  await confirm();
  assert.deepEqual(workspace.archivedSessionIds, ["a"]);
  assert.match(findElement(dialog(), node => node.props?.role === "alert").props.children[0], /暂时失败/);
  harness.failOn(null);
  await confirm();
  assert.deepEqual(calls.map(call => call.id), ["a", "b", "b", "new"]);
  assert.deepEqual(workspace.archivedSessionIds, ["a", "b", "new"]);
  assert.equal(dialog(), null);
});

test("blank role detail entry lives in the native menu and revalidates its selected session", async () => {
  const api = loadClient();
  const { pendingSettings, ctx, cleanups } = registerClient(api);
  let snapshot = { byId: {
    blank: { blank: true, projectionValues: { "starry.role": "Ada" } },
    filled: { blank: false, projectionValues: { "starry.role": "Ada" } },
    ordinary: { blank: true, projectionValues: {} },
  } };
  let archived = [];
  const sessions = { getSnapshot: () => snapshot }, workspaces = { getSnapshot: () => ({ archivedSessionIds: archived }) };
  const summaries = { blank: installed(), filled: installed() };
  await mountSummaries(api, pendingSettings, sessions, summaries);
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
  const [view, observedWorkspaces] = contribution.observe();
  assert.notEqual(view, sessions);
  assert.equal(view.getSnapshot().byId.blank.blank, true);
  assert.equal(observedWorkspaces, workspaces);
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
  delete summaries.blank;
  api.listeners.get('connection/reset')();
  await flushSummaries();
  action.run();
  configure.run();
  assert.equal(opened.length, 2, "a stale menu must not open an ordinary session as a role");
  cleanups.forEach(cleanup => cleanup());
  assert.equal(registered, false);
});

test("partition omits dedicated role accounts but preserves mixed unloaded and project workspaces", async () => {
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
  const { registrations, pendingSettings, cleanups: dispose } = registerClient(api);
  const sessions = list(() => snapshot);
  await mountSummaries(api, pendingSettings, sessions, { role: installed() });
  pendingSettings.find(entry => entry.services.includes("workspaces") && entry.services.length === 3).apply({
    sessions: { list: sessions },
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
  dispose.forEach(fn => fn());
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
  const api = loadClient(null, new Map(), null, { react: {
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
  } });
  const { registrations, pendingSettings } = registerClient(api);
  const sessions = { getSnapshot: () => snapshot, subscribe: () => () => {} };
  await mountSummaries(api, pendingSettings, sessions, { r: installed() }, workspaces);
  pendingSettings.find(entry => entry.services.length === 3 && entry.services.includes("workspaces")).apply({
    sessions: { list: sessions },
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

test("verified editions group across workspaces and keep collapse without trusting legacy preferences", async () => {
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
  let notify;
  const sessions = { getSnapshot: () => snapshot, subscribe(fn) { notify = fn; return () => {}; } };
  const same = installed('同名角色');
  await mountSummaries(api, pendingSettings, sessions, {
    a1: same, a2: same, a3: same, c1: same, b1: installed('同名角色', 'c'.repeat(64)),
  }, workspaceSnapshot);
  pendingSettings.find(entry => entry.services.includes("workspaces") && entry.services.length === 3).apply({
    sessions: { list: sessions },
    workspaces: { list: { getSnapshot: () => workspaceSnapshot, subscribe: () => () => {} } },
    uiWorkspace: { openSession: () => {} },
  });
  const sidebar = renderSidebar(registrations, {
    wide: true, renderFactorySlot: (name, props) => ({ type: name, props }),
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
  const node = shared.type(shared.props);
  assert.equal(node.props.open, true, "a legacy workspace preference cannot collapse a different fixed edition");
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
  notify();
  await flushSummaries();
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

async function roleCreationHarness(runtime = {}) {
  const role = (id, name, card, updatedAt) => ({
    id, workspaceId: card === "ada" ? "wa" : "wb", updatedAt,
    displayTitle: id, retainedBy: {}, projectionValues: {
      "starry.role": name, "starry.role-appearance": {
        library: "account:0123456789abcdef0123456789abcdef", id: card,
        backendId: "https://api.starry.example", accountId: "1001",
      },
    },
  });
  const snapshot = { ids: ["ada-history", "ada-old", "bob-history"], byId: {
    "ada-history": role("ada-history", "Ada", "ada", 3),
    "ada-old": role("ada-old", "Ada", "ada", 1),
    "bob-history": role("bob-history", "Bob", "bob", 2),
  } };
  const adaWorkspace = { workspaceId: "wa", sessionIds: ["ada-history", "ada-old"] };
  const bobWorkspace = { workspaceId: "wb", sessionIds: ["bob-history"] };
  const state = { workspaceSnapshot: { items: [adaWorkspace, bobWorkspace],
    pinnedSessionIds: [], archivedSessionIds: [] }, allowed: true };
  const permissionCalls = [], opened = [];
  const useWorkspaceAccess = (id, action) => {
    assert.equal(typeof id, "string", "permission Hook requires a string workspace ID");
    assert.ok(id.length > 0, "permission Hook must never receive an empty workspace ID");
    assert.equal(action, "session/create");
    permissionCalls.push([id, action]);
    return state.allowed;
  };
  const api = loadClient(null, new Map(), null, {
    ...runtime, react: { useEffect: () => {}, ...runtime.react },
  });
  const { registrations, pendingSettings } = registerClient(api);
  const summaries = Object.fromEntries(snapshot.ids.map(id => [id, recovery]));
  let notify, membershipChanged;
  const list = { getSnapshot: () => snapshot, subscribe(fn) { notify = fn; return () => {}; } };
  if (runtime.accessBaseline?.owner !== false) {
    membershipChanged = await mountSummaries(api, pendingSettings, list, summaries, state.workspaceSnapshot);
  }
  pendingSettings.find(entry => entry.services.length === 1 && entry.services[0] === "uiWorkspace").apply({
    uiWorkspace: { openSession: id => opened.push(id) },
  });
  pendingSettings.find(entry => entry.services.length === 3 && entry.services.includes("workspaces")).apply({
    sessions: { list },
    workspaces: { list: { getSnapshot: () => state.workspaceSnapshot, subscribe: () => () => {} } },
    uiWorkspace: { openSession: id => opened.push(id) },
  });
  const section = renderSidebar(registrations, {
    wide: true, useWorkspaceAccess,
    useSessionStatus: select => select(new Map()),
    usePanelInfo: select => select({ activePanelId: null }),
    renderFactorySlot: (name, props) => ({ type: name, props }),
  }).props.children[0];
  return { state, snapshot, adaWorkspace, bobWorkspace, permissionCalls, opened, useWorkspaceAccess,
    summaries, notify,
    async announce(id, summary, workspace) {
      summaries[id] = summary;
      if (!snapshot.byId[id]) {
        snapshot.ids.push(id); snapshot.byId[id] = { id };
        state.workspaceSnapshot.items.find(row => row.workspaceId === workspace).sessionIds.push(id);
        notify();
        membershipChanged();
      }
      api.listeners.get('connection/reset')();
      await flushSummaries();
    },
    groups: () => section.type(section.props).props.children[1].props.children,
    picker: () => section.type(section.props).props.children[0].props.children[2],
  };
}

test("owner installed picker pages fixed editions and opens a committed session in the selected workspace", async () => {
  assert.ok(!(await roleCreationHarness({ accessBaseline: { owner: false } })).picker());
  const hooks = [], calls = [];
  const a = "a".repeat(64), b = "b".repeat(64), pair = "c".repeat(64);
  let index = 0, active = false, first = true, corruptPreview = true;
  const react = {
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    useState(initial) {
      if (!active) return [typeof initial === "function" ? initial() : initial, () => {}];
      const n = index++;
      if (!(n in hooks)) hooks[n] = initial;
      return [hooks[n], v => { hooks[n] = v; }];
    },
    useRef(value) { return !active ? { current: value } : (hooks[index++] ??= { current: value }); },
  };
  const owner = await roleCreationHarness({ react, accessBaseline: { owner: true }, crypto: webcrypto,
    setTimeout: (cb, ms) => ms >= 2000 ? setTimeout(cb, ms) : setImmediate(cb), fetch: async (url, init) => {
      assert.equal(url, "api/starry.role-operations"); assert.equal(init.credentials, "same-origin");
      const input = JSON.parse(init.body); calls.push(input);
      let result;
      if (input.action === "installed-list") result = { roles: [{ id: input.cursor ? b : a, title: "固定角色" }], next: input.cursor ? "" : a, pairingId: pair };
      else if (input.action === "status") result = { status: "committed", sessionId: "installed-session", targetRevision: revision };
      else if (input.kind === "update") result = { status: "prepared", installed: true, titleAtSelection: "本机角色", priorTitle: "云端角色", snapshotId: corruptPreview ? b : a };
      else if (input.action === "apply") result = { status: "committed", sessionId: "cloud-session", targetRevision: revision };
      else if (first) { first = false; throw new Error("暂时无法连接"); }
      else result = { status: "preparing" };
      return { ok: true, json: async () => result };
    } });
  await owner.announce('installed-session', installed('固定角色', b, pair), 'wb');
  await owner.announce('cloud-session', recovery, 'wa');
  const picker = owner.picker(); active = true;
  const render = () => { index = 0; return picker.type(picker.props).props.children; };
  const flush = () => new Promise(setImmediate);
  const [button, modal] = render(); assert.equal(modal, false); assert.equal(calls.length, 0);
  button.props.onClick(); await flush();
  render()[1].props.children[2].props.onClick(); await flush();
  const form = render()[1]; assert.equal(form.props.footer.props.disabled, true);
  form.props.children[3].props.children[1].props.onChange({ target: { value: "wb" } });
  const enter = value => render()[1].props.children[6].props.children[1].props.onChange({ target: { value } });
  for (const value of [a.slice(0, 8), "d".repeat(64), b + "0"]) {
    enter(value);
    assert.equal(render()[1].props.footer.props.disabled, true);
    render()[1].props.footer.props.onClick();
  }
  enter(" " + b + " ");
  assert.equal(render()[1].props.children[0].props.children[1].props.value, b);
  assert.equal(render()[1].props.footer.props.disabled, false);
  render()[1].props.children[0].props.children[1].props.onChange({ target: { value: a } });
  assert.equal(render()[1].props.footer.props.disabled, true, "same title cannot substitute a different edition");
  render()[1].props.footer.props.onClick();
  assert.equal(calls.length, 2, "no new request before explicit confirmation");
  enter(b);
  render()[1].props.footer.props.onClick(); await flush();
  assert.match(render()[1].props.children[4].props.children[0], /暂时无法连接/);
  render()[1].props.footer.props.onClick(); await flush(); await flush();
  assert.deepEqual(calls[0], { action: "installed-list" }); assert.deepEqual(calls[1], { action: "installed-list", cursor: a });
  assert.deepEqual(calls[2], { action: "start", kind: "new", requestId: calls[2].requestId, workspaceId: "wb", installed: { pairingId: pair, editionId: b } });
  assert.deepEqual(calls[3], calls[2], "retry reuses its id"); assert.deepEqual(calls[4], { action: "status", requestId: calls[2].requestId });
  assert.deepEqual(owner.opened, ["installed-session"]);

  hooks.length = 0;
  const update = () => { index = 0; return picker.type({ sourceId: "cloud-session" }).props.children; };
  update()[0].props.onClick(); await flush();
  assert.equal(update()[1].props.children[3], false, "in-place role changes never offer a workspace switch");
  update()[1].props.children[0].props.children[1].props.onChange({ target: { value: a } });
  update()[1].props.footer.props.onClick(); await flush();
  assert.match(update()[1].props.children[4].props.children[0], /预览与所选版本不符/);
  assert.ok(!calls.some(x => x.action === "apply"));
  corruptPreview = false;
  update()[1].props.footer.props.onClick(); await flush();
  const confirmation = update()[1]; assert.equal(confirmation.props.footer.props.children[0], "确认改用此版本");
  assert.match(JSON.stringify(confirmation.props.children[5]), /云端角色/);
  assert.match(JSON.stringify(confirmation.props.children[5]), /本机角色/);
  assert.match(JSON.stringify(confirmation.props.children[5]), /原账号库的本地会话设置仍保存在原处，不会自动复制到设备库/);
  assert.ok(!calls.some(x => x.action === "apply"));
  const intent = calls.at(-1);
  assert.deepEqual(intent, { action: "start", kind: "update", requestId: intent.requestId, sourceId: "cloud-session", installed: { pairingId: pair, editionId: a } });
  owner.summaries['cloud-session'] = installed('本机角色', a, pair);
  confirmation.props.footer.props.onClick(); await flush();
  assert.deepEqual(calls.at(-1), { action: "apply", requestId: intent.requestId });
  assert.deepEqual(owner.opened, ["installed-session"], "updating the current session never navigates or creates another session");
});

// The existing harness only records JSX; explicitly invoke this one child,
// without pretending to reconcile React Hooks or render the real GUI.
const roleCreateElement = tree => findElement(tree, child => child.type?.name === "StarryRoleCreateButton");

test("installed sidebar roles group by fixed edition and pairing, not title, source account or workspace", async () => {
  const h = await roleCreationHarness();
  const a = "a".repeat(64), b = "b".repeat(64), c = "c".repeat(64);
  for (const [id, pair, edition, workspace] of [["l1", a,b,h.adaWorkspace], ["l2",a,b,h.bobWorkspace], ["l3",a,c,h.adaWorkspace], ["l4",c,b,h.adaWorkspace]]) {
    h.snapshot.ids.push(id); workspace.sessionIds.push(id);
    h.summaries[id] = installed('Ada', edition, pair);
    h.snapshot.byId[id] = { id, displayTitle: "对话", retainedBy: {}, projectionValues: { "starry.role": "Ada", "starry.role-appearance": { kind: "installed_role", pairingId: pair, id: edition } } };
  }
  h.notify(); await flushSummaries();
  const groups = h.groups().filter(row => row.props.group.installed);
  assert.equal(groups.length, 3);
  const row = groups.find(item => item.props.group.sessions.length === 2), group = row.props.group;
  assert.equal(group.title, "Ada"); assert.match(group.source, /设备 aaaaaaaa · 版本 bbbbbbbb/);
  assert.equal(Object.hasOwn(group, 'identity'), false, "no cloud source for menus, titles or covers");
  assert.deepEqual(Array.from(group.sessions, s => s.id).sort(), ["l1", "l2"]);
  const tree = row.type(row.props); assert.equal(roleCreateElement(tree), null);
  assert.equal(findElement(tree, node => node.props?.target?.kind === "starry-role").props.target.value.key, group.key);
});

test("workspace deletion preserves isolated recovery keys and history without creation", async () => {
  const h = await roleCreationHarness();
  const initial = h.groups();
  const ada = initial.find(group => group.props.group.title === "Ada");
  const bob = initial.find(group => group.props.group.title === "Bob");
  assert.equal(ada.key, ada.props.group.key);
  assert.equal(bob.key, bob.props.group.key);
  const beforeCreate = roleCreateElement(ada.type(ada.props));
  assert.deepEqual(h.permissionCalls, [], "the parent role group must not invoke the permission Hook");
  assert.equal(beforeCreate, null, "historical cloud roles cannot create sessions");
  h.state.workspaceSnapshot = { ...h.state.workspaceSnapshot, items: [h.bobWorkspace] };
  const removed = h.groups();
  const detachedAda = removed.find(group => group.key === ada.key);
  const unchangedBob = removed.find(group => group.key === bob.key);
  assert.ok(detachedAda, "deleted workspaces retain the same role parent key");
  assert.equal(detachedAda.type, ada.type);
  assert.deepEqual(Array.from(detachedAda.props.group.sessions, session => session.id), ["ada-history"]);
  assert.ok(removed.some(row => row.key !== ada.key && row.props.group.sessions[0].id === 'ada-old'));
  const detachedTree = detachedAda.type(detachedAda.props);
  assert.equal(roleCreateElement(detachedTree), null);
  assert.deepEqual(h.permissionCalls, [], "deleted workspace does not call permission Hook");
  const history = findElement(detachedTree, child => child.type === "button" && child.props.className === "starry-role-title");
  assert.equal(history.props.disabled, false);
  assert.match(history.props.title, /工作区待修复/);
  history.props.onClick();
  assert.deepEqual(h.opened, ["ada-history"], "detached history still opens normally");
  const bobTree = unchangedBob.type(unchangedBob.props);
  const bobCreate = roleCreateElement(bobTree);
  assert.equal(bobCreate, null);
  findElement(bobTree, child => child.type === "button" && child.props.className === "starry-role-title").props.onClick();
  assert.deepEqual(h.opened, ["ada-history", "bob-history"], "other roles retain usable history and creation");

  const restoredWorkspace = { ...h.adaWorkspace, workspaceId: "wa-restored" };
  h.state.workspaceSnapshot = { ...h.state.workspaceSnapshot, items: [restoredWorkspace, h.bobWorkspace] };
  const restoredAda = h.groups().find(group => group.key === ada.key);
  assert.ok(restoredAda, "restoring a workspace retains the role key, even if its workspace ID changes");
  assert.equal(restoredAda.type, ada.type);
  const restoredCreate = roleCreateElement(restoredAda.type(restoredAda.props));
  assert.equal(restoredCreate, null, "workspace repair does not grant cloud execution");
  assert.equal(h.snapshot.byId["ada-history"].workspaceId, "wa", "sidebar does not rewrite stored session ownership");
});

test("invalid workspace IDs, archived roles and unresolved identities never mount creation permission Hooks", async () => {
  for (const workspaceId of [undefined, null, "", 0]) {
    const h = await roleCreationHarness();
    h.state.workspaceSnapshot.items = [{ ...h.adaWorkspace, workspaceId }, h.bobWorkspace];
    const ada = h.groups().find(group => group.props.group.title === "Ada");
    assert.equal(roleCreateElement(ada.type(ada.props)), null, `invalid workspace ID: ${String(workspaceId)}`);
    assert.deepEqual(h.permissionCalls, []);
  }
  const h = await roleCreationHarness();
  h.state.allowed = false;
  const ada = h.groups().find(group => group.props.group.title === "Ada");
  const create = roleCreateElement(ada.type(ada.props));
  assert.deepEqual(h.permissionCalls, []);
  assert.equal(create, null);
  h.state.workspaceSnapshot.archivedSessionIds = ["ada-history", "ada-old"];
  const archivedAda = h.groups().find(group => group.key === ada.key);
  const archivedTree = archivedAda.type(archivedAda.props);
  assert.equal(roleCreateElement(archivedTree), null, "all archived source sessions hide creation before permission lookup");
  assert.deepEqual(h.permissionCalls, []);
  const history = findElement(archivedTree, child => child.type === "button" && child.props.className === "starry-role-title");
  assert.equal(history.props.disabled, true);
  history.props.onClick();
  assert.deepEqual(h.opened, []);
  h.state.workspaceSnapshot.archivedSessionIds = [];
  for (const id of ["ada-history", "ada-old"]) delete h.snapshot.byId[id].projectionValues["starry.role-appearance"];
  const unresolved = h.groups().find(group => !group.props.group.identity);
  assert.ok(unresolved);
  assert.equal(roleCreateElement(unresolved.type(unresolved.props)), null);
  assert.deepEqual(h.permissionCalls, [], "unresolved roles do not request workspace creation access");
});

test("role folder expands in batches and keeps recovery separate from the installed edition", async () => {
  const ids = Array.from({ length: 12 }, (_, i) => `r${i}`);
  const snapshot = { ids: [...ids, "blank"], byId: Object.fromEntries([...ids, "blank"].map((id, i) =>
    [id, { id, blank: id === "blank", displayTitle: `Conversation ${i}`, updatedAt: 100 - i,
      retainedBy: {}, projectionValues: { "starry.role": "Ada", "starry.role-appearance": {
        library: "account:0123456789abcdef0123456789abcdef", id: "ada", backendId: "https://api.starry.example", accountId: "1001",
      } } }])) };
  snapshot.byId.r0 = { ...snapshot.byId.r0, cwd: "/Users/test/Documents", displayTitle: "Documents",
    projectionValues: { ...snapshot.byId.r0.projectionValues, "starry.role-appearance": {
      ...snapshot.byId.r0.projectionValues["starry.role-appearance"], pendingRecovery: true,
    } } };
  snapshot.byId.r1 = { ...snapshot.byId.r1, cwd: "/Users/test/Documents", displayTitle: "Documents", title: "已保存的标题" };
  const workspace = { items: [{ workspaceId: "wa", path: "/Users/test/Documents", title: "Documents",
    sessionIds: snapshot.ids }], pinnedSessionIds: [], archivedSessionIds: [] };
  const states = [];
  let inGroup = false, cursor = 0, allowed = true, activePanelId = null;
  const statuses = new Map();
  const calls = [];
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
    fetch: async () => assert.fail("opening management must not prepare a role from the sidebar"),
  });
  const { registrations, pendingSettings, ctx } = registerClient(api);
  const services = {
    workspaces: { list: { getSnapshot: () => workspace, subscribe: () => () => {} } },
    sessions: {
      list: { getSnapshot: () => snapshot, subscribe: () => () => {} },
    },
    uiWorkspace: { openSession: id => { calls.push(`open:${id}`); } },
  };
  const summaries = Object.fromEntries(snapshot.ids.map(id => [id, installed()]));
  await mountSummaries(api, pendingSettings, services.sessions.list, summaries, workspace);
  pendingSettings.find(entry => entry.services.join() === "uiWorkspace").apply(services);
  pendingSettings.find(entry => entry.services.includes("workspaces") && entry.services.length === 3).apply(services);
  const sidebar = renderSidebar(registrations, {
    wide: true, renderFactorySlot: (name, props) => ({ type: name, props }),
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
  const rows = node => findElement(node, child => child.props?.className === "starry-role-group-sessions").props.children;
  const overflow = node => node.props.children.find(child => child?.props?.className === "starry-role-overflow"
    && !String(child.props.children).includes("草稿"));
  let node = render();
  assert.equal(rows(node).length, 6, "five content rows plus the blank row");
  const untitled = rows(node).find(row => row.props.title === "新对话");
  assert.equal(untitled.props.children[0].props.children[0], "新对话");
  assert.ok(!untitled.props.children[0].props.children[1], 'old pending projection must not override an active binding');
  assert.equal(untitled.props.children[0].props.title, "新对话 · Documents");
  assert.ok(rows(node).some(row => row.props.title === "已保存的标题"));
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
  const create = findElement(render(), child => child.type?.name === "StarryRoleCreateButton");
  assert.equal(create, null, "historical sessions have no cloud create action");
  const more = render().props.children[0].props.children[3].props.children[0];
  assert.equal(more.type, "contextMenu.button");
  assert.equal(more.props.target.kind, "starry-role");
  assert.equal(more.props.target.value.sessionId, "r0");
  assert.equal(render().props.open, false, "menu availability keeps the folder collapsed");
  snapshot.byId.r0.retainedBy = { mainView: 1 };
  assert.equal(rows(render())[0].props["aria-current"], "page");
  activePanelId = "starry-me";
  assert.equal(rows(render())[0].props["aria-current"], undefined,
    "switching panels clears the conversation highlight like the native workspace");
  activePanelId = null;
  allowed = false;
  const deniedCreate = findElement(render(), child => child.type?.name === "StarryRoleCreateButton");
  assert.equal(deniedCreate, null);
  summaries.r0 = recovery;
  api.listeners.get('connection/reset')();
  await flushSummaries();
  const isolated = section.type(section.props).props.children[1].props.children.find(g => !g.props.group.installed);
  assert.equal(isolated.props.group.sessions.length, 1);
  assert.match(JSON.stringify(rows(isolated.type(isolated.props))), /待恢复/);
});

test("web role starts are explicitly retired before a host request or navigation", async () => {
  const calls = [];
  const role = { version: 2, title: "Ada", backendId: "https://api.starry.example", accountId: "1001",
    assetLocators: ["account:alice#character/ada"], expectedVersions: {} };
  const api = loadClient("https://starry.example/", new Map(), null, { fetch: async () => { calls.push("unexpected HTTP"); } });
  const { registrations, pendingSettings } = registerClient(api);
  const page = renderWebPage(api, registrations);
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
  assert.match(replies.at(-1).message, /本机已安装角色/);
  receive(event); receive(event);
  await new Promise(setImmediate);
  assert.deepEqual(calls, [], "old guest cannot trigger acquisition, session creation or navigation");
  assert.equal(replies.at(-1).ok, false);
  const count = replies.length;
  receive({ ...event, origin: "https://other.example" });
  assert.equal(replies.length, count, "foreign requests are ignored");
});

test("custom origins and non-owners cannot request device installation", async () => {
  for (const [origin, owner] of [["https://starry.example", true], ["https://dustarry.com", false]]) {
    const calls = [];
    const api = loadClient(origin + "/", new Map(), null, { accessBaseline: { owner },
      fetch: async () => { calls.push("fetch"); throw Error("unexpected installation"); } });
    const { registrations, pendingSettings } = registerClient(api);
    pendingSettings.find(entry => entry.services.join() === "uiWorkspace").apply({ uiWorkspace: { openSession: () => calls.push("open") } });
    const frame = renderWebPage(api, registrations).props.children.at(-1);
    let host;
    const child = { postMessage: value => { if (value.type === "starry.host.connect") host = value.host; } };
    frame.props.ref.current = { contentWindow: child };
    frame.props.onLoad();
    assert.equal(host.roleOpen, undefined);
    api.listeners.get("message")({ source: child, origin, data: { type: "starry.role.open-in-dsh", version: 1,
      requestId: "denied", hostInstance: host.instanceId, accountId: "1001", editionId: "a".repeat(64), requestKey: "b".repeat(64), title: "Test" } });
    await new Promise(setImmediate);
    assert.deepEqual(calls, []);
  }
});

test("the DSH host opens a paired installed edition for the embedded Starry page", async () => {
  const calls = [];
  let instance, capability;
  const editionId = "a".repeat(64), pairingId = "c".repeat(64);
  const committed = { status: "committed", sessionId: "opened-session", targetRevision: revision, pairingId, workspaceId: "workspace-open" };
  let receipt = committed;
  const api = loadClient("https://dustarry.com/", new Map(), null, {
    accessBaseline: { owner: true },
    setTimeout: (callback, delay) => setTimeout(callback, Math.min(delay, 5)),
    fetch: async (_, options) => {
      const command = JSON.parse(options.body);
      calls.push(command);
      if (command.action === "install-and-open") return Response.json({ status: "preparing", stage: "installing", message: "正在准备角色…" });
      if (command.action === "status") return Response.json(receipt);
      throw new Error("unexpected operation");
    },
  });
  const { registrations, pendingSettings } = registerClient(api);
  const page = renderWebPage(api, registrations);
  const frame = page.props.children.at(-1);
  const replies = [], stages = [];
  const child = { postMessage: value => {
    if (value.type === "starry.host.connect") { instance = value.host.instanceId; capability = value.host.roleOpen; }
    if (value.type === "starry.role.open-in-dsh.progress") stages.push(value.stage);
    if (value.type === "starry.role.open-in-dsh.result") replies.push(value);
  } };
  frame.props.ref.current = { contentWindow: child };
  frame.props.onLoad();
  const operation = pendingSettings.find(entry => entry.services.join() === "uiWorkspace");
  assert.equal(capability, "install-v1");
  const receive = api.listeners.get("message");
  const deliver = data => receive({ source: child, origin: "https://dustarry.com", data });
  const request = { type: "starry.role.open-in-dsh", version: 1, requestId: "open-1",
    hostInstance: instance, accountId: "1001", editionId, requestKey: "b".repeat(64), title: "猫羽芽" };
  deliver({ ...request, hostInstance: "other-instance" });
  receive({ source: child, origin: "https://other.example", data: request });
  assert.deepEqual(calls, []);
  deliver(request);
  await new Promise(setImmediate);
  assert.equal(replies.at(-1).ok, false, "missing navigation cannot report success");
  assert.deepEqual(calls, [], "missing navigation cannot create a session");
  replies.length = 0;
  operation.apply({ uiWorkspace: { openSession: id => { calls.push("open:" + id); } } });
  const rows = { "opened-session": installed("Official edition", editionId, pairingId) };
  const memberships = { items: [{ workspaceId: "workspace-open", sessionIds: ["opened-session"] }] };
  await mountSummaries(api, pendingSettings, { getSnapshot: () => ({ ids: ["opened-session"], byId: { "opened-session": { id: "opened-session" } } }) }, rows, memberships);
  for (const [requestId, invalid] of [
    ["open-without-receipt", { status: "committed", sessionId: "opened-session" }],
    ["open-wrong-pair", { ...committed, pairingId: "d".repeat(64) }],
    ["open-wrong-revision", { ...committed, targetRevision: "e".repeat(64) }],
    ["open-wrong-workspace", { ...committed, workspaceId: "other-workspace" }],
    ["open-unknown-session", { ...committed, sessionId: "unknown-session" }],
  ]) {
    receipt = invalid;
    deliver({ ...request, requestId });
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(replies.at(-1)?.ok, false, requestId);
    assert.ok(!calls.some(call => typeof call === "string" && call.startsWith("open:")), requestId);
  }
  receipt = committed;
  replies.length = 0; stages.length = 0;
  deliver(request);
  deliver(request);
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(replies.length, 2);
  assert.equal(replies.every(reply => reply.ok === true && reply.sessionId === "opened-session"), true);
  assert.deepEqual(stages, ["installing"]);
  assert.deepEqual(calls.filter(call => call.action === "install-and-open" && call.requestId === "open-1"), [{
    action: "install-and-open", requestId: "open-1", accountId: "1001", editionId, requestKey: request.requestKey,
  }]);
  assert.equal(calls.at(-1), "open:opened-session");
  assert.equal(calls.filter(x => x === "open:opened-session").length, 1, "duplicate delivery navigates once");
  replies.length = 0;
  deliver({ ...request, requestId: "open-without-receipt" });
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(replies.at(-1)?.ok, true, "same operation can retry only the verification after committed receipt");
  assert.equal(calls.filter(call => call.action === "install-and-open" && call.requestId === "open-without-receipt").length, 1);
  assert.equal(calls.filter(x => x === "open:opened-session").length, 2);
});

test("only the trusted live Web document can confirm its opaque selection, without a native dialog", async () => {
  let now = Date.now();
  class Clock extends Date { static now() { return now; } }
  const fetches = [];
  const installed = "a".repeat(64), next = "b".repeat(64), pairingId = "c".repeat(64);
  const row = id => ({ id, title: "Native " + id, projectionValues: {
    "starry.role": "Selected", "starry.role-appearance": { kind: "installed_role", id: installed, pairingId },
  } });
  let byId = { one: row("one"), two: row("two"), other: row("other") };
  byId.other.projectionValues["starry.role-appearance"].pairingId = "d".repeat(64);
  const active = { status: 'active', editionId: installed, pairingId, titleAtSelection: 'Selected', targetRevision: revision };
  const summaries = { one: active, two: active, other: { ...active, pairingId: 'd'.repeat(64) } };
  const preferences = new Map();
  const store = snapshot => ({ getSnapshot: snapshot, subscribe: () => () => {} });
  const api = loadClient(null, preferences, null, {
    Date: Clock, document: { hidden: false, querySelector: () => ({}) }, crypto: webcrypto, accessBaseline: { owner: true },
    setTimeout: (callback, delay) => setTimeout(callback, delay).unref(),
    fetch: async (_, options) => {
      const command = JSON.parse(options.body);
      fetches.push(command);
      if (command.action === "installed-match") return Response.json({ pairingId });
      if (command.action === "start") {
        return Response.json({ status: "prepared", installed: true, snapshotId: next,
          titleAtSelection: "Verified target title", priorTitle: "Verified existing title" });
      }
      if (command.action === "apply") throw new Error("lost write response");
      summaries.two = { ...active, editionId: next, targetRevision: 'e'.repeat(64) };
      return Response.json({ status: "committed", sessionId: "two", targetRevision: summaries.two.targetRevision });
    },
    react: {
      createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    },
  });
  const { registrations, pendingSettings, ctx } = registerClient(api);
  const list = store(() => ({ ids: Object.keys(byId), byId }));
  await mountSummaries(api, pendingSettings, list, summaries);
  pendingSettings.find(entry => entry.services.join() === "slots,sessions,uiWorkspace,layout,workspaces").apply({
    sessions: { list },
    workspaces: { list: store(() => ({ items: [], archivedSessionIds: [] })) },
    uiWorkspace: { selection: store(() => ({ sessionId: "one" })) },
  });
  ctx.layout.selectPanel("starry");
  const overlay = mountWebWindow(api, registrations, select => select(ctx.layout.panelInfo.getSnapshot()), ".mP3x-q_frame");
  const pageHooks = hookFixture(api);
  const panel = () => {
    const page = pageHooks.render(overlay.seat().props.children);
    pageHooks.commit();
    return page;
  };
  const origin = "https://dustarry.com";
  let instance, result, preview, choices, capability;
  function fromFrame(data, source = child, from = origin) {
    api.listeners.get("message")({ origin: from, source, data });
  }
  const child = { postMessage(message) {
    if (message.type === "starry.host.connect") {
      instance = message.host.instanceId;
      capability = message.host.roleUpdate;
    }
    if (message.type === "starry.role-update.result") result = message;
    if (message.type === "starry.role-update.choices") choices = message;
    if (message.type === "starry.role-update.preview") preview = message;
    if (message.type === "starry.role-update.check") {
      const reply = { ...message, type: "starry.role-update.live" };
      fromFrame({ ...reply, nonce: "wrong" });
      fromFrame(reply, {});
      queueMicrotask(() => fromFrame(reply));
    }
  } };
  const frame = findElement(panel(), node => node.type === "iframe");
  frame.props.ref.current = { contentWindow: child };
  frame.props.onLoad();
  assert.equal(capability, undefined);
  const proposalForDocument = () => ({ type: "starry.role-update.offer", version: 1, requestId: webcrypto.randomUUID(),
    hostInstance: instance, workspaceId: "local-workspace", instanceId: "installing-host",
    editionId: next, expiresAt: now + 120000 });
  ctx.selected = "starry";
  fromFrame(proposalForDocument());
  assert.deepEqual(fetches, [], "embedding alone gives the page no session access");
  findElement(panel(), node => node.props?.children === "允许此站点选版及显示会话标题").props.onClick();
  findElement(panel(), node => node.type === "iframe").props.onLoad();
  assert.equal(capability, "binding-v1");
  const proposal = proposalForDocument();
  ctx.selected = null;
  panel();
  fromFrame(proposal);
  ctx.selected = "starry";
  panel();
  fromFrame(proposal, child, "https://other.example");
  fromFrame(proposal, {});
  fromFrame({ ...proposal, sourceId: "one" });
  fromFrame({ ...proposal, hostInstance: "another-document" });
  fromFrame({ ...proposal, expiresAt: now - 1 });
  assert.deepEqual(fetches, []);
  const tick = () => new Promise(setImmediate);
  const step = (proposal, action, fields) => ({ type: `starry.role-update.${action}`, version: 1,
    requestId: proposal.requestId, hostInstance: proposal.hostInstance, ...fields });
  fromFrame(proposal);
  await tick();
  assert.deepEqual(Array.from(choices.choices, row => row.title), ["Native one", "Native two"]);
  assert.ok(choices.choices.every(row => !("id" in row) && !("pairingId" in row)));
  fromFrame(step(proposal, "select", { choice: "two" }));
  fromFrame(step(proposal, "select", { choice: choices.choices[1].choice, sourceId: "one" }));
  fromFrame(step(proposal, "confirm", { preview: choices.choices[1].choice }));
  assert.equal(fetches.length, 1);
  now += 110000;
  fromFrame(step(proposal, "select", { choice: choices.choices[1].choice }));
  await tick();
  assert.equal(fetches[1].sourceId, "two", "the Web cannot supply the native session");
  assert.equal(fetches[1].webUpdate.priorEditionId, installed);
  assert.equal(fetches[1].webUpdate.workspaceId, proposal.workspaceId);
  assert.equal(preview.after, "Verified target title");
  assert.equal(fetches.length, 2, "preview only");
  now += 110000;
  const confirm = step(proposal, "confirm", { preview: preview.preview });
  fromFrame(confirm, {});
  fromFrame(confirm);
  fromFrame(confirm);
  await tick();
  assert.deepEqual(fetches.slice(2), [{ action: "apply", requestId: fetches[1].requestId },
    { action: "status", requestId: fetches[1].requestId }]);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), { type: "starry.role-update.result", version: 1,
    requestId: proposal.requestId, hostInstance: instance, status: "committed" });
  now += 2000;
  fromFrame(proposal);
  assert.equal(fetches.length, 4, "the same offer is not replayed");
  const stale = proposalForDocument();
  fromFrame(stale);
  await tick();
  assert.deepEqual(Array.from(choices.choices, row => row.title), ['Native one']);
  fromFrame(step(stale, "select", { choice: choices.choices[0].choice }));
  await tick();
  findElement(panel(), node => node.type === "iframe").props.onLoad();
  fromFrame(step(stale, "confirm", { preview: preview.preview }));
  await tick();
  assert.equal(fetches.at(-1).action, "cancel", "navigation cancels an unconfirmed preparation");
  assert.equal(fetches.filter(command => command.action === "apply").length, 1);
  const expired = proposalForDocument();
  fromFrame(expired);
  await tick();
  fromFrame(step(expired, "select", { choice: choices.choices[0].choice }));
  await tick();
  now = expired.expiresAt + 480000;
  fromFrame(step(expired, "confirm", { preview: preview.preview }));
  await tick();
  assert.equal(fetches.at(-1).action, "cancel", "an expired preview is discarded");
  assert.equal(fetches.filter(command => command.action === "apply").length, 1);
});

test("desktop uses the supported native guest, while web keeps its iframe", () => {
  const api = loadClient("https://starry.example/", new Map(), {
    protocolVersion: 1,
    browser: { acquire() { throw new Error("render must not acquire until mount"); } },
  });
  const { registrations } = registerClient(api);
  for (const [id, path] of [["starry", "/"], ["starry-cluster", "/cluster"],
    ["starry-square", "/square"], ["starry-me", "/me"], ["starry-profile", "/profile"]]) {
    const page = renderWebPage(api, registrations, id);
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
    const page = renderWebPage(api, registerClient(api).registrations);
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
  const native = renderWebPage(api, registerClient(api).registrations).props.children.at(-1);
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
  let avatarScript, mailboxScript, guestRequestScript, pendingIntents = [];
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
        mailboxScript = script;
        return pendingIntents.splice(0);
      }
      assert.equal(script.includes("starry.host.connect"), true);
      assert.equal(script.includes('"runtime":"webview"'), true);
      guestRequestScript = script;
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
  let editionHints = 0;
  api.listeners.set("starry.device.editions-changed", () => editionHints++);
  const component = renderWebPage(api, registrations).props.children.at(-1);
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
  pendingIntents = [{ type: "starry.device.editions-changed", version: 1 }];
  timer();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(editionHints, 1);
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
  assert.match(guestRequestScript, /"instanceId":"approved-lease-1"/);
  handlers.get("did-start-navigation")({ isMainFrame: true, isInPlace: false });
  url = "https://starry.example/web/auth-complete";
  profile = { ...profile, accountId: "", username: "" };
  timer();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(guestRequestScript, /"instanceId":"approved-lease-2"/,
    "a same-origin document navigation invalidates the old guest handshake before dom-ready");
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
  const deliver = (data, source = simulatedWindow, origin = "https://starry.example") => {
    for (const listener of [...received]) {
      listener({ source, origin, data });
    }
  };
  assert.equal(runInNewContext(mailboxScript, environment).length, 0);
  deliver({ type: "starry.device.editions-changed", version: 1 });
  assert.equal(runInNewContext(mailboxScript, environment)[0].type, "starry.device.editions-changed");
  const offer = { type: "starry.role-update.offer", version: 1, requestId: webcrypto.randomUUID() };
  deliver(offer, {});
  deliver(offer, simulatedWindow, "https://another.example");
  assert.equal(runInNewContext(mailboxScript, environment).length, 0);
  deliver(offer);
  assert.equal(runInNewContext(mailboxScript, environment)[0].requestId, offer.requestId);
  for (const action of ["select", "confirm", "retry", "cancel", "more"]) {
    const message = { ...offer, type: `starry.role-update.${action}` };
    deliver(message, {}, "https://another.example");
    deliver(message);
    const commands = runInNewContext(mailboxScript, environment);
    assert.equal(commands.length, 1);
    assert.equal(commands[0].type, message.type);
  }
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
  const page = renderWebPage(api, registrations);
  const frame = page.props.children.find(child => child?.type === "iframe");
  const sent = [];
  const contentWindow = { postMessage: (message, origin) => sent.push({ message, origin }) };
  frame.props.ref.current = { contentWindow };
  frame.props.onLoad();
  assert.equal(sent[0].message.type, "starry.host.connect");
  assert.equal(sent[0].message.host.id, "dsh");
  assert.equal(sent[0].message.host.runtime, "iframe");
  assert.equal(sent[0].message.host.roleProtocol, undefined);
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
  const pageComponent = webPageComponent(api, registrations);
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
  const { api, registrations } = registerClient(loadClient("https://starry.example/library"));
  const page = renderWebPage(api, registrations);
  const frame = page.props.children.find(child => child?.type === "iframe");
  assert.equal(frame.props.src, "https://starry.example/library");
  assert.equal(frame.props.title, "Starry");
  assert.equal(frame.props.referrerPolicy, "no-referrer");
  assert.equal(frame.props.sandbox.includes("allow-top-navigation"), false);
});

test("one overlay iframe survives panel/chat switches and stops retrying only after a matching navigation ack", t => {
  const timers = new Set();
  const api = loadClient("https://starry.example/", new Map(), null, {
    crypto: webcrypto,
    setInterval(callback) { timers.add(callback); return callback; },
    clearInterval(callback) { timers.delete(callback); },
  });
  const { ctx, registrations } = registerClient(api);
  const select = id => ctx.layout.selectPanel(id);
  const panelInfo = project => project(ctx.layout.panelInfo.getSnapshot());
  const overlay = mountWebWindow(api, registrations, panelInfo);
  const unknown = mountWebWindow(api, registrations, panelInfo, ".unknown_frame");
  const page = hookFixture(api);
  t.after(() => { page.dispose(); overlay.dispose(); unknown.dispose(); });
  assert.equal(overlay.seat(), null, "starting in chat does not mount the guest");
  select("starry");
  assert.equal(unknown.seat(), null, "unrecognized host frames never get a portal");
  for (const id of ["starry", "starry-cluster", "starry-square", "starry-me", "starry-profile"]) {
    const anchor = registrations.get(`main:${id}`).renderer();
    assert.equal(anchor.props.className, "starry-web-main-anchor");
    assert.equal(typeof anchor.props.children, "string", "the main fallback is a text-only diagnostic");
    assert.match(anchor.props.children, /DSH 布局版本/);
    assert.equal(findElement(anchor, node => node.type === "iframe" || node.type === "webview"), null);
  }
  function render() {
    const seat = overlay.seat();
    const component = seat.props.children;
    const tree = page.render(component);
    const iframe = findElement(tree, node => node.type === "iframe");
    page.commit();
    return { seat, component, iframe, tree };
  }
  const initial = render();
  assert.equal(initial.seat.props.hidden, false);
  const origin = "https://starry.example";
  const sent = [];
  const child = { postMessage: (message, target) => sent.push({ message, target }) };
  initial.iframe.props.ref.current = { contentWindow: child };
  initial.iframe.props.onLoad();
  const instance = sent[0].message.host.instanceId;
  function navigateMessages() {
    sent.length = 0;
    for (const effect of timers) effect();
    assert.ok(sent.every(item => item.target === origin));
    return sent.flatMap(({ message }) => message.type === "starry.host.navigate" ? [message] : []);
  }
  function retained(next) {
    assert.equal(next.component.type, initial.component.type);
    assert.equal(next.component.key, initial.component.key);
    assert.equal(next.iframe.key, initial.iframe.key);
    assert.equal(next.iframe.props.src, initial.iframe.props.src);
    assert.equal(next.iframe.props.ref, initial.iframe.props.ref);
  }
  select("starry-cluster");
  retained(render());
  const cluster = navigateMessages()[0];
  assert.equal(cluster.path, "/cluster");
  assert.equal(cluster.hostInstance, instance);
  select(null);
  const hidden = render();
  retained(hidden);
  assert.equal(hidden.seat.props.hidden, true);
  assert.equal(hidden.seat.props.inert, "");
  assert.equal(hidden.component.props.active, false);
  assert.deepEqual(navigateMessages(), []);
  select("starry-square");
  const squarePage = render();
  retained(squarePage);
  assert.equal(squarePage.seat.props.hidden, false);
  assert.equal(squarePage.seat.props.inert, undefined);
  const square = navigateMessages()[0];
  assert.equal(square.path, "/square");
  assert.equal(square.hostInstance, instance);
  assert.notEqual(square.requestId, cluster.requestId);
  const ack = { ...square, type: "starry.host.navigated", accepted: true };
  function receive(data, source = child, from = origin) {
    api.listeners.get("message")({ source, origin: from, data });
  }
  receive({ ...ack, hostInstance: "another-document" });
  receive({ ...ack, requestId: cluster.requestId });
  receive({ ...ack, path: "/cluster" });
  receive({ ...ack, accepted: undefined });
  receive(ack, {});
  receive(ack, child, "https://other.example");
  assert.equal(navigateMessages()[0].requestId, square.requestId, "invalid acks do not stop retries");
  receive(ack);
  assert.deepEqual(navigateMessages(), [], "matching ack stops retries");
  select("starry-me");
  retained(render());
  const me = navigateMessages()[0];
  assert.equal(me.path, "/me");
  receive({ ...me, type: "starry.host.navigated", accepted: false });
  assert.deepEqual(navigateMessages(), [], "an explicit refusal also stops retries");
  assert.match(findElement(render().tree, node => node.props?.role === "alert").props.children, /网页未切换/);
});

test("native overlay retains its guest across sidebar and chat switches and rebuilds only on refresh or address change", async t => {
  const origin = "https://starry.example";
  const acquired = [], released = [], bootstraps = [], sent = [];
  const polls = new Set(), guestTimeouts = new Set(), messageListeners = new Set();
  const desktop = { protocolVersion: 1, browser: {
    async acquire(identity) {
      acquired.push(identity);
      return { lease: `overlay-${acquired.length}`, partition: "approved-partition" };
    },
    async release(lease) { released.push(lease); },
    onOpenRequested: () => () => {},
  } };
  const api = loadClient(`${origin}/`, new Map(), desktop, {
    crypto: webcrypto,
    setInterval(callback) { polls.add(callback); return callback; },
    clearInterval(callback) { polls.delete(callback); },
  });
  const { ctx, registrations } = registerClient(api);
  const overlay = mountWebWindow(api, registrations, select => select(ctx.layout.panelInfo.getSnapshot()));
  const page = hookFixture(api);
  let native, element, webview, guest;
  function disposeNative() {
    webview?.props.ref(null);
    native?.dispose();
    webview = null;
  }
  t.after(() => { disposeNative(); page.dispose(); overlay.dispose(); });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  function makeGuest(blankUrl) {
    let url = blankUrl;
    const events = new Map();
    const child = {
      addEventListener: (_name, listener) => messageListeners.add(listener),
      removeEventListener: (_name, listener) => messageListeners.delete(listener),
      postMessage(message, target) { sent.push({ message, target }); },
    };
    return {
      child, events, getURL: () => url,
      async loadURL(destination) { bootstraps.push(destination); url = destination; },
      addEventListener: (name, listener) => events.set(name, listener),
      removeEventListener: name => events.delete(name),
      executeJavaScript: async script => {
        if (!script.includes('"type":"starry.host.navigate"')) return null;
        return runInNewContext(script, {
          window: child, location: { origin: new URL(url).origin },
          setTimeout(callback) { guestTimeouts.add(callback); return callback; },
          clearTimeout(callback) { guestTimeouts.delete(callback); },
        });
      },
    };
  }
  async function render() {
    const seat = overlay.seat();
    const tree = page.render(seat.props.children);
    page.commit();
    const next = tree.props.children.at(-1);
    if (!element || next.type !== element.type || next.key !== element.key) {
      disposeNative();
      native = hookFixture(api);
    }
    element = next;
    let view = native.render(element);
    native.commit();
    await settle();
    if (!webview) {
      view = native.render(element);
      native.commit();
      assert.equal(view.type, "webview");
      guest = makeGuest(view.props.src);
      view.props.ref(guest);
      guest.events.get("dom-ready")(); // Approved lease's about:blank bootstrap.
      guest.events.get("dom-ready")(); // Starry's top-level document is ready.
    }
    webview = view;
    await settle();
    return { seat, tree, key: element.key, url: element.props.url, src: view.props.src,
      lease: view.props.name, partition: view.props.partition };
  }
  const routes = () => sent.filter(({ message }) => message.type === "starry.host.navigate");
  function receive(data, source = guest.child, from = origin) {
    for (const listener of [...messageListeners]) listener({ source, origin: from, data });
  }
  async function poll() {
    for (const callback of polls) callback();
    await settle();
  }
  ctx.layout.selectPanel("starry");
  const initial = await render();
  assert.ok(initial.key, "the native guest has a reconciliation key");
  function retained(next) {
    for (const field of ["key", "url", "src", "lease", "partition"]) {
      assert.equal(next[field], initial[field], `${field} does not change while switching panels`);
    }
    assert.equal(guest.getURL(), `${origin}/`);
    assert.deepEqual(bootstraps, [`${origin}/`]);
    assert.deepEqual(acquired, [`@starry/dsh-plugin:${origin}`]);
    assert.deepEqual(released, []);
  }

  assert.equal(routes().length, 0);
  ctx.layout.selectPanel("starry-cluster");
  retained(await render());
  const [{ message: cluster, target }] = routes();
  const handshake = sent.find(({ message }) => message.type === "starry.host.connect").message;
  assert.equal(target, origin);
  assert.equal(cluster.version, 1);
  assert.equal(cluster.path, "/cluster");
  assert.equal(handshake.host.runtime, "webview");
  assert.equal(cluster.hostInstance, `${initial.lease}-2`);
  assert.equal(cluster.hostInstance, handshake.host.instanceId);
  assert.match(cluster.requestId, /^[\da-f-]{36}$/i);
  const ack = { ...cluster, type: "starry.host.navigated", accepted: true };
  receive({ ...ack, requestId: "stale-request" });
  receive(ack, {});
  receive(ack, guest.child, "https://wrong.example");
  assert.equal(guestTimeouts.size, 1, "wrong request ID, source and origin cannot finish the guest request");
  receive({ ...ack, hostInstance: "stale-document" });
  await settle();
  await poll();
  assert.equal(routes().length, 2, "wrong host instance does not complete navigation");
  receive({ ...ack, path: "/square" });
  await settle();
  await poll();
  assert.equal(routes().length, 3, "wrong path does not complete navigation");
  assert.ok(routes().every(({ message }) => message.requestId === cluster.requestId));
  receive(ack);
  await settle();
  await poll();
  assert.equal(routes().length, 3, "matching ack stops retries");

  ctx.layout.selectPanel(null);
  const hidden = await render();
  retained(hidden);
  assert.equal(hidden.seat.props.hidden, true);
  assert.equal(hidden.seat.props.inert, "");
  await poll();
  ctx.layout.selectPanel("starry-cluster");
  const shown = await render();
  retained(shown);
  assert.equal(shown.seat.props.hidden, false);
  assert.equal(shown.seat.props.inert, undefined);
  await poll();
  assert.equal(routes().length, 3, "chat and returning to the same acknowledged column send no navigation");

  ctx.layout.selectPanel("starry-square");
  retained(await render());
  assert.equal(routes().length, 4);
  const square = routes().at(-1).message;
  assert.equal(square.path, "/square");
  assert.equal(square.hostInstance, cluster.hostInstance);
  assert.notEqual(square.requestId, cluster.requestId);
  ctx.layout.selectPanel(null);
  retained(await render());
  for (const expire of guestTimeouts) { guestTimeouts.delete(expire); expire(); }
  await settle();
  await poll();
  assert.equal(routes().length, 4, "hidden guests do not retry an outstanding route");
  ctx.layout.selectPanel("starry-square");
  retained(await render());
  assert.equal(routes().length, 5);
  assert.equal(routes().at(-1).message.requestId, square.requestId);
  receive({ ...square, type: "starry.host.navigated", accepted: false });
  await settle();
  await poll();
  const refused = await render();
  assert.equal(routes().length, 5, "a matched refusal ends retries without reloading");
  assert.match(findElement(refused.tree, node => node.props?.role === "alert").props.children, /网页未切换/);
  retained(refused);

  findElement(refused.tree, node => node.props?.children === "刷新").props.onClick();
  const refreshed = await render();
  assert.notEqual(refreshed.key, initial.key);
  assert.equal(refreshed.url, `${origin}/square`);
  assert.equal(refreshed.src, "about:blank#overlay-2");
  assert.deepEqual(released, [initial.lease]);
  findElement(refreshed.tree, node => node.props?.children === "刷新").props.onClick();
  const sameUrlRefresh = await render();
  assert.equal(sameUrlRefresh.url, refreshed.url);
  assert.notEqual(sameUrlRefresh.key, refreshed.key, "refresh replaces the lease even when the URL is unchanged");
  assert.equal(sameUrlRefresh.src, "about:blank#overlay-3");
  assert.deepEqual(released, [initial.lease, refreshed.lease]);
  findElement(sameUrlRefresh.tree, node => node.props?.children === "网页地址").props.onClick();
  const edit = await render();
  findElement(edit.tree, node => node.props?.id === "starry-web-url").props.onChange({ target: { value: "https://other.example/" } });
  const draft = await render();
  assert.equal(draft.key, sameUrlRefresh.key, "editing the draft does not replace the guest");
  findElement(draft.tree, node => node.type === "form").props.onSubmit({ preventDefault() {} });
  const reconfigured = await render();
  assert.notEqual(reconfigured.key, sameUrlRefresh.key);
  assert.equal(reconfigured.url, "https://other.example/square");
  assert.equal(reconfigured.src, "about:blank#overlay-4");
  const identity = `@starry/dsh-plugin:${origin}`;
  assert.deepEqual(acquired, [identity, identity, identity, "@starry/dsh-plugin:https://other.example"]);
  assert.deepEqual(bootstraps, [`${origin}/`, `${origin}/square`, `${origin}/square`, "https://other.example/square"]);
  assert.deepEqual(released, [initial.lease, refreshed.lease, sameUrlRefresh.lease]);
  assert.equal(routes().length, 5, "replacement guests open the selected route directly");
  const activePolls = polls.size;
  disposeNative();
  native = null;
  assert.deepEqual(released, [initial.lease, refreshed.lease, sameUrlRefresh.lease, reconfigured.lease]);
  assert.equal(polls.size, activePolls - 1, "unmount stops the native guest's poll");
});

test("default and unsafe stored addresses open the online Starry site", () => {
  for (const address of [undefined,
    "javascript:alert(1)", "https://user:secret@example.com/",
    "https://example.com/?token=secret", "https://example.com/#secret",
  ]) {
    const { api, registrations } = registerClient(loadClient(address));
    const page = renderWebPage(api, registrations);
    const frame = page.props.children.find(child => child?.type === "iframe");
    assert.equal(frame.props.src, "https://dustarry.com/");
  }
});

test("retired URL cache cannot select a destination; explicit V2 settings still work", () => {
  for (const [old, explicit, expected] of [
    ["http://127.0.0.1:6193/", null, "https://dustarry.com/"],
    ["https://custom.example/", null, "https://dustarry.com/"],
    ["https://old.example/", "https://custom.example/", "https://custom.example/"],
    ["http://127.0.0.1:6193/", "http://127.0.0.1:6193/", "http://127.0.0.1:6193/"],
  ]) {
    const initial = new Map([["@starry/dsh-plugin/web-url", old]]);
    const { api, registrations } = registerClient(loadClient(explicit, initial));
    const page = renderWebPage(api, registrations);
    assert.equal(page.props.children.at(-1).props.src, expected);
  }
});

test("three sidebar destinations use real routes and footer selects the registered profile panel", () => {
  for (const base of ["https://dustarry.com/", "http://127.0.0.1:6193/", "https://starry.example/#/"]) {
    const { api, registrations, ctx } = registerClient(loadClient(base));
    for (const [id, label, route] of [
      ["starry-cluster", "星团", "/cluster"], ["starry-square", "广场", "/square"],
      ["starry-me", "我的", "/me"],
    ]) {
      assert.equal(registrations.get(`sidebar.panellist:${id}`).options.label(), label);
      const page = renderWebPage(api, registrations, id);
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
    const profile = renderWebPage(api, registrations, "starry-profile");
    assert.equal(profile.props.children.at(-1).props.src, base + "profile");
  }
});

test("avatar bytes persist, cache hits make no request, account changes and logout invalidate display", () => {
  const storage = new Map();
  const avatar = "data:image/png;base64,aGVsbG8=";
  function mount() {
    const api = loadClient("https://starry.example/", storage);
    const { registrations } = registerClient(api);
    const page = renderWebPage(api, registrations);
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
