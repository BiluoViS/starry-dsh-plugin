import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";

const source = readFileSync(new URL("../client/index.js", import.meta.url), "utf8");
const start = source.indexOf("    function StarryRoleBackdrop(props)");
const end = source.indexOf("    function StarryRoleSection(props)", start);
assert.ok(start >= 0 && end > start);
const timing = Object.fromEntries([...source.matchAll(/var (BACKGROUND_(?:REFRESH|RETRY|TIMEOUT)) = (\d+);/g)]
  .map(([, name, value]) => [name, Number(value)]));

function response(status = 200) {
  return { status, headers: { get: () => '"current-background"' },
    blob: async () => ({ type: "image/webp" }) };
}

function fixture(t, cached = true) {
  const listeners = new Map(), timers = new Map(), revoked = [], calls = [];
  let timerID = 0, urlID = 0, now = 0, image, effect;
  let decode = () => Promise.resolve();
  let respond = (_options, url) => response(url.includes("cache=1") ? (cached ? 200 : 204) : (image ? 304 : 200));
  const document = {
    hidden: false,
    addEventListener: (name, handler) => listeners.set(name, handler),
    removeEventListener: name => listeners.delete(name),
  };
  const window = {
    Image: class { decode() { return decode(); } },
    setTimeout: (handler, delay) => { timers.set(++timerID, { handler, due: now + delay }); return timerID; },
    clearTimeout: id => timers.delete(id),
    addEventListener: (name, handler) => listeners.set(name, handler),
    removeEventListener: name => listeners.delete(name),
  };
  const Backdrop = runInNewContext(source.slice(start, end) + "\nStarryRoleBackdrop;", {
    document, window, AbortController,
    ...timing, BACKGROUND_CHANGED: "background-changed",
    useRoleSummary: () => ({}),
    appearance: () => ({ library: "account:fixture", id: "character" }),
    useBackgroundPreference: () => [true],
    react: {
      useState: () => [image, value => { image = value; }],
      useEffect: callback => { effect = callback; },
    },
    URL: {
      createObjectURL: () => "blob:character-background-" + ++urlID,
      revokeObjectURL: value => revoked.push(value),
    },
    fetch: async (url, options) => {
      calls.push({ url, options });
      return respond(options, url);
    },
    createPortal: child => child,
    reactJsxRuntime: { jsx: (_type, props) => props },
  });
  Backdrop({ sessionId: "role", sessions: {}, frame: {} });
  const dispose = effect();
  t.after(dispose);
  const flush = () => new Promise(setImmediate);
  return {
    document, calls, revoked, timers, listeners, dispose, flush,
    get image() { return image; },
    set respond(value) { respond = value; },
    set decode(value) { decode = value; },
    async emit(name, detail) {
      listeners.get(name)?.({ detail });
      await flush();
    },
    async advance(duration) {
      const until = now + duration;
      await flush();
      while (true) {
        const next = [...timers].filter(([, timer]) => timer.due <= until)
          .sort((a, b) => a[1].due - b[1].due || a[0] - b[0])[0];
        if (!next) break;
        now = next[1].due;
        timers.delete(next[0]);
        next[1].handler();
        await flush();
      }
      now = until;
      await flush();
    },
  };
}

test("mount displays the disk cache before a pending online update", async t => {
  const f = fixture(t);
  f.respond = (_options, url) => url.includes("cache=1") ? response() : new Promise(() => {});
  await f.advance(200);
  assert.ok(f.image?.url);
  assert.ok(f.calls[0].url.endsWith("&cache=1"));
  assert.ok(!f.calls[1].url.includes("cache=1"));
  await f.advance(900000);
  assert.ok(f.image?.url, "a cached display image has no online authorization expiry");
  assert.deepEqual(f.revoked, []);
});

test("an empty disk cache falls through to the authorized download", async t => {
  const f = fixture(t, false);
  await f.advance(200);
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].options.headers, undefined);
  assert.ok(f.image?.url);
});

test("occlusion preserves one mounted image through low-frequency ETag updates", async t => {
  const f = fixture(t);
  await f.advance(200);
  const url = f.image.url;
  f.document.hidden = true;
  await f.emit("visibilitychange");
  await f.advance(900000);
  assert.equal(f.image?.url, url);
  assert.equal(f.calls.length, 5);
  assert.ok(f.calls.slice(1).every(call => call.options.headers["If-None-Match"] === '"current-background"'));
  assert.deepEqual(f.revoked, []);
});

for (const status of [408, 429, 502]) {
  test(`a temporary ${status} retains the background and retries promptly`, async t => {
    const f = fixture(t);
    await f.advance(200);
    const url = f.image.url;
    f.respond = () => response(status);
    await f.emit("focus");
    assert.equal(f.image?.url, url);
    f.respond = () => response(304);
    await f.advance(timing.BACKGROUND_RETRY);
    assert.equal(f.calls.length, 4);
    assert.equal(f.image.url, url);
    assert.deepEqual(f.revoked, []);
  });
}

test("extended network failure retains the image and reconnect immediately revalidates it", async t => {
  const f = fixture(t);
  await f.advance(200);
  const url = f.image.url;
  f.respond = () => { throw new TypeError("offline"); };
  await f.emit("focus");
  await f.advance(3600000);
  assert.equal(f.image?.url, url);
  assert.deepEqual(f.revoked, []);
  f.respond = () => response(304);
  const count = f.calls.length;
  await f.emit("online");
  assert.equal(f.calls.length, count + 1);
  assert.equal(f.image?.url, url);
});

test("visibility, focus and reconnect coalesce while a refresh is pending", async t => {
  const f = fixture(t);
  let complete;
  f.respond = () => new Promise(resolve => { complete = resolve; });
  await f.advance(200);
  await f.emit("focus");
  await f.emit("online");
  f.document.hidden = false;
  await f.emit("visibilitychange");
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].options.signal.aborted, false);
  complete(response());
  await f.flush();
  assert.ok(f.image?.url);
});

test("a slow retry after timeout retains the same mounted image", async t => {
  const f = fixture(t);
  await f.advance(200);
  const url = f.image.url;
  f.respond = ({ signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  await f.advance(timing.BACKGROUND_REFRESH + timing.BACKGROUND_TIMEOUT);
  let complete;
  f.respond = () => new Promise(resolve => { complete = resolve; });
  await f.advance(timing.BACKGROUND_RETRY + 8000);
  assert.equal(f.image?.url, url);
  complete(response(304));
  await f.flush();
  assert.equal(f.image?.url, url);
  assert.deepEqual(f.revoked, []);
});

test("ignored abort cannot block refreshes or publish a late replacement", async t => {
  const f = fixture(t);
  await f.advance(200);
  const url = f.image.url;
  let late;
  f.respond = () => new Promise(resolve => { late = resolve; });
  await f.advance(timing.BACKGROUND_REFRESH + timing.BACKGROUND_TIMEOUT);
  assert.equal(f.calls.at(-1).options.signal.aborted, true);
  f.respond = () => response(304);
  await f.advance(timing.BACKGROUND_RETRY);
  assert.equal(f.calls.length, 4);
  late(response());
  await f.flush();
  assert.equal(f.image?.url, url);
  assert.deepEqual(f.revoked, []);
});

test("stuck body reads also time out without clearing the image", async t => {
  const f = fixture(t);
  await f.advance(200);
  const url = f.image.url;
  let late;
  f.respond = () => ({ ...response(), blob: () => new Promise(resolve => { late = resolve; }) });
  await f.emit("focus");
  await f.advance(timing.BACKGROUND_TIMEOUT);
  f.respond = () => response(304);
  await f.advance(timing.BACKGROUND_RETRY);
  late({ type: "image/webp" });
  await f.flush();
  assert.equal(f.image?.url, url);
  assert.deepEqual(f.revoked, []);
});

for (const status of [401, 403]) {
  test(`an online ${status} does not revoke a previously downloaded display image`, async t => {
    const f = fixture(t);
    await f.advance(200);
    const url = f.image.url;
    f.respond = () => response(status);
    await f.emit("focus");
    await f.advance(900000);
    assert.equal(f.image?.url, url);
    assert.deepEqual(f.revoked, []);
  });
}

for (const status of [204, 404]) {
  test(`a confirmed missing background or session (${status}) clears the image`, async t => {
    const f = fixture(t);
    await f.advance(200);
    const url = f.image.url;
    f.respond = () => response(status);
    await f.emit("focus");
    assert.equal(f.image, null);
    assert.deepEqual(f.revoked, [url]);
  });
}

test("invalid update bytes preserve the old image; a valid replacement releases it", async t => {
  const f = fixture(t);
  await f.advance(200);
  const url = f.image.url;
  f.respond = () => ({ ...response(), blob: async () => ({ type: "text/html" }) });
  await f.emit("focus");
  assert.equal(f.image?.url, url);
  assert.deepEqual(f.revoked, []);
  f.respond = () => response();
  await f.advance(timing.BACKGROUND_RETRY);
  assert.notEqual(f.image?.url, url);
  assert.deepEqual(f.revoked, [url]);
});

test("a failed decoder keeps the old image and releases the unusable replacement", async t => {
  const f = fixture(t);
  await f.advance(200);
  const url = f.image.url;
  f.respond = () => response();
  f.decode = () => Promise.reject(new Error("broken image"));
  await f.emit("focus");
  assert.equal(f.image?.url, url);
  assert.deepEqual(f.revoked, ["blob:character-background-2"]);
});

test("background edits supersede pending replies; logout and unmount clear local display state", async t => {
  const f = fixture(t);
  await f.advance(200);
  const oldURL = f.image.url;
  let complete;
  f.respond = () => new Promise(resolve => { complete = resolve; });
  await f.emit("focus");
  const stale = f.calls.at(-1);
  await f.emit("background-changed", "another-role");
  assert.equal(stale.options.signal.aborted, false);
  f.respond = () => response();
  await f.emit("background-changed", "role");
  assert.equal(stale.options.signal.aborted, true);
  const newURL = f.image.url;
  complete(response());
  await f.flush();
  assert.equal(f.image.url, newURL);
  assert.deepEqual(f.revoked, [oldURL]);
  await f.emit("background-changed", null);
  assert.equal(f.image, null);
  assert.equal(f.timers.size, 0);
  f.dispose();
  assert.equal(f.listeners.size, 0);
});
