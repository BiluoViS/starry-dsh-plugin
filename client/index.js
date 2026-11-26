/**
 * @starry/dsh-plugin — browser half.
 *
 * Registers Starry in the sidebar and renders its webpage in the main panel.
 * Also contributes a card to the settings "Plugin configuration" tab through the
 * official `settings.plugin.item` slot, editing the `starry` settings
 * namespace (`injectRatio`, `baseUrl`, and `apiKey`) that the host side
 * registers and reads. Binding selection belongs exclusively to Starry Gateway.
 * Written as a plain CJS module for DSH's `window.__ModuleLoader__`; no build step.
 *
 * CARD CHROME: the slot's container is a `<ul>` of cards, so the entry MUST
 * render an `<li>` wearing the same disclosure chrome as the cards shipped by
 * `@deepseek-ai/dsh-client-ui-settings-plugins` (header naming the plugin,
 * chevron, body, save/discard footer). Those class names are build-time
 * hashes, so this file injects its own equivalent stylesheet rather than
 * borrowing them, and stays visually aligned through the same design tokens.
 *
 * AVAILABILITY: a namespace the deployment does not serve renders NOTHING
 * (official `PluginCard` returns null when `!available`) instead of leaving a
 * bare sentence loose in the tab.
 *
 * Service contracts (from dsh-client-runtime / dsh-client-ui-settings):
 * - ctx.slots.inject(name, () => ctx.slots.register(options, renderer))
 * - ctx.settingsScope.bind({ namespace }) → { getSnapshot, subscribe, set, unset }
 */
window.__ModuleLoader__.load({
  id: "@starry/dsh-plugin",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    var reactJsxRuntime = require("react/jsx-runtime");
    var react = require("react");
    var createPortal = require("react-dom").createPortal;
    /**
     * The host's own primitives, required across the plugin boundary.
     *
     * Verified reachable from a third-party bundle: the client module loader's
     * synchronous `require` resolves seed words and registered factories, and
     * materializes a registered-but-cold module recursively, so load order needs
     * no sequencing on our side.
     *
     * Borrowing `Input` / `Button` (rather than styling our own) is what keeps
     * this card consistent when the user switches theme or another plugin
     * restyles the shell: the controls ARE the host's controls, sharing its
     * token families, focus rings, and disabled treatment, instead of being a
     * lookalike that drifts on the next release.
     */
    var primitives = require("@deepseek-ai/dsh-client-ui-primitives");
    var Input = primitives.Input;
    var Button = primitives.Button;

    var name = "starry-client";
    /**
     * `connection` and `remote` are required by the settings sub-scope even
     * though this file never touches
     * them: `settingsScope.bind()` resolves the transport through the CALLER's
     * context (`ctx.get("connection")` for the api, `ctx.get("remote")` for the
     * forwarded `settings/document-updated` invalidation). Omitting them makes
     * those lookups fail inside bind, so the scope never reads the Host and the
     * card stays unavailable forever. The official cards inject the same set.
     */
    var inject = ["slots", "layout"];

    var WEB_URL_KEY = "@starry/dsh-plugin/web-url:v2";
    var LEGACY_WEB_URL_KEY = "@starry/dsh-plugin/web-url";
    var DEFAULT_WEB_URL = "https://dustarry.com/";
    var LEGACY_DEFAULT_WEB_URL = "http://127.0.0.1:6193/";
    var PROFILE_CACHE_KEY = "@starry/dsh-plugin/profile";
    var ROLE_PANEL = "starry-character";
    var CONFIG_PANEL = "starry-conversation-config";
    var SKILL_PANEL = "starry-skills";
    var SKILLS_CHANGED = "starry-skills-changed";
    var skillTarget = null;
    var skillTargetListeners = new Set();
    var BACKGROUND_PREF = "@starry/dsh-plugin/background:";
    var ROLE_GROUP_PREF = "@starry/dsh-plugin/role-identity:";
    var ROLE_SOURCE_PREF = "@starry/dsh-plugin/role-source-title:";
    var ROLE_LAST_OPEN = "@starry/dsh-plugin/role-last-open:";
    var DEDICATED_ROLE_WORKSPACE = "starry:dedicated";
    var OLD_ROLE_GROUP_PREF = "@starry/dsh-plugin/role-workspace:";
    var BACKGROUND_CHANGED = "starry-role-background-changed";
    var BACKGROUND_REFRESH = 300000;
    var BACKGROUND_RETRY = 5000;
    var BACKGROUND_TIMEOUT = 10000;
    var profileSnapshot = null;
    var profileListeners = new Set();
    var hostInstanceId = "dsh-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
    var startRoleConversation = null;
    var createRoleConversationFromSession = null;
    var openRoleConversation = null;
    var disconnectRoleAccount = null;
    var cancelRoleConversation = null;
    var conversationRequests = new Map();
    var cancelledConversations = new Set();
    var consentSnapshot = null;
    var consentListeners = new Set();
    var DEVICE_ORIGIN = "https://dustarry.com";
    var DEVICE_API = "https://api.dustarry.com";
    var DEVICE_PREFERENCE_KEY = "@starry/dsh-plugin/remember-device:v1";
    var deviceWork = null;
    var deviceRecord = null;
    var deviceRestoreAttempted = false;
    var deviceRestoreRetryAt = 0;
    var deviceEnrollRetryAt = 0;
    var deviceEnrollmentBlockedAccount = "";
    var MAX_ROLE_ASSETS = 256;

    function deviceAvailable(origin) {
      return origin === DEVICE_ORIGIN && window.location && window.location.protocol === "dsh-app:"
        && window.location.hostname === "app" && Boolean(window.indexedDB && window.crypto && window.crypto.subtle);
    }

    function rememberDeviceEnabled() {
      try { return window.localStorage.getItem(DEVICE_PREFERENCE_KEY) !== "off"; }
      catch (_) { return false; }
    }

    function deviceBytes(value) {
      return window.btoa(String.fromCharCode.apply(null, new Uint8Array(value)))
        .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    }

    function deviceStore(mode, operation) {
      return new Promise(function (resolve, reject) {
        var opening = window.indexedDB.open("starry-dsh-device-v1", 1);
        opening.onupgradeneeded = function () { opening.result.createObjectStore("login"); };
        opening.onerror = function () { reject(opening.error); };
        opening.onsuccess = function () {
          var database = opening.result;
          var transaction = database.transaction("login", mode);
          var request = operation(transaction.objectStore("login"));
          transaction.oncomplete = function () { database.close(); resolve(request.result); };
          transaction.onabort = function () { database.close(); reject(transaction.error); };
        };
      });
    }

    function readDevice() {
      if (!deviceRecord) deviceRecord = deviceStore("readonly", function (store) { return store.get(DEVICE_ORIGIN); })
        .catch(function (error) { deviceRecord = null; throw error; });
      return deviceRecord;
    }

    function writeDevice(value) {
      var written = deviceStore("readwrite", function (store) {
        return value ? store.put(value, DEVICE_ORIGIN) : store.delete(DEVICE_ORIGIN);
      });
      return written.then(function () { deviceRecord = Promise.resolve(value); });
    }

    function clearDeviceFor(account) {
      deviceRestoreAttempted = true;
      var pending = deviceWork || Promise.resolve();
      var next = pending.catch(function () { return null; }).then(async function () {
        var current = await readDevice();
        if (current && (!account || current.accountId === account)) await writeDevice(null);
      }).finally(function () { if (deviceWork === next) deviceWork = null; });
      deviceWork = next;
      return next;
    }

    function publishConsent(value) {
      consentSnapshot = value;
      consentListeners.forEach(function (listener) { listener(value); });
    }

    async function roleOperation(input) {
      var response = await fetch("api/starry.role-operations", {
        method: "POST", credentials: "same-origin", cache: "no-store",
        headers: { "content-type": "application/json" }, body: JSON.stringify(input),
      });
      var result = await response.json().catch(function () { return null; });
      if (!response.ok || !result) throw new Error(result && result.message || "DSH 角色服务不可用，请重试");
      return result;
    }

    async function awaitRoleOperation(input, progress) {
      var requestId = input.requestId;
      var result = await roleOperation(input), deadline = Date.now() + 240000;
      while (result.status === "preparing" || result.status === "authorizing") {
        await progress(result);
        if (Date.now() >= deadline) throw new Error("角色准备超时，可用同一请求重试");
        await new Promise(function (resolve) { window.setTimeout(resolve, 500); });
        result = await roleOperation({ action: "status", requestId: requestId });
      }
      if (result.status === "error" || result.status === "cancelled") {
        var error = new Error(result.message || "角色准备失败");
        error.retryable = result.status !== "cancelled";
        throw error;
      }
      return result;
    }

    function roleChanged(sessionId) {
      window.dispatchEvent(new CustomEvent(SKILLS_CHANGED, { detail: String(sessionId) }));
      signalBackgroundChange(sessionId);
    }

    async function handleConversationRequest(value, send) {
      if (value.type === "starry.conversation.disconnect" && value.version === 1) {
        if (disconnectRoleAccount) {
          try { await disconnectRoleAccount(value); }
          catch (error) { console.warn("Starry account disconnect failed:", error.message); }
        }
        return;
      }
      if (value.type !== "starry.conversation.start" || value.version !== 1
        || typeof value.requestId !== "string" || !/^[a-zA-Z0-9-]{1,128}$/.test(value.requestId)) return;
      if (value.roleProtocol !== 1) {
        await send({ type: "starry.conversation.result", version: 1, requestId: value.requestId,
          ok: false, retryable: false, message: "请更新 Starry 网页后再发起角色对话" });
        return;
      }
      var fingerprint = JSON.stringify(value.role), state = conversationRequests.get(value.requestId);
      try {
        if (!startRoleConversation) throw new Error("DSH 会话服务尚未准备好");
        if (state && state.fingerprint !== fingerprint) throw new Error("同一准备请求不能切换角色");
        if (!state) {
          if (conversationRequests.size >= 64) {
            var victim = Array.from(conversationRequests).find(function (entry) { return entry[1].result; });
            if (!victim) throw new Error("角色准备任务过多，请稍后重试");
            conversationRequests.delete(victim[0]);
          }
          state = { fingerprint: fingerprint, send: send, progress: null, result: null };
          conversationRequests.set(value.requestId, state);
          var current = state;
          current.task = startRoleConversation(value, async function (progress) {
            current.progress = { type: "starry.conversation.progress", version: 1,
              requestId: value.requestId, message: progress.message, status: progress.status };
            if (progress.authorizationUrl) {
              publishConsent({ url: progress.authorizationUrl, origin: new URL(readWebUrl()).origin,
                requestId: value.requestId });
            } else if (progress.status !== "authorizing") publishConsent(null);
            await current.send(current.progress);
          }).then(async function (sessionId) {
            publishConsent(null);
            current.result = { type: "starry.conversation.result", version: 1,
              requestId: value.requestId, sessionId: sessionId, ok: true };
            if (await current.send(current.result) !== false && openRoleConversation) openRoleConversation(sessionId);
          }, async function (error) {
            publishConsent(null);
            current.result = { type: "starry.conversation.result", version: 1,
              requestId: value.requestId, ok: false, retryable: error.retryable !== false, message: error.message || "无法开始对话" };
            await current.send(current.result);
            conversationRequests.delete(value.requestId);
          });
          await current.task;
        } else {
          state.send = send;
          if (state.result) {
            if (await send(state.result) !== false && state.result.ok && openRoleConversation) openRoleConversation(state.result.sessionId);
          } else if (state.progress) await send(state.progress);
        }
      } catch (error) {
        await send({ type: "starry.conversation.result", version: 1,
          requestId: value.requestId, ok: false, retryable: true, message: error.message || "无法开始对话" });
      }
    }

    function hostHandshake(runtime, instanceId) {
      return { type: "starry.host.connect", version: 1,
        host: { id: "dsh", runtime: runtime, instanceId: instanceId, roleProtocol: 1 } };
    }

    function publishProfile(value) {
      profileSnapshot = value;
      profileListeners.forEach(function (listener) { listener(value); });
    }

    function destinationUrl(base, path) {
      var url = new URL(base);
      if (!path) return url.href;
      var target = new URL(path, url.origin);
      if (target.origin !== url.origin) throw new Error("Starry 网页路径无效");
      if (url.hash.startsWith("#/")) url.hash = "#" + target.pathname + target.search + target.hash;
      else {
        url.pathname = target.pathname;
        url.search = target.search;
        url.hash = target.hash;
      }
      return url.href;
    }

    function readProfileCache() {
      try {
        return JSON.parse(window.localStorage.getItem(PROFILE_CACHE_KEY) || "null");
      } catch (error) {
        console.warn("Starry avatar cache unavailable:", error.name);
        return null;
      }
    }

    function validAvatar(value) {
      return typeof value === "string" && value.length <= 1400000
        && /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(value);
    }

    function StarryProfileAction(props) {
      var state = react.useState(profileSnapshot);
      react.useEffect(function () {
        profileListeners.add(state[1]);
        state[1](profileSnapshot);
        return function () { profileListeners.delete(state[1]); };
      }, []);
      var profile = state[0];
      return reactJsxRuntime.jsxs("button", {
        type: "button", className: "starry-profile-action",
        title: "Starry 个人中心", "aria-label": "Starry 个人中心",
        onClick: props.onClick,
        children: [
          profile && validAvatar(profile.avatar)
            ? reactJsxRuntime.jsx("img", { src: profile.avatar, alt: "", width: 28, height: 28 })
            : reactJsxRuntime.jsx(StarryPanelIcon, { size: 24 }),
          props.wide ? reactJsxRuntime.jsx("span", {
            children: profile && profile.username ? profile.username : "个人中心",
          }) : null,
        ],
      });
    }

    function validateWebUrl(value) {
      var url = new URL(value);
      if (!["http:", "https:"].includes(url.protocol)
        || url.username || url.password || url.search
        || (url.hash && !url.hash.startsWith("#/"))) {
        throw new Error("请输入 HTTP 或 HTTPS 网页地址，地址中不要包含凭证或查询参数。");
      }
      return url.href;
    }

    function readWebUrl() {
      try {
        var saved = window.localStorage.getItem(WEB_URL_KEY);
        if (saved) return validateWebUrl(saved);
        var legacy = window.localStorage.getItem(LEGACY_WEB_URL_KEY);
        if (!legacy) return DEFAULT_WEB_URL;
        legacy = validateWebUrl(legacy);
        return legacy === LEGACY_DEFAULT_WEB_URL ? DEFAULT_WEB_URL : legacy;
      } catch (error) {
        console.warn("Starry webpage preference unavailable:", error.name);
        return DEFAULT_WEB_URL;
      }
    }

    // Starry's starry_mark.svg (rasterized at 64px) and assets/dock PNGs.
    // Inline them so DSH's single-file client needs no separate asset server.
    var panelIconPng = {
      brand: "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAAAXNSR0IArs4c6QAAAERlWElmTU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAQKADAAQAAAABAAAAQAAAAABGUUKwAAAKhElEQVR4AeWYe5CWZRmHV6AkxEBFQDkIaGPJQUrELKAGJy1g0uTQjGjZmJNOJKMllqOw2pQ5aaMDVlYjCtYkxOAkmIlEVkKKRtikBIlrEIigYkJSAXVdu9/Nvr37fu93Yvf7w9/M9T2n+zk/z/28uw0N9dW76V7qpk5167ml4/4EUje97RegS92WvqXjAXXuv6HeJ2AoCzCqnotQzQnoy4BfPkyDHnKY2qm6mWpOwHforZqFyxrkiWRKLTqilsqV1u1JhTdgSqUVi9hvJ19q0bm1VC63rqv8UXgW/gu74TLoDtWqGxUPFjBejXpRaV01FSup43GfBCthP7gAsgGugWOgGg2nUrRlvFK5KT8D25hWaeVq7ScUOlxKWO7d0240NMKvYQGoT0EswAXNOQ0NPyZ8DBphGGTpaDJnwAsQ9Q3XgBvVGdpVa2ndl6CU+mBwK2yBTXAHnAPdQc2CmMB1zTkNDT0Iz4MfwUvgKfsSpK+Ip/J82Aa24ZjeDx0iO87TsRR+D/4Jy+AsyNJiMmMBjGfpI2R6Il6FmeDEkxpPQn/kqegw5R396YzidXgCTisxInctFsB4ns6gcB08B+mrMT+vYkeVeUR/DnvA16Ec7cIoFsB4KbnwV8ObcEnC2BNXV/Wm9z+BX4cjyhyJz1dMPkLzypFX6hW4uRzj9rbRGW6GjTCwgs7GYRsTj9C8cjUYw63w9XIrtIed/8jwTuqty929GMcXiDjxfQWMm1eJBmHsqftMJZUOl633cQX8A8LZ9SPeGcrR/Rg56aYCxhdCObKPOG0fIK7THQ5dQWf6FCyFm8DP5KpeiCFUzNMMCg/ChISRA/P9Ludv/DXYOeknCxhfDaVk2/aRXOjLST8PPpGnw0yYD75EnrB/weNwIbhxJWVDK3OsTqJsL/wkw8YBbob4ssswac7yXXfSDxYwbl6ebNO2sxbYCV6bUbk7eVeBJ9U+1kN/KKp3UHIHaHxZEatl5DvYHkXKHaj1H4CjMmy8KpbLPPBrMdKWpWUbi0Ab287SYDJ3Qs+sQvI+BNGHfitTg8h9BDzaGnt83OVjITSMiOW+x3ly8rbhjo1OGU4qlFl+BVyZSE8knpRPnm1oa5t5WkhhY46BL5XtyHtz7BqmU+i9yfq2XkK+u98N8uSuxcD3E78TPF1qNsRAXIzkgtyiAdL222BdbW3LNvPk1dgCnYoYrSM/+vUTOleuZlrdyfDuz08XFEm7ezEBO/bo+Um7CmIgfjjpuCJtmTbaRp5tpE8RWZn6FblZk3PD9kC0aZ+5Oiaj9CLybGBkRlmxrNsLdaJjJ+PVirT9SKQtSy6a+fqJcjUVwyznrD+LPl4jrqOvWA9SY1uFtTzKsZuPEvcExUDckVByd7TRVjvrxtUhWlKe0k0pKz/Y/GCKfu9NlZed9H65CJXKI+2uOrEp4AAdzAYIGTfPMm1cEOtYt1Ktp0LyBC8nHZN/k3jfShvUXgf0DJxvogz1w2YiNMIq8GjHBE8g/gvwvoaMPwyWxQJZx/ybQUdpm+XIK3B2wXA2YUzecFYh/7AFvWhpHPgdvwD8wvOVSHaajjtRdVpL0Pw7rBB3YdL2ybRt24d92edYcAxJnVxIXE2YrLsiaVRJXA86HC4AV3ARrIVdkOygVNxj7VF3V5OTJ9msofxapo22pdpLlrswjukUUI2QLLdN/UMb+W2sk+hfwLfUyQ6CE8F0Xyglvxt0NDtgOzTBX0C/IX+D16ESeY8HgmOQU2EQeE36gOM6EpR9T4MnYWEhTtAsr9RYOABfhK3geAy3duInKRekSzKjyriduQMqwpZUdb+2oVPM0uNkummbYQ24EKHniIwBN2Y6VDW35BW4lUYWg8etliswlPppeS0quQJek2vBTZsAXoPksf8taU93u0oHNA6uAI+eO5AeSHJQxh8GlfQDES/XCdrXEOgGC+AgJPu5j3RVu029Q7KD30Fv6AqfhYFQjnyyJsJcWAX7wAF6H73Dvs0rIeTOm2eZNtpax3zbmAS2mdR4Ei+CtoHv/MVQs3QwTTA50dJO4j9NpMuNnoGh93cvTIGY4AbiIR2mk7BMG4+3dayblg5wCcSkI3yavMEFY69F1XonNdfB9akWHiO9MZVXKuln7PPgIN1NJxYDNh5K5rtQK0A763YG1QmuhN0QbRhq/y2wXJZCTZpLbQeQ1tfIsMN+6YKctE4zOVh3Na6D+T51EjaWaWNaJ/ZBUB8DPXrYRfgb8mLXiTY/d780ktKQVLpo8mxK3I0TMiz8LvB5uyGjLCvrLDJjMg7YCXikPQkxgRHET0+kVxHXZgyoM8GFCPsIm8jzwywtneMlqczjSd+Tyiua9Hm7v2hpi1N8ifJSd+wobDaDA3YR5kH8VTenkG+Zzk3eAu/1+0CNhrgGMWlDX5hb4EhIyydvB6SfvmvI+zt4tXM1ilI7GZ9j9YmCzadzbCzyDxLbchGcTFJOOCZ1KfGB4L/dXFRfjtUQ5RH6T827ID05sg5pDrFFh1It/mAa6fAvLmifRHmb6O3k2OGgNiX/n/EMSU9BsRX1aNrOA+BJSKsvGfeBx1/1huvANmPCEb5G3p3QE9RxLUGbXxfQT+33wBFge44z2onQxfg+xHcH0VY9QlTD9I61WrTExhIchNvSBaQHwIuQdT+T5u8i4SlaCf+BGGCEtjEHkgs4nLT59pGWi53c/Sj/OJE3wHaXQQ8oquWUaPiDohatBfcSdeDhpS3xufohZA3Q8l5wMTwEe8G+khwgvQomg89ZlvqT6fWyr5D2r4LtZ2kGmZ6ukl+G8cy5uzdCOC2ibeQOuqLJxepOOjkwj+0E8I1eD7abnHDEm8ifB/qCcmQfMdlTiHv0L8yp6PXQf5RUNyy2QgxsC/FvwjlwPGTJ+2bZSJgK18MSeAGKTdj2t8FC8NkNFfMpUZ4OPQ2OcW66ICNd7uI2O5EsZ+Sg98HL4CKJxy7r/sYCJkOP9x/hu3AmuHDqZLgBNsFYKFcDMHSRPYWHXZ4EV3UHJCdRSXwvddfCPXAR+LWXlLvtgiTbPC5pkBMfR9kueAjyrmlOE61FsROtOa2xLkR9ESaDn5J+HepFvf8e7/3g+7wbdoIfG7+HZ+GvoE2ePEHeT+VzV2oBXLQvQyP4lM2EkE6zVH9h2+7hGHq4Cj5coidPSJyAp0rY+px55F+BT6Zs+5Ielcqra/JUel8JTm41TIEsB7e4YKPdIkjLq3g5/Bn+DQsgTgzRQ/oKsbsPpTowUur+jWAsTkx/4FVZDr7JJ4GaBXECvtqc0/KXnafnUdgD3vVi3xY60G/AW+B11G4oFPuGoKitKjJOVdc3ZO1smOkLpoF3W0eor/g83ARKzx/aWIi4EJ8D/Ynte7w9BT53aYUfchGVPusARNq8dpPOUy9+aQ09DKdunADj1UrH6PPaIepKL1PhD+Dg98FdMBIqlXfcXRRflmrVh4od6gQ90jeCA2+Cc6EzVKPtVPLjqlbVcpWr7ltPP7bq2i0VfQqfrrGNmqrrOKrVbCo+UW3lQj2dXV1VywLUOnknrnevZQw1L15dO2f066Au9zdWrt4LkPW+x9g6JHzbL0CHrHJOJ0dTJnXT/wArazIvsIqH6wAAAABJRU5ErkJggg==",
      home: "iVBORw0KGgoAAAANSUhEUgAAABgAAAAYCAYAAADgdz34AAAAAXNSR0IArs4c6QAAAW9JREFUSA3dVW2VAjEMrAQknIRzAA7AwZ0DcLA4OAlIQAISTgISkDDstLN5/aRd7t/1PV7bkMwk2TRxbnAB+ACw028zaNZXE+AN5bqQtI/Q0JDHV+HeARwBbPUj+EP/nRsQbTGAkwAIMtU05QCJuOjAvqaXyAB8zh4u6eDeTQGAbxGQqJ02AOfgjA/9K2EeuMy2U2R/Skwi8B8Ab1dI9t0CiYQ+vIT1DxcALA5+v40DQK+5uvke5SSwMCcS8GPeRoxlOOTIXFW/jGQtAZ25DjoTHG9FwJLNgWq6rahM1w4ZmnJ4jMU1XcmKqEzXDjGSc0wdV/KKa7o1GaFMbof/SMCHkrSMWrR6VEWZm64dyhQVLaMFlpn6q+GqAz5qSrlMbWX0obGF+4e2DwWDXQ747l0tnLAhxXrWZBzy7hWxZgqx7qan0Cnk4tA4RAN+GfS9nTZL4yydFUk8a8W3avMj1rdpc79ymCtgGe5rdo7bovKed24hapcJTLUAAAAASUVORK5CYII=",
      square: "iVBORw0KGgoAAAANSUhEUgAAABkAAAAYCAYAAAAPtVbGAAAAAXNSR0IArs4c6QAAAZVJREFUSA21VQFxAjEQjIQ6KBJwQB20DqgDcAAOKqESkIAEJCABCdts2IO7NvkmT/szP/lL7nYvl/tNSgMPgCcAewAHAEcA64HwPlcBA8BJ75nEfdEdXgBeiA5g0+HedlE5Nq4cLIm9zJqP2bXxk8k0GQAsc40NiGMN5Le5ixIhWSwjgEUuAx0Ivmpm0rEAYCuiY3BXeUiwCAszDUd07T7tguR/2o5W7pIngDdtbzkz8WoYgA/iGsm7SJ6r3jMnAdxxgzETsBYWcIMhbycdlI/Js9KZ0i+0bMANRkpJncYKUjrsv9nWsuXc93jzC/PeqEmHuuRiwTZKHSg15YBzUq+KL7+Bxw2ZhAWhUatqjaGdaikMB4YGLG+4nexdxpSSs9k26ixWGX4nijXVws7G40bGawYE5cPRtKh5+AHMMpjaifkokCTsmkktk7COdZcRPTrmUpQyFhynXbtHgX28GuN0m3P1/x8VJpN2Y/dJ+2a7pdX+cDIf7xMR+ZuRfzsPfvS1bmRckJmQljqL3TJKQH9euz+68Qu0wKaspA+O7AAAAABJRU5ErkJggg==",
      profile: "iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAYAAABXAvmHAAAAAXNSR0IArs4c6QAABDlJREFUaAXFWo1Z3TAMfCOwAR2hG5QNYIN2g7IBbEA3oBswAiMwAiMwgppLpEa+yI5e4pfn73ufncQ/d9JZcgKnU8ciIt9E5EFEfonIk/v91vt3InLTccl9UwGMAnsVkc8BcLZ8iMiLiHzfh2DjaLX0s4h8ZRE3+oH4z41QzhumFv/TAANCsC48AgubjNB+02e14ZclolKJLI6FAfRHxhxqhHslGc33Dg9n5kr3GRaNrI6FUqBrC6kUseF5/+D6oTYufV+tBaC+YPJdwBmAEoEXuTxz3/S1goeefYG2LxYGlQh7YxuJYMM9pdnv6Kgk2HCPZ00ZaP4Q8Aay4v1cztAs6mVzKPgGCUirLd9Ag6824TVqxeND7UsTh8Zms/464+ZsfR5q/jFMqO/CmZWt73hMeg/RlDeHsO1D+Xv5VK/I+nGncOTlbwbGXXqBsmHXRNWDInmh3Auks88eC/aeA9p3+v4q5if54OSIzkf9cvH9dDrR8X2WEcnHET2smdpzekQ3UFN+0qxnN69WF5KoXFCSfRu7kbaMAMJW5scHL5xhMuPQxyeoVMKkaDTtVWJlBNope9Ij3oeZQBkd6pbEy78vqajHajEPROfw1fOPiOCdOCqrb1MUNFL6N1uQ526wsyMCcG8VCL4mEHIvhyagwOPVdQy0r8nrtzUCwBcCUR166UDPTCh8CdGxnmxKcmsE8NHJCr9IFEAC8CAyWlBEHm0SrXksSHriaK/uNQ8ebb/G+Ixcap9DfD/cw4t39B2oSEL66cSPhUEgUXxS8aUpUQZt17SJp2xM7h9D02DVv361oA0Ai9OqLsBe5OEYWxA3gGs1hfyPsT+xwmKjWynreRAA2AQwdI4CA+bAfjlr03pSQwTycp9zh05sIO9tkGoeZyOTVipeY7yOtY+8WDg91tbnmnDOCiCLzcx4hiteq0HMyKhnT5K2oNGzo8OluVGwmfTvFyX3rGZijFXi/lyzS+MeD7cpBM/ysY7EcNUL9BLkXbs5yhgWrglbPX8Qy2aWpL6eANpLFzOq5LVq3yfAujqIKYDMbz1uQdozmBynS/xgfSu3bsjm5rAf/ZfxuvVtBdoLIzh7ZjUR+G9t+p7aI2zy8WSpfQNldWBJJK4iKuHazKw18gR+vhRjbP5sTScEzJsP72RhDI5IIMHVSnP/rJFQ8F6O69LhSYPTZSEn9QJbHYTyluJFp9CM7O1LsW4wpH5rmIXPNJis0CGOCHpG2XVcUIP4DQsS28EbrcATmBiWn1O5dd5Ya/QDWF/2gzc8urF5ASwGImGotbG1Wi0Or9Xm3RUEFus2NA8iAAEy+DeD8Kit4/G1D6D98cNbHRt3/18nF+jdDfVGtHk9ELQBBsQiC0d9sd/6Wt3hXjQdkQxABmzX8AQ8chzwBZMp9CESwYIAVHulhEfwDN4D6C5HjQhPl3uq+dtLA/0H0VcBD7mXNGEAAAAASUVORK5CYII=",
    };

    function panelIcon(name) {
      var mask = "url(data:image/png;base64," + panelIconPng[name] + ") center / contain no-repeat";
      return function StarryPanelIcon(props) {
        var size = props.size || 18;
        return reactJsxRuntime.jsx("span", {
          "aria-hidden": true,
          style: {
            display: "inline-block", width: size, height: size, flexShrink: 0,
            backgroundColor: "currentColor", mask: mask,
          },
        });
      };
    }

    var StarryPanelIcon = panelIcon("brand");

    // Desktop's supported guest lease makes Starry a top-level document. OAuth
    // redirects then remain in the same guest and storage partition.
    function StarryNativePage(props) {
      var guestRef = react.useRef(null);
      var guestEvents = react.useRef(null);
      var guestDocument = react.useRef(0);
      var active = react.useRef(true);
      active.current = props.active !== false;
      var leaseState = react.useState(null);
      var lease = leaseState[0];
      var desktop = window.dshDesktop.browser;
      react.useEffect(function () {
        var disposed = false, acquired = null, unsubscribe = null, timer = null;
        var polling = false, requestedAvatar = null;
        var origin = new URL(props.url).origin;
        var loginEnabled = props.deviceControl && deviceAvailable(origin);
        var websiteAccount = "", websiteDevice = null, restoreAttempt = null;
        function report(error) {
          if (!disposed) props.onError("Starry 网页加载失败：" + error.message);
        }
        function request(message, responseType, timeoutMs) {
          var guest = guestRef.current;
          if (!guest || new URL(guest.getURL()).origin !== origin) return Promise.resolve(null);
          // This script reads only our display protocol, never DOM account
          // storage. Each navigation rechecks the origin inside the guest.
          var script = "(function(){if(location.origin!==" + JSON.stringify(origin)
            + ")return null;"
            // Preserve late thumbnail replies until the next bounded read.
            + "var box=window.__starryPresentationReplies;"
            + "if(!box){box=window.__starryPresentationReplies={avatar:null};"
            + "window.addEventListener('message',function(event){"
            + "if(event.source!==window||event.origin!==location.origin||!event.data||event.data.version!==1)return;"
            + "if(event.data.type==='starry.avatar'&&typeof event.data.accountId==='string'"
            + "&&typeof event.data.avatarKey==='string'&&typeof event.data.avatar==='string'&&event.data.avatar.length<=1400000)"
            + "box.avatar={type:'starry.avatar',version:1,accountId:event.data.accountId,avatarKey:event.data.avatarKey,avatar:event.data.avatar};"
            + "if(event.data.type==='starry.profile'&&box.avatar&&"
            + "(box.avatar.accountId!==event.data.accountId||box.avatar.avatarKey!==event.data.avatarKey))box.avatar=null;});}"
            + "window.postMessage(" + JSON.stringify(hostHandshake("webview", acquired ? acquired.lease : hostInstanceId))
            + ",location.origin);"
            + "if(" + JSON.stringify(responseType) + "==='starry.avatar'&&box.avatar&&"
            + "box.avatar.accountId===" + JSON.stringify(message.accountId || "")
            + "&&box.avatar.avatarKey===" + JSON.stringify(message.avatarKey || "")
            + "){var saved=box.avatar;box.avatar=null;return saved;}"
            + "return new Promise(function(resolve){"
            + "var timeout=setTimeout(function(){window.removeEventListener('message',receive);resolve(null)},"
            + (timeoutMs || 1500) + ");"
            + "function receive(event){if(event.source!==window||event.origin!==location.origin"
            + "||!event.data||event.data.version!==1||event.data.type!=="
            + JSON.stringify(responseType) + "||(" + JSON.stringify(message.requestId || "") + "&&event.data.requestId!=="
            + JSON.stringify(message.requestId || "") + "))return;"
            + "clearTimeout(timeout);window.removeEventListener('message',receive);resolve(event.data)}"
            + "window.addEventListener('message',receive);window.postMessage("
            + JSON.stringify(message) + ",location.origin)})})()";
          return guest.executeJavaScript(script);
        }
        function deviceRequest(action, payload, timeout) {
          var id = window.crypto.randomUUID();
          return request(Object.assign({ type: "starry.device." + action, version: 1, requestId: id }, payload),
            "starry.device." + action + ".result", timeout);
        }
        function reportDevice() {
          if (!disposed && props.onDeviceState)
            props.onDeviceState(loginEnabled ? (rememberDeviceEnabled() ? "enabled" : "disabled") : "");
        }
        reportDevice();
        async function inspectDevice() {
          if (!loginEnabled || deviceWork || !rememberDeviceEnabled()) return;
          var current = await readDevice();
          if (disposed || !active.current || deviceWork || !rememberDeviceEnabled()) return;
          if (current && (current.expiresAt <= Date.now() ||
              (websiteAccount && current.accountId !== websiteAccount))) {
            if (current.expiresAt <= Date.now() && current.accountId === websiteAccount)
              deviceEnrollmentBlockedAccount = websiteAccount;
            await clearDeviceFor(current.accountId);
            current = null;
          }
          websiteDevice = current;
          if (websiteAccount) {
            if (!current) enrollDevice();
            return;
          }
          var guest = guestRef.current, documentId = guestDocument.current;
          if (!current || deviceRestoreAttempted || deviceWork || !rememberDeviceEnabled()
            || Date.now() < deviceRestoreRetryAt
            || (restoreAttempt && restoreAttempt.guest === guest && restoreAttempt.documentId === documentId)) return;
          deviceRestoreRetryAt = Date.now() + 5000;
          deviceWork = (async function () {
            var probe = await deviceRequest("probe");
            if (!probe || disposed || !active.current || guestRef.current !== guest
              || guestDocument.current !== documentId || deviceRestoreAttempted ||
              !rememberDeviceEnabled() || probe.status === "pending") return;
            if (probe.status === "signed-in") {
              deviceRestoreAttempted = true;
              if (probe.accountId !== current.accountId) await writeDevice(null);
              return;
            }
            if (probe.status !== "anonymous" || !/^[A-Za-z0-9_-]{43}$/.test(probe.challenge)) return;
            var signedAt = Date.now();
            var text = ["starry.dsh.restore.v1", origin, DEVICE_API, current.keyId, probe.challenge, signedAt].join("\n");
            var signature = await window.crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" },
              current.privateKey, new TextEncoder().encode(text));
            if (disposed || !active.current || guestRef.current !== guest
              || guestDocument.current !== documentId || deviceRestoreAttempted || !rememberDeviceEnabled()) return;
            // The guest consumes its verifier once, including unavailable replies.
            // Retry requires a new guest document; focus/poll must not reissue sessions.
            restoreAttempt = { guest: guest, documentId: documentId };
            var result = await deviceRequest("restore", {
              keyId: current.keyId, probeId: probe.requestId, signedAt: signedAt, signature: deviceBytes(signature),
            }, 10500);
            if (result && (result.status === "restored" || result.status === "revoked")) {
              deviceRestoreAttempted = true;
              if (result.status === "revoked") await writeDevice(null);
            }
          })();
          var work = deviceWork;
          try { await work; }
          finally { if (deviceWork === work) deviceWork = null; }
        }
        function enrollDevice() {
          var account = websiteAccount;
          var guest = guestRef.current, documentId = guestDocument.current;
          function canEnroll() {
            return !disposed && active.current && account && account === websiteAccount &&
              account !== deviceEnrollmentBlockedAccount && guestRef.current === guest &&
              guestDocument.current === documentId && rememberDeviceEnabled();
          }
          if (deviceWork || websiteDevice || Date.now() < deviceEnrollRetryAt || !canEnroll()) return;
          deviceEnrollRetryAt = Date.now() + 30000;
          var work = (async function () {
            var pair = await window.crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
            var rawKey = await window.crypto.subtle.exportKey("raw", pair.publicKey);
            var keyId = deviceBytes(await window.crypto.subtle.digest("SHA-256", rawKey));
            if (!canEnroll()) return;
            var result = await deviceRequest("enroll", { publicKey: deviceBytes(rawKey) }, 10500);
            if (!canEnroll()) return;
            if (!result || !result.ok || result.accountId !== account || result.keyId !== keyId ||
                !Number.isSafeInteger(result.expiresAt) || result.expiresAt <= Date.now()) {
              throw new Error("未能记住此设备，请确认已登录后重试。");
            }
            websiteDevice = { keyId: keyId, privateKey: pair.privateKey, accountId: account, expiresAt: result.expiresAt };
            await writeDevice(websiteDevice);
            deviceRestoreAttempted = true;
            deviceEnrollRetryAt = 0;
          })();
          deviceWork = work;
          void work.catch(function (error) {
            websiteDevice = null;
            if (!disposed) console.warn("Starry device enrollment unavailable:", error.name);
          }).finally(function () {
            if (deviceWork === work) deviceWork = null;
            reportDevice();
          });
        }
        if (loginEnabled) props.deviceControl.current = function () {
          try {
            if (rememberDeviceEnabled()) {
              window.localStorage.setItem(DEVICE_PREFERENCE_KEY, "off");
              websiteDevice = null;
              void clearDeviceFor().catch(report);
            } else {
              window.localStorage.setItem(DEVICE_PREFERENCE_KEY, "on");
              deviceEnrollRetryAt = 0;
              if (deviceEnrollmentBlockedAccount === websiteAccount) deviceEnrollmentBlockedAccount = "";
              void inspectDevice().catch(report);
            }
            reportDevice();
          } catch (error) { report(error); }
        };
        async function poll() {
          if (disposed || polling || !active.current) return;
          polling = true;
          try {
            var guest = guestRef.current;
            if (guest && new URL(guest.getURL()).origin === origin) {
              var roleScript = "(function(){if(location.origin!==" + JSON.stringify(origin) + ")return null;"
                + "if(!window.__starryConversationMailbox){var box=window.__starryConversationMailbox={pending:[]};"
                + "window.addEventListener('message',function(e){if(e.source!==window||e.origin!==location.origin"
                + "||!e.data||e.data.version!==1||!['starry.conversation.start','starry.conversation.disconnect','starry.device.clear'].includes(e.data.type))return;"
                + "if(JSON.stringify(e.data).length<=150000&&box.pending.length<8)box.pending.push(e.data);});}"
                + "return window.__starryConversationMailbox.pending.splice(0,8);})()";
              var intent = await guest.executeJavaScript(roleScript);
              if (Array.isArray(intent) && !disposed) intent.forEach(function (value) {
                if (value.type === "starry.device.clear") {
                  if (loginEnabled && /^[0-9]+$/.test(value.accountId)) {
                    deviceEnrollmentBlockedAccount = value.accountId;
                    void clearDeviceFor(value.accountId).then(function () {
                      if (disposed || new URL(guest.getURL()).origin !== origin) return;
                      return guest.executeJavaScript("if(location.origin===" + JSON.stringify(origin)
                        + ")window.postMessage(" + JSON.stringify({ type: "starry.device.cleared", version: 1,
                          accountId: value.accountId }) + ",location.origin)");
                    }).catch(report);
                  }
                  return;
                }
                void handleConversationRequest(value, function (reply) {
                if (!disposed && new URL(guest.getURL()).origin === origin) {
                  return guest.executeJavaScript("if(location.origin===" + JSON.stringify(origin)
                    + ")window.postMessage(" + JSON.stringify(reply) + ",location.origin)")
                    .catch(report);
                }
                return false;
                }).catch(report);
              });
            }
            var value = await request({ type: "starry.profile.connect", version: 1 }, "starry.profile");
            if (disposed || !value || typeof value.accountId !== "string"
              || typeof value.avatarKey !== "string" || typeof value.username !== "string") return;
            websiteAccount = value.accountId;
            if (!websiteAccount) deviceEnrollmentBlockedAccount = "";
            reportDevice();
            if (loginEnabled) void inspectDevice().catch(function (error) {
              if (!disposed) console.warn("Starry device login unavailable:", error.name);
            });
            if (!value.accountId) {
              publishProfile(null);
              window.localStorage.removeItem(PROFILE_CACHE_KEY);
              requestedAvatar = null;
              return;
            }
            var cached = readProfileCache();
            var match = cached && cached.origin === origin && cached.accountId === value.accountId
              && cached.avatarKey === value.avatarKey && validAvatar(cached.avatar);
            var profile = { origin: origin, accountId: value.accountId,
              avatarKey: value.avatarKey, username: value.username, avatar: match ? cached.avatar : null };
            publishProfile(profile);
            var key = value.accountId + ":" + value.avatarKey;
            if (match || !value.avatarKey || requestedAvatar === key) return;
            requestedAvatar = key;
            var avatar = await request({ type: "starry.avatar.request", version: 1,
              accountId: value.accountId, avatarKey: value.avatarKey }, "starry.avatar");
            if (!avatar || !validAvatar(avatar.avatar)) requestedAvatar = null;
            if (disposed || !avatar || avatar.accountId !== value.accountId
              || avatar.avatarKey !== value.avatarKey || !validAvatar(avatar.avatar)) return;
            var latest = await request({ type: "starry.profile.connect", version: 1 }, "starry.profile");
            if (disposed || !latest || latest.accountId !== value.accountId
              || latest.avatarKey !== value.avatarKey) {
              requestedAvatar = null;
              return;
            }
            profile.avatar = avatar.avatar;
            publishProfile(profile);
            window.localStorage.setItem(PROFILE_CACHE_KEY, JSON.stringify(profile));
          } catch (error) {
            requestedAvatar = null;
            console.warn("Starry guest profile unavailable:", error.name);
          } finally { polling = false; }
        }
        desktop.acquire("@starry/dsh-plugin:" + origin).then(function (value) {
          acquired = value;
          if (disposed) return desktop.release(value.lease);
          if (props.readOnly) {
            leaseState[1](value);
            return;
          }
          unsubscribe = desktop.onOpenRequested(value.lease, function (url) {
            var target = new URL(url);
            if (["http:", "https:"].includes(target.protocol) && !target.username && !target.password) {
              publishConsent({ url: target.href, origin: origin });
            }
          });
          leaseState[1](value);
          timer = window.setInterval(function () { void poll(); }, 2000);
        }).catch(report);
        return function () {
          disposed = true;
          if (loginEnabled) props.deviceControl.current = null;
          if (timer !== null) window.clearInterval(timer);
          if (unsubscribe) unsubscribe();
          if (acquired) desktop.release(acquired.lease).catch(function (error) {
            console.warn("Starry guest release failed:", error.name);
          });
        };
      }, [props.url]);
      // Bind during the DOM commit, before the bootstrap document can emit
      // dom-ready; a passive effect can miss that first event on a warm host.
      function bindGuest(guest) {
        var previous = guestEvents.current;
        if (previous) {
          previous.guest.removeEventListener("dom-ready", previous.ready);
          previous.guest.removeEventListener("did-fail-load", previous.failed);
          guestEvents.current = null;
        }
        guestRef.current = guest;
        if (!guest || !lease) return;
        function ready() {
          guestDocument.current++;
          if (guest.getURL() === "about:blank#" + lease.lease) {
            guest.loadURL(props.url).catch(function (error) {
              props.onError("Starry 网页加载失败：" + error.message);
            });
          }
        }
        function failed(event) {
          if (event.isMainFrame && event.errorCode !== -3) {
            props.onError("Starry 网页加载失败：" + event.errorDescription);
          }
        }
        guest.addEventListener("dom-ready", ready);
        guest.addEventListener("did-fail-load", failed);
        guestEvents.current = { guest: guest, ready: ready, failed: failed };
      }
      return lease ? reactJsxRuntime.jsx("webview", {
        ref: bindGuest, src: "about:blank#" + lease.lease, partition: lease.partition,
        ...(props.readOnly ? {} : { allowpopups: "" }),
        ...(props.hidden ? { hidden: true, style: { display: "none" } } : {}),
        "data-sidebar-browser-frame": "webview", name: lease.lease,
        title: props.label || "Starry",
      }) : props.hidden ? null : reactJsxRuntime.jsx("p", { role: "status", children: "正在打开 Starry…" });
    }

    /** A second approved lease shares site storage while keeping the role page alive. */
    function StarryConsentGuest(props) {
      var guestRef = react.useRef(null);
      var events = react.useRef(null);
      var state = react.useState(null), lease = state[0];
      var desktop = window.dshDesktop.browser;
      react.useEffect(function () {
        var disposed = false, acquired = null, unsubscribe = null;
        desktop.acquire("@starry/dsh-plugin:" + props.origin).then(function (value) {
          acquired = value;
          if (disposed) return desktop.release(value.lease);
          unsubscribe = desktop.onOpenRequested(value.lease, function (url) {
            var target = new URL(url);
            if (["http:", "https:"].includes(target.protocol) && !target.username && !target.password && guestRef.current) {
              guestRef.current.loadURL(target.href).catch(props.onError);
            }
          });
          state[1](value);
        }).catch(props.onError);
        return function () {
          disposed = true;
          if (unsubscribe) unsubscribe();
          if (acquired) desktop.release(acquired.lease).catch(props.onError);
        };
      }, [props.origin]);
      function bind(guest) {
        if (events.current) events.current.guest.removeEventListener("dom-ready", events.current.ready);
        guestRef.current = guest;
        if (!guest || !lease) { events.current = null; return; }
        function ready() {
          if (guest.getURL() === "about:blank#" + lease.lease) guest.loadURL(props.url).catch(props.onError);
        }
        guest.addEventListener("dom-ready", ready);
        events.current = { guest: guest, ready: ready };
      }
      return lease ? reactJsxRuntime.jsx("webview", {
        ref: bind, src: "about:blank#" + lease.lease, partition: lease.partition,
        allowpopups: "", name: lease.lease, title: "Starry 插件授权",
      }) : reactJsxRuntime.jsx("p", { role: "status", children: "正在打开授权页…" });
    }

    function StarryConsent(props) {
      var opened = react.useRef(null);
      react.useEffect(function () {
        return function () { if (opened.current && !opened.current.closed) opened.current.close(); };
      }, []);
      var native = window.dshDesktop && window.dshDesktop.browser;
      return reactJsxRuntime.jsx("div", { className: "starry-consent-overlay",
        children: reactJsxRuntime.jsxs("section", { className: "starry-consent-dialog",
          role: "dialog", "aria-modal": true, "aria-label": "Starry 插件授权",
          children: [
            reactJsxRuntime.jsxs("header", { children: [
              reactJsxRuntime.jsx("strong", { children: "Starry 插件授权" }),
              reactJsxRuntime.jsx("button", { type: "button", onClick: props.onClose, children: "关闭" }),
            ] }),
            native ? reactJsxRuntime.jsx(StarryConsentGuest, props) : reactJsxRuntime.jsxs("div", { children: [
              reactJsxRuntime.jsx("p", { children: "批准后将继续准备当前角色。" }),
              reactJsxRuntime.jsx("button", { type: "button", onClick: function () {
                opened.current = window.open(props.url, "starry-dsh-consent");
                if (!opened.current) props.onError(new Error("授权窗口被拦截，请允许弹窗后重试"));
              }, children: "打开 Starry 授权页" }),
            ] }),
          ],
        }),
      });
    }

    function StarryWebPage(props) {
      props = props || {};
      var urlState = react.useState(readWebUrl);
      var url = urlState[0], setUrl = urlState[1];
      var draftState = react.useState(url);
      var draft = draftState[0], setDraft = draftState[1];
      var editState = react.useState(false);
      var editing = editState[0], setEditing = editState[1];
      var errorState = react.useState("");
      var error = errorState[0], setError = errorState[1];
      var reloadState = react.useState(0);
      var revision = reloadState[0], setRevision = reloadState[1];
      var frameRef = react.useRef(null);
      var active = react.useRef(true);
      active.current = props.active !== false;
      var deviceControl = react.useRef(null);
      var deviceState = react.useState("");
      var offlineAvailable = react.useState(false);
      var offlinePreview = react.useState("");
      var consentState = react.useState(consentSnapshot);
      react.useEffect(function () {
        consentListeners.add(consentState[1]);
        consentState[1](consentSnapshot);
        return function () { consentListeners.delete(consentState[1]); };
      }, []);
      var pageUrl = destinationUrl(url, props.path);
      var nativePage = window.dshDesktop && window.dshDesktop.protocolVersion === 1 && window.dshDesktop.browser;
      var canUseOffline = nativePage && !props.focused && url === DEFAULT_WEB_URL;
      react.useEffect(function () {
        if (!canUseOffline) { offlineAvailable[1](false); offlinePreview[1](""); return; }
        var controller = new AbortController();
        function check() {
          void fetch("api/starry.web-preview", { signal: controller.signal, cache: "no-store" })
            .then(function (response) { return response.json(); })
            .then(function (state) { if (!controller.signal.aborted) offlineAvailable[1](state.available === true); })
            .catch(function () {});
        }
        check();
        var timer = window.setInterval(check, 15000);
        return function () { controller.abort(); window.clearInterval(timer); };
      }, [Boolean(canUseOffline)]);
      async function toggleOffline() {
        if (offlinePreview[0]) { offlinePreview[1](""); return; }
        setError("");
        try {
          var response = await fetch("api/starry.web-preview?open=1", { cache: "no-store" });
          var state = await response.json();
          if (!response.ok || !/^http:\/\/127\.0\.0\.1:[0-9]+\/$/.test(state.url || "")) {
            throw new Error("离线网页尚未准备好");
          }
          offlinePreview[1](destinationUrl(state.url, props.path));
        } catch (error) { setError(error.message || "无法打开离线网页"); }
      }

      react.useEffect(function () {
        var origin = new URL(url).origin;
        var current = null;
        var requestedAvatar = null;
        var requestedAt = 0;
        var disposed = false;
        function send(message) {
          if (disposed || !frameRef.current) return false;
          if (frameRef.current) frameRef.current.contentWindow.postMessage(message, origin);
          return true;
        }
        function receive(event) {
          if (!frameRef.current || event.source !== frameRef.current.contentWindow
            || event.origin !== origin || !event.data || event.data.version !== 1) return;
          var value = event.data;
          if (value.type === "starry.conversation.start" || value.type === "starry.conversation.disconnect") {
            void handleConversationRequest(value, send);
          } else if (value.type === "starry.profile.ready") {
            send(hostHandshake("iframe", hostInstanceId));
            send({ type: "starry.profile.connect", version: 1 });
          } else if (value.type === "starry.profile") {
            if (typeof value.accountId !== "string" || typeof value.avatarKey !== "string"
              || typeof value.username !== "string") return;
            current = { origin: origin, accountId: value.accountId,
              avatarKey: value.avatarKey, username: value.username };
            if (!value.accountId) {
              publishProfile(null);
              requestedAvatar = null;
              try { window.localStorage.removeItem(PROFILE_CACHE_KEY); }
              catch (error) { console.warn("Starry avatar cache clear failed:", error.name); }
              return;
            }
            var cached = readProfileCache();
            var match = cached && cached.origin === origin && cached.accountId === value.accountId
              && cached.avatarKey === value.avatarKey && validAvatar(cached.avatar);
            publishProfile(Object.assign({}, current, { avatar: match ? cached.avatar : null }));
            var requestKey = value.accountId + ":" + value.avatarKey;
            if (!match && value.avatarKey &&
              (requestedAvatar !== requestKey || Date.now() - requestedAt >= 2000)) {
              requestedAvatar = requestKey;
              requestedAt = Date.now();
              send({ type: "starry.avatar.request", version: 1,
                accountId: value.accountId, avatarKey: value.avatarKey });
            }
          } else if (value.type === "starry.avatar" && current
            && value.accountId === current.accountId && value.avatarKey === current.avatarKey
          ) {
            if (!validAvatar(value.avatar)) {
              requestedAvatar = null;
              return;
            }
            var next = Object.assign({}, current, { avatar: value.avatar });
            publishProfile(next);
            try { window.localStorage.setItem(PROFILE_CACHE_KEY, JSON.stringify(next)); }
            catch (error) { console.warn("Starry avatar cache save failed:", error.name); }
          }
        }
        window.addEventListener("message", receive);
        var timer = window.setInterval(function () {
          if (!active.current) return;
          send(hostHandshake("iframe", hostInstanceId));
          send({ type: "starry.profile.connect", version: 1 });
        }, 2000);
        return function () {
          disposed = true;
          window.clearInterval(timer);
          window.removeEventListener("message", receive);
        };
      }, [url, props.path, revision]);

      function saveUrl(event) {
        event.preventDefault();
        try {
          var next = validateWebUrl(draft.trim());
          window.localStorage.setItem(WEB_URL_KEY, next);
          if (new URL(next).origin !== new URL(url).origin) publishProfile(null);
          setUrl(next);
          setDraft(next);
          setError("");
          setEditing(false);
        } catch (caught) {
          setError(caught instanceof TypeError
            ? "请输入完整的 HTTP 或 HTTPS 网页地址。"
            : caught.message || "无法保存网页地址，请检查浏览器存储权限。");
        }
      }

      return reactJsxRuntime.jsxs("section", {
        className: "starry-web-page", "aria-label": "Starry 网页",
        children: [
          reactJsxRuntime.jsxs("header", {
            className: "starry-web-toolbar",
            children: [
              reactJsxRuntime.jsx("strong", { children: props.label || "Starry" }),
              props.toolbarAction,
              canUseOffline && offlineAvailable[0] ? reactJsxRuntime.jsx("button", {
                type: "button", onClick: toggleOffline,
                children: offlinePreview[0] ? "返回在线页面" : "打开离线网页",
              }) : null,
              !offlinePreview[0] && deviceState[0] ? reactJsxRuntime.jsx("button", {
                type: "button",
                role: "switch", "aria-checked": deviceState[0] === "enabled",
                "aria-label": "记住此设备",
                title: "开启后，这台设备可恢复 Starry 登录，最长 14 天。关闭或退出账号后不再恢复。",
                onClick: function () { if (deviceControl.current) deviceControl.current(); },
                children: deviceState[0] === "enabled" ? "记住此设备：开" : "记住此设备：关",
              }) : null,
              reactJsxRuntime.jsx("button", {
                type: "button", onClick: function () { setRevision(revision + 1); },
                children: "刷新",
              }),
              reactJsxRuntime.jsx("a", {
                href: pageUrl, target: "_blank", rel: "noopener noreferrer",
                children: "在浏览器打开",
              }),
              !props.focused && reactJsxRuntime.jsx("button", {
                type: "button", "aria-expanded": editing,
                onClick: function () { setEditing(!editing); },
                children: "网页地址",
              }),
            ],
          }),
          editing ? reactJsxRuntime.jsxs("form", {
            className: "starry-web-address", onSubmit: saveUrl,
            children: [
              reactJsxRuntime.jsx("label", {
                htmlFor: "starry-web-url", children: "Starry 网页地址",
              }),
              reactJsxRuntime.jsx("input", {
                id: "starry-web-url", type: "url", required: true, value: draft,
                onChange: function (event) { setDraft(event.target.value); },
                "aria-describedby": "starry-web-url-help",
              }),
              reactJsxRuntime.jsx("button", { type: "submit", children: "保存并打开" }),
              reactJsxRuntime.jsx("p", {
                id: "starry-web-url-help",
                children: "默认使用 https://dustarry.com/，也可填写其他 Starry 网页地址。无法显示或需要登录时，可在浏览器打开。",
              }),
              error ? reactJsxRuntime.jsx("p", { role: "alert", children: error }) : null,
            ],
          }) : null,
          canUseOffline && offlinePreview[0] ? reactJsxRuntime.jsx("p", {
            role: "status", children: "离线网页仅供浏览。登录、账号内容及草稿请从在线页面打开。",
          }) : null,
          error && !editing ? reactJsxRuntime.jsx("p", { role: "alert", children: error }) : null,
          consentState[0] ? reactJsxRuntime.jsx(StarryConsent, {
            url: consentState[0].url, origin: consentState[0].origin,
            key: consentState[0].url,
            onClose: function () {
              var pending = consentState[0];
              if (pending.requestId) cancelledConversations.add(pending.requestId);
              publishConsent(null);
              if (pending.requestId && cancelRoleConversation) {
                void cancelRoleConversation(pending.requestId).catch(function (error) { setError(error.message); });
              }
            },
            onError: function (error) { setError(error.message || "无法打开授权页"); },
          }) : null,
          canUseOffline && offlinePreview[0] ? reactJsxRuntime.jsx(StarryNativePage, {
            url: offlinePreview[0], label: "Starry 离线网页", key: offlinePreview[0],
            readOnly: true, active: props.active, onError: setError,
          }) : null,
          nativePage
            ? reactJsxRuntime.jsx(StarryNativePage, {
              url: pageUrl, label: props.label, key: pageUrl + ":" + revision, onError: setError,
              active: !offlinePreview[0] && props.active !== false,
              hidden: Boolean(canUseOffline && offlinePreview[0]),
              deviceControl: deviceControl, onDeviceState: deviceState[1],
            }) : reactJsxRuntime.jsx("iframe", {
            title: props.label || "Starry", src: pageUrl, key: pageUrl + ":" + revision,
            ref: frameRef,
            onLoad: function () {
              frameRef.current.contentWindow.postMessage(
                hostHandshake("iframe", hostInstanceId), new URL(url).origin);
              frameRef.current.contentWindow.postMessage(
                { type: "starry.profile.connect", version: 1 }, new URL(url).origin);
            },
            sandbox: "allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads",
            referrerPolicy: "no-referrer",
          }),
        ],
      });
    }

    /** Default injection budget ratio, mirroring the host-side schema default. */
    var DEFAULT_INJECT_RATIO = 0.7;

    // #region stylesheet
    /**
     * Card + field chrome, mirroring the official cards through the same design
     * tokens. Injected once, tagged so a reload does not stack duplicates.
     */
    var CSS = [
      ".starry-profile-action{display:flex;align-items:center;gap:10px;width:100%;padding:8px;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;cursor:pointer;text-align:left}",
      ".starry-profile-action:hover{background:var(--dsw-alias-bg-layer-3)}",
      ".starry-profile-action img{border-radius:50%;object-fit:cover;flex-shrink:0}",
      ".starry-profile-action span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
      ".starry-profile-action:focus-visible{outline:2px solid var(--dsw-alias-brand-primary)}",
      ".starry-sidebar-browser{display:contents}",
      ".starry-role-section>summary{box-sizing:border-box;height:36px;display:flex;align-items:center;justify-content:flex-end;gap:4px;padding-inline:var(--dsh-sidebar-row-padding) 1px;margin-inline-end:-4px;color:var(--dsw-alias-label-tertiary);cursor:pointer;font:inherit;line-height:20px;list-style:none}",
      ".starry-role-section-label{flex:1;min-width:0;position:relative;left:-1px}",
      ".starry-role-add{flex:none;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}",
      "@media(hover:hover){.starry-role-add:hover{background:var(--dsw-alias-interactive-bg-hover)}}",
      ".starry-role-section summary::-webkit-details-marker{display:none}",
      ".starry-role-section:not([open])>summary .starry-chevron{transform:rotate(-90deg)}",
      ".starry-role-group>summary,.starry-role-row{box-sizing:border-box;display:flex;align-items:center;gap:var(--dsh-sidebar-label-gap);min-width:0;height:32px;padding:0 8px;padding-inline-start:calc(var(--dsh-sidebar-row-padding) - var(--dsh-sidebar-paint-inset));border-inline:var(--dsh-sidebar-paint-inset) solid transparent;background-clip:padding-box;border-radius:var(--dsw-radius-md);color:var(--dsw-alias-label-primary);font:inherit;cursor:pointer;list-style:none;user-select:none}",
      ".starry-role-group>summary:hover{background:var(--dsw-alias-interactive-bg-hover)}",
      ".starry-role-slot{flex:none;width:16px;height:20px;display:inline-flex;align-items:center;justify-content:center;color:var(--dsw-alias-label-tertiary)}",
      ".starry-role-person{color:var(--dsw-alias-state-business-primary)}",
      ".starry-role-cover{width:16px;height:16px;object-fit:cover;border-radius:4px}",
      ".starry-role-expand{display:none}",
      ".starry-role-expand svg{transition:transform 150ms var(--ds-ease-in-out)}",
      ".starry-role-group[open]>summary .starry-role-expand svg{transform:rotate(90deg)}",
      ".starry-role-group-label,.starry-role-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:14px;line-height:20px}",
      ".starry-role-row{gap:0}",
      ".starry-role-title{height:100%;margin:0 6px 0 var(--dsh-sidebar-label-gap);padding:0;border:0;background:transparent;color:inherit;text-align:left;cursor:inherit;font-family:inherit}",
      ".starry-role-row[aria-current=page]{background:var(--dsw-alias-interactive-bg-hover)}",
      ".starry-role-row[data-archived=true] .starry-role-title{color:var(--dsw-alias-label-caption)}",
      ".starry-role-actions{flex:none;display:none;align-items:center;gap:13px;height:20px}",
      ".starry-role-resting{flex:none;display:inline-flex;align-items:center;gap:6px;color:var(--dsw-alias-label-tertiary)}",
      ".starry-role-time{font-size:10px;line-height:16px;margin-inline-end:-1px}",
      ".starry-role-menu{display:flex;align-items:center;justify-content:center;width:16px;height:20px;padding:0;border:0;border-radius:var(--dsw-radius-md);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}",
      ".starry-role-menu:hover{color:var(--dsw-alias-label-primary)}",
      ".starry-role-menu:disabled{cursor:default;opacity:.5}",
      ".starry-role-group>summary:has([data-context-menu-trigger][aria-expanded=true]) .starry-role-actions,.starry-role-row:has([data-context-menu-trigger][aria-expanded=true]) .starry-role-actions{display:inline-flex}",
      ".starry-role-row:has([data-context-menu-trigger][aria-expanded=true]) .starry-role-resting{display:none}",
      "@media(hover:hover){.starry-role-row:hover{background:var(--dsw-alias-interactive-bg-hover)}.starry-role-row:hover .starry-role-actions{display:inline-flex}.starry-role-row:hover .starry-role-resting{display:none}.starry-role-group>summary:hover .starry-role-person{display:none}.starry-role-group>summary:hover .starry-role-expand,.starry-role-group>summary:hover .starry-role-actions{display:inline-flex}}",
      "html[data-input-modality=keyboard] .starry-role-row:focus-within{background:var(--dsw-alias-interactive-bg-hover)}",
      "html[data-input-modality=keyboard] .starry-role-row:focus-within .starry-role-actions,html[data-input-modality=keyboard] .starry-role-group>summary:focus-within .starry-role-actions{display:inline-flex}",
      "html[data-input-modality=keyboard] .starry-role-row:focus-within .starry-role-resting{display:none}",
      "@media(hover:none){.starry-role-actions{display:inline-flex}.starry-role-resting{display:none}}",
      ".starry-role-overflow{display:block;width:100%;height:28px;padding:0 8px 0 calc(var(--dsh-sidebar-row-padding) + 16px + var(--dsh-sidebar-label-gap));border:0;background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:12px;text-align:left;cursor:pointer}",
      ".starry-role-overflow:hover{color:var(--dsw-alias-label-primary)}",
      ".starry-role-progress{margin:4px var(--dsh-sidebar-row-padding);font-size:12px;color:var(--dsw-alias-label-secondary)}",
      ".starry-skills{box-sizing:border-box;width:100%;height:100%;overflow:auto;padding:20px 24px;color:var(--dsw-alias-label-primary);font:inherit}",
      ".starry-skills-toolbar{display:flex;align-items:center;gap:12px;flex-wrap:wrap}",
      ".starry-skills-toolbar>span,.starry-skills-toolbar>select{flex:1;min-width:120px}",
      ".starry-skills-toolbar button,.starry-skills-toolbar select{font:inherit;color:inherit;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);padding:5px 9px}",
      ".starry-skills-toolbar button{cursor:pointer}.starry-skills-toolbar button:disabled{opacity:.5;cursor:default}",
      ".starry-skills-toolbar button:focus-visible,.starry-skills-toolbar select:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary)}",
      ".starry-skills-note{font-size:12px;color:var(--dsw-alias-label-secondary)}",
      ".starry-skills-section{margin-top:22px}.starry-skills-section h3{font-size:13px;font-weight:600;margin:0 0 9px}",
      ".starry-skills-list{border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1);overflow:hidden}",
      ".starry-skills-row{padding:12px 14px}.starry-skills-row+.starry-skills-row{border-top:1px solid var(--dsw-alias-border-l2)}",
      ".starry-skills-row-title{display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:13px}.starry-skills-row-title>span{font-size:11px;color:var(--dsw-alias-label-secondary)}",
      ".starry-skills-row p{font-size:12px;line-height:1.6;margin:5px 0;white-space:pre-wrap}.starry-skills-row small{display:block;color:var(--dsw-alias-label-secondary);font-size:11px}",
      ".starry-skills-path{overflow-wrap:anywhere;margin-top:5px}",
      "@media(max-width:600px){.starry-skills{padding:16px 12px}}",
      ".starry-role-section button:focus-visible,.starry-role-section summary:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:-2px}",
      ".starry-consent-overlay{position:absolute;inset:0;z-index:20;display:flex;align-items:center;justify-content:center;background:var(--dsw-alias-bg-mask);padding:16px;box-sizing:border-box}",
      ".starry-consent-dialog{display:flex;flex-direction:column;width:min(780px,100%);height:min(720px,100%);min-width:0;min-height:0;box-sizing:border-box;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l2);border-radius:12px;overflow:hidden}",
      ".starry-consent-dialog header{display:flex;flex:none;align-items:center;justify-content:space-between;padding:12px 16px;gap:16px}",
      ".starry-consent-dialog button{font:inherit;color:inherit;background:var(--dsw-alias-bg-layer-3);border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:8px 16px;cursor:pointer}",
      ".starry-consent-dialog button:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}",
      ".starry-consent-dialog>div{padding:16px}",
      ".starry-consent-dialog webview{flex:1;width:100%;min-height:0}",
      "@media(max-width:600px){.starry-consent-overlay{padding:0}.starry-consent-dialog{width:100%;height:100%;border:0;border-radius:0}}",
      ".starry-web-page{position:relative;display:flex;flex:1;flex-direction:column;min-width:0;min-height:0;height:100%;color:var(--dsw-alias-label-primary)}",
      ".starry-role-backdrop{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;opacity:.42;pointer-events:none;z-index:-1}",
      // DSH 0.2.2-rc.3 desktop paint surfaces. The shell slot anchors the
      // portal; these overrides apply only while the image is actually mounted.
      "html .PIRFFq_frame:has(>.starry-role-backdrop){isolation:isolate;background:var(--dsw-alias-bg-base)}",
      "html .PIRFFq_frame:has(>.starry-role-backdrop)>:is(.PIRFFq_centerCol,.PIRFFq_rightbarCol,.PIRFFq_bottomRow){background:none}",
      "html .PIRFFq_frame:has(>.starry-role-backdrop)>.PIRFFq_sidebarCol{background:color-mix(in srgb,var(--dsw-alias-bg-base) 30%,transparent)}",
      ".PIRFFq_frame:has(>.starry-role-backdrop) :is(.kiGsTW_root,.kiGsTW_root [data-composer-seat],.kB3qhq_root){background:none}",
      "html[data-windows-titlebar] .PIRFFq_frame:has(>.starry-role-backdrop):before{background:transparent}",
      ".starry-role-page-seat{grid-area:1/2;position:relative;z-index:1;min-width:0;min-height:0;overflow:hidden}",
      ".starry-role-page-seat[hidden]{display:none}",
      ".starry-role-view-anchor{flex:1;min-height:0;min-width:0}",
      "[data-conversation-scroll]:has(.starry-role-view-anchor){overflow:hidden}",
      "[data-slot='conversation.session']:has(.starry-role-view-anchor){display:flex;flex:1;min-height:0}",
      "[data-slot='conversation.session']:has(.starry-role-view-anchor)>div{flex:1;min-height:0}",
      "[data-conversation-scroll]:has(.starry-role-view-anchor) [data-composer-seat]{display:none}",
      ".starry-web-toolbar{display:flex;align-items:center;flex-wrap:wrap;gap:12px;padding:10px 16px;border-bottom:1px solid var(--dsw-alias-border-l2)}",
      ".starry-web-toolbar strong{flex:1;font-size:14px}",
      ".starry-web-toolbar button,.starry-web-toolbar a,.starry-web-address button{font:inherit;font-size:12px;color:var(--dsw-alias-label-secondary);background:transparent;border:0;border-radius:6px;padding:6px;cursor:pointer;text-decoration:none}",
      ".starry-web-toolbar button:hover,.starry-web-toolbar a:hover{background:var(--dsw-alias-bg-layer-3)}",
      ".starry-web-toolbar button[aria-pressed=true]{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-3)}",
      ".starry-role-unavailable{margin:24px;color:var(--dsw-alias-label-secondary)}",
      ".starry-web-page iframe,.starry-web-page webview{display:flex;width:100%;flex:1;min-height:0;border:0;background:var(--dsw-alias-bg-base)}",
      ".starry-web-address{display:flex;align-items:center;flex-wrap:wrap;gap:8px;padding:12px 16px;border-bottom:1px solid var(--dsw-alias-border-l2);font-size:12px}",
      ".starry-web-address input{flex:1;min-width:160px;padding:8px;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:var(--dsw-alias-bg-layer-3);color:inherit;font:inherit}",
      ".starry-web-address p{flex-basis:100%;margin:0;color:var(--dsw-alias-label-tertiary)}",
      ".starry-web-address [role=alert]{color:var(--dsw-alias-label-error)}",
      ".starry-web-page button:focus-visible,.starry-web-page a:focus-visible,.starry-web-page input:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}",
      /* card shell */
      ".starry-card{border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-3);border-radius:12px;list-style:none;transition:border-color .16s,background .16s}",
      ".starry-card:hover{border-color:var(--dsw-alias-label-dimmed)}",
      ".starry-card.is-open{background:var(--dsw-alias-bg-layer-2);border-color:var(--dsw-alias-label-dimmed)}",
      /* header */
      ".starry-header{appearance:none;width:100%;font:inherit;color:inherit;text-align:left;cursor:pointer;background:0 0;border:0;border-radius:12px;align-items:center;gap:12px;padding:14px 16px;display:flex}",
      ".starry-header:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px}",
      ".starry-headtext{flex-direction:column;flex:1;gap:4px;min-width:0;display:flex}",
      ".starry-name{color:var(--dsw-alias-label-primary);font-size:15px;font-weight:600;line-height:1.4}",
      ".starry-desc{color:var(--dsw-alias-label-tertiary);font-size:13px;line-height:1.5}",
      ".starry-pending{white-space:nowrap;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);border-radius:999px;flex:none;padding:1px 8px;font-size:11px;font-weight:500;line-height:17px}",
      ".starry-chevron{color:var(--dsw-alias-label-tertiary);flex:none;transition:transform .16s}",
      ".starry-chevron.is-open{transform:rotate(180deg)}",
      /* body */
      ".starry-body{border-top:1px solid var(--dsw-alias-border-l2);margin:0 16px;padding-bottom:8px}",
      ".starry-readonly{color:var(--dsw-alias-label-tertiary);margin:12px 0 0;font-size:12px;line-height:1.5}",
      /* health status bar: a dot plus one line of plain advice */
      ".starry-health{align-items:center;gap:8px;margin:12px 0 0;padding:8px 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;display:flex}",
      ".starry-health-dot{width:8px;height:8px;border-radius:50%;flex:none;background:var(--dsw-alias-label-tertiary)}",
      ".starry-health.is-ready .starry-health-dot{background:var(--dsw-alias-label-success,#3fa66a)}",
      ".starry-health.is-warn .starry-health-dot{background:var(--dsw-alias-label-warning,#d08a2a)}",
      ".starry-health.is-down .starry-health-dot{background:var(--dsw-alias-label-error)}",
      ".starry-health-text{min-width:0;flex:1;font-size:12px;line-height:1.5}",
      ".starry-health-note{color:var(--dsw-alias-label-tertiary);margin-left:6px}",
      /* fields */
      ".starry-field{flex-direction:column;gap:6px;padding:12px 0;display:flex}",
      ".starry-field+.starry-field{border-top:1px solid var(--dsw-alias-border-l2)}",
      ".starry-fhead{align-items:center;gap:8px;display:flex}",
      ".starry-label{min-width:0;color:var(--dsw-alias-label-primary);flex:1;font-size:13px;font-weight:500;line-height:1.5}",
      ".starry-badges{align-items:center;gap:8px;display:inline-flex}",
      ".starry-badge{white-space:nowrap;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);border-radius:999px;padding:1px 8px;font-size:11px;font-weight:500;line-height:17px}",
      ".starry-reset{font:inherit;color:var(--dsw-alias-label-secondary);cursor:pointer;background:0 0;border:none;padding:0;font-size:12px;line-height:1.5}",
      ".starry-reset:hover:not(:disabled){color:var(--dsw-alias-label-primary)}",
      ".starry-reset:disabled{cursor:default}",
      ".starry-input{border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-3);height:34px;font:inherit;color:var(--dsw-alias-label-primary);border-radius:8px;padding:0 12px;font-size:13px;line-height:1.5}",
      ".starry-input:focus-visible{border-color:var(--dsw-alias-brand-primary);outline:none}",
      ".starry-input:disabled{color:var(--dsw-alias-label-tertiary);cursor:default}",
      ".starry-input.is-invalid{border-color:var(--dsw-alias-label-error)}",
      ".starry-hint{color:var(--dsw-alias-label-tertiary);margin:0;font-size:12px;line-height:1.5}",
      // Connection block: separated by a rule and a heading rather than a nested
      // card, so it reads as a subordinate section of the same panel. Colours all
      // come from the host's alias variables so a theme switch carries over.
      ".starry-group{margin-top:4px;padding-top:12px;border-top:1px solid var(--dsw-alias-border-l2)}",
      ".starry-grouphead{color:var(--dsw-alias-label-secondary);margin:0;font-size:12px;font-weight:600;line-height:1.5}",
      ".starry-groupnote{color:var(--dsw-alias-label-tertiary);margin:2px 0 0;font-size:12px;line-height:1.5}",
      // The first field inside the group must not draw its own divider: the group
      // border already provides the separation.
      ".starry-group .starry-field:first-of-type{border-top:none}",
      ".starry-hint.is-invalid{color:var(--dsw-alias-label-error)}",
      /* footer */
      ".starry-footer{border-top:1px solid var(--dsw-alias-border-l2);justify-content:flex-end;align-items:center;gap:8px;padding:12px 0 4px;display:flex}",
      ".starry-failed{min-width:0;color:var(--dsw-alias-label-error);flex:1;margin:0;font-size:12px;line-height:1.5}",
      ".starry-discard,.starry-save{appearance:none;font:inherit;cursor:pointer;border:1px solid #0000;border-radius:8px;padding:5px 14px;font-size:13px;line-height:1.5}",
      ".starry-discard{border-color:var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);background:0 0}",
      ".starry-discard:hover:not(:disabled){color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-label-dimmed)}",
      ".starry-save{background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-layer-3)}",
      ".starry-discard:disabled,.starry-save:disabled{opacity:.4;cursor:default}",
      ".starry-discard:focus-visible,.starry-save:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}",
      ".starry-config{box-sizing:border-box;color:var(--dsw-alias-label-primary);max-width:1140px;margin:0 auto;align-self:flex-start;padding:20px;display:grid;gap:12px;font-size:13px;width:100%}",
      "[data-conversation-scroll]:has(.starry-config) [data-composer-seat]{display:none}",
      ".kiGsTW_root:has(.starry-config) .kiGsTW_widthHandle{display:none}",
      ".starry-config h2,.starry-config h3,.starry-config p{margin:0}.starry-config h2{font-size:20px}.starry-config h3{font-size:14px}.starry-config small,.starry-config p{color:var(--dsw-alias-label-secondary)}",
      ".starry-config-bar,.starry-config-row{display:flex;align-items:center;gap:8px;min-width:0;flex-wrap:wrap}.starry-config-bar{justify-content:space-between}.starry-config-summary,.starry-config-work{border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-3);overflow:hidden}",
      ".starry-config-summary{display:grid;grid-template-columns:repeat(4,minmax(0,1fr))}.starry-config-summary>div{padding:9px 12px;min-width:0}.starry-config-summary>div+div{border-inline-start:1px solid var(--dsw-alias-border-l2)}.starry-config-summary strong,.starry-config-summary small{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
      ".starry-config-work{display:grid;grid-template-columns:132px minmax(0,1fr)}.starry-config-nav{padding:8px;display:grid;align-content:start;gap:4px;border-inline-end:1px solid var(--dsw-alias-border-l2)}.starry-config-nav small{padding:8px 4px 0}.starry-config-nav [aria-current=true]{color:var(--dsw-alias-brand-primary);font-weight:600}",
      ".starry-config-main{display:grid;align-content:start;gap:10px;min-width:0;padding:13px}.starry-config-split{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.15fr);gap:12px}.starry-config-list,.starry-config-editor,.starry-config-preview{min-width:0;display:grid;align-content:start;gap:8px}.starry-config-list>div{padding:6px 0;border-bottom:1px solid var(--dsw-alias-border-l2)}.starry-config-list [aria-pressed=true]{color:var(--dsw-alias-brand-primary)}.starry-config-list .starry-config-row>button:first-child{max-width:100%;overflow:hidden;text-overflow:ellipsis}",
      ".starry-config label{display:grid;gap:4px;min-width:0}.starry-config label.starry-config-toggle{display:inline-flex;align-items:center;gap:4px;font-size:12px}.starry-config textarea,.starry-config input:not([type=checkbox]),.starry-config select{box-sizing:border-box;width:100%;padding:6px 8px;min-width:0;color:inherit;background:var(--dsw-alias-bg-layer-3);border:1px solid var(--dsw-alias-border-l2);border-radius:6px;font:inherit}.starry-config textarea{resize:vertical}.starry-config pre{white-space:pre-wrap;overflow-wrap:anywhere;margin:0;padding:8px;background:var(--dsw-alias-bg-layer-2);border-radius:6px}.starry-config details>summary{cursor:pointer}.starry-config-footer{border-top:1px solid var(--dsw-alias-border-l2);padding-top:10px}",
      "@media(max-width:760px){.starry-config{padding:12px}.starry-config-work,.starry-config-split{grid-template-columns:1fr}.starry-config-nav{display:flex;flex-wrap:wrap;border-inline-end:0;border-bottom:1px solid var(--dsw-alias-border-l2)}.starry-config-nav small{display:none}.starry-config-summary{grid-template-columns:repeat(2,minmax(0,1fr))}.starry-config-summary>div:nth-child(n+3){border-top:1px solid var(--dsw-alias-border-l2)}}"
    ].join("");

    var STYLE_TAG_ID = "@starry/dsh-plugin/card.css";
    if (typeof document !== "undefined"
      && document.querySelector('style[data-plugin-css=' + JSON.stringify(STYLE_TAG_ID) + ']') === null) {
      var styleTag = document.createElement("style");
      styleTag.dataset.plugin = "@starry/dsh-plugin";
      styleTag.dataset.pluginCss = STYLE_TAG_ID;
      styleTag.textContent = CSS;
      document.head.appendChild(styleTag);
    }
    // #endregion

    /** Chevron matching the official card affordance. */
    function Chevron(props) {
      return reactJsxRuntime.jsx("svg", {
        className: "starry-chevron" + (props.open ? " is-open" : ""),
        width: 14,
        height: 14,
        viewBox: "0 0 14 14",
        fill: "none",
        "aria-hidden": true,
        children: reactJsxRuntime.jsx("path", {
          d: "M3.5 5.25 7 8.75l3.5-3.5",
          stroke: "currentColor",
          strokeWidth: 1.4,
          strokeLinecap: "round",
          strokeLinejoin: "round"
        })
      });
    }

    /**
     * The service status line.
     *
     * Four states, because "no injection happened" has four different causes and
     * the user can only act on the right one. Resolve itself cannot tell them
     * apart from here — it fails open and stays quiet, which is correct for a
     * chat turn and useless as feedback — so the host side probes `/v1/health`
     * and publishes the reading into this namespace for us to draw.
     *
     * `not-signed-in` is the state worth the whole mechanism: the service keeps
     * running across sign-out precisely so it can say so, instead of going dark
     * and looking exactly like an app that was never launched.
     */
    function HealthBar(props) {
      var health = props.health;
      var state = health && typeof health.state === "string" ? health.state : "offline";
      var tone = "is-down";
      var text = "Starry 未运行，请启动 Starry 主程序。";
      var note = "";

      if (state === "ready") {
        tone = "is-ready";
        var name = typeof health.displayName === "string" && health.displayName !== ""
          ? health.displayName
          : "已登录账号";
        var cards = Number(health.characterCards) || 0;
        var books = Number(health.worldbooks) || 0;
        text = "已连接 · " + name;
        note = cards + " 张角色卡 / " + books + " 本世界书";
        // Reachable and signed in, but with nothing to inject: the symptom is
        // identical to a broken connection, so say which one it is.
        if (cards === 0 && books === 0) {
          tone = "is-warn";
          note = "资料库为空，先导入角色卡或世界书";
        }
      } else if (state === "not-signed-in") {
        tone = "is-warn";
        text = "Starry 正在运行，请先登录。";
      } else if (state === "unauthorized") {
        tone = "is-warn";
        text = "密钥不匹配，请在 Starry 中重新授权。";
      }

      return reactJsxRuntime.jsxs("p", {
        className: "starry-health " + tone,
        role: "status",
        children: [
          reactJsxRuntime.jsx("span", { className: "starry-health-dot", "aria-hidden": true }),
          reactJsxRuntime.jsxs("span", {
            className: "starry-health-text",
            children: [
              text,
              note === "" ? null : reactJsxRuntime.jsx("span", {
                className: "starry-health-note",
                children: note
              })
            ]
          })
        ]
      });
    }

    /**
     * One labelled control: staged text, an override badge with the reset that
     * clears back to the composition layer, and a hint that turns into the
     * validation message while the draft is not a value the field accepts.
     */
    function Field(props) {
      var id = "starry-" + props.field;
      return reactJsxRuntime.jsxs("div", {
        className: "starry-field",
        children: [
          reactJsxRuntime.jsxs("div", {
            className: "starry-fhead",
            children: [
              reactJsxRuntime.jsx("label", {
                className: "starry-label",
                htmlFor: id,
                children: props.label
              }),
              props.overridden ? reactJsxRuntime.jsxs("span", {
                className: "starry-badges",
                children: [
                  reactJsxRuntime.jsx("span", { className: "starry-badge", children: "已覆盖" }),
                  reactJsxRuntime.jsx("button", {
                    type: "button",
                    className: "starry-reset",
                    disabled: props.disabled,
                    onClick: props.onReset,
                    children: "重置"
                  })
                ]
              }) : null,
              // Reveal toggle for masked fields. Rendered as plain text rather
              // than an icon because the primitives package ships no eye/hide
              // glyph, and inventing one would look foreign next to the rest.
              props.onToggleReveal ? reactJsxRuntime.jsx("button", {
                type: "button",
                className: "starry-reset",
                disabled: props.disabled,
                "aria-pressed": props.revealed ? true : false,
                onClick: props.onToggleReveal,
                children: props.revealed ? "隐藏" : "显示"
              }) : null
            ]
          }),
          reactJsxRuntime.jsx(Input, {
            id: id,
            className: props.invalid ? "starry-input is-invalid" : "starry-input",
            // `type` is passed through so the API key can render masked. Default
            // stays "text" for every other field.
            type: props.type || "text",
            inputMode: props.numeric ? "decimal" : undefined,
            autoComplete: props.autoComplete,
            spellCheck: props.type === "password" ? false : undefined,
            "aria-invalid": props.invalid ? true : undefined,
            value: props.value,
            placeholder: props.placeholder || "",
            disabled: props.disabled,
            onChange: function (event) { props.onChange(event.target.value); }
          }),
          reactJsxRuntime.jsx("p", {
            className: "starry-hint" + (props.invalid ? " is-invalid" : ""),
            children: props.invalid ? props.invalidHint : props.hint
          })
        ]
      });
    }


    /** Read the effective value of one field out of a scope snapshot. */
    function effective(snap, field, fallback) {
      var value = snap.value || {};
      if (value[field] !== undefined && value[field] !== null) return value[field];
      var base = snap.base || {};
      if (base[field] !== undefined && base[field] !== null) return base[field];
      return fallback;
    }

    /** Whether the user layer carries this field (presence, not value equality). */
    function isOverridden(snap, field) {
      var user = snap.user;
      if (user === null || typeof user !== "object") return false;
      return Object.prototype.hasOwnProperty.call(user, field);
    }



    function seed(snap) {
      return {
        injectRatio: String(effective(snap, "injectRatio", DEFAULT_INJECT_RATIO)),
        baseUrl: String(effective(snap, "baseUrl", "")),
        apiKey: String(effective(snap, "apiKey", ""))
      };
    }

    /** The Starry plugin card: staged drafts over the `starry` namespace. */
    function StarryCard(props) {
      var scope = props.scope;

      var openState = react.useState(false);
      var open = openState[0];
      var setOpen = openState[1];

      var snapState = react.useState(function () { return scope.getSnapshot(); });
      var snap = snapState[0];
      var setSnap = snapState[1];
      react.useEffect(function () {
        return scope.subscribe(function () { setSnap(scope.getSnapshot()); });
      }, [scope]);

      var draftState = react.useState(function () { return seed(scope.getSnapshot()); });
      var draft = draftState[0];
      var setDraft = draftState[1];

      // Track which fields the user staged a clear for, so saving lets them
      // re-inherit the composition layer.
      var clearedState = react.useState({});
      var cleared = clearedState[0];
      var setCleared = clearedState[1];

      var savingState = react.useState(false);
      var saving = savingState[0];
      var setSaving = savingState[1];

      var failedState = react.useState(false);
      var failed = failedState[0];
      var setFailed = failedState[1];

      // Whether the API key is shown in clear text. Local, transient UI state:
      // deliberately NOT persisted, so the key goes back to masked on every
      // reload instead of staying exposed because it was revealed once.
      var revealState = react.useState(false);
      var revealKey = revealState[0];
      var setRevealKey = revealState[1];

      // Re-seed whenever the Host view settles and nothing is staged locally.
      var stored = seed(snap);
      var dirty = draft.injectRatio !== stored.injectRatio
        || draft.baseUrl !== stored.baseUrl
        || draft.apiKey !== stored.apiKey
        || Object.keys(cleared).length > 0;

      // A card renders nothing while its namespace is unavailable: a deployment
      // that does not compose the plugin should show no trace of it.
      if (snap.status === "unavailable") return null;
      if (snap.status === "loading") {
        return reactJsxRuntime.jsx("li", {
          className: "starry-card",
          children: reactJsxRuntime.jsx("div", {
            className: "starry-header",
            children: reactJsxRuntime.jsxs("span", {
              className: "starry-headtext",
              children: [
                reactJsxRuntime.jsx("span", { className: "starry-name", children: "Starry" }),
                reactJsxRuntime.jsx("span", { className: "starry-desc", children: "正在读取设置…" })
              ]
            })
          })
        });
      }

      var ratioNumber = Number(draft.injectRatio);
      var ratioInvalid = draft.injectRatio.trim() !== ""
        && (!Number.isFinite(ratioNumber) || ratioNumber < 0 || ratioNumber > 1);

      // The endpoint pair is validated as a PAIR, because the host applies it
      // as one: a base URL without a key (or the reverse) is ignored there, and
      // fail-open would turn the resulting 401 into a silent "no injection".
      // Surfacing it here is the difference between a visible mistake and an
      // invisible one.
      var urlText = draft.baseUrl.trim();
      var keyText = draft.apiKey.trim();
      var urlMalformed = urlText !== "" && !/^https?:\/\/[^\s]+$/i.test(urlText);
      var urlHalfPair = urlText !== "" && keyText === "";
      var keyHalfPair = keyText !== "" && urlText === "";
      var urlInvalid = urlMalformed || urlHalfPair;
      var invalid = ratioInvalid || urlInvalid || keyHalfPair;
      var writable = snap.writable !== false;
      var disabled = !writable || saving;

      var edit = function (patch) {
        setFailed(false);
        // Functional updates throughout: several fields can be edited or reset
        // within one render pass (a "reset all" walks every 重置 button), and a
        // closure-captured `draft` / `cleared` would make each call overwrite the
        // previous one instead of accumulating — only the last field would stick.
        setDraft(function (prev) { return Object.assign({}, prev, patch); });
        // Typing answers for the field: it is no longer a staged clear.
        setCleared(function (prev) {
          var next = Object.assign({}, prev);
          Object.keys(patch).forEach(function (key) { delete next[key]; });
          return next;
        });
      };

      var resetField = function (field) {
        setFailed(false);
        setCleared(function (prev) {
          var next = Object.assign({}, prev);
          next[field] = true;
          return next;
        });
        var base = snap.base || {};
        var stale = base[field];
        var patch = {};
        // Reset re-seeds from the composition base, so the draft falls back in the
        // base's own shape: the ratio to its numeric default, everything else to
        // empty text.
        var fallback = field === "injectRatio" ? DEFAULT_INJECT_RATIO : "";
        patch[field] = String(stale !== undefined && stale !== null ? stale : fallback);
        setDraft(function (prev) { return Object.assign({}, prev, patch); });
      };

      var save = function () {
        if (invalid || !dirty) return;
        setSaving(true);
        setFailed(false);

        var writes = [];
        // A staged clear wins over the draft text for that field.
        if (cleared.injectRatio) writes.push(scope.unset("injectRatio"));
        else if (draft.injectRatio !== stored.injectRatio) {
          writes.push(draft.injectRatio.trim() === ""
            ? scope.unset("injectRatio")
            : scope.set("injectRatio", ratioNumber));
        }

        // Endpoint override. Written trimmed, and cleared with `unset` rather
        // than an empty string so the stored shape stays absent-means-discovery
        // instead of accumulating empty keys in the user's settings file.
        if (cleared.baseUrl) writes.push(scope.unset("baseUrl"));
        else if (draft.baseUrl !== stored.baseUrl) {
          writes.push(urlText === "" ? scope.unset("baseUrl") : scope.set("baseUrl", urlText));
        }

        if (cleared.apiKey) writes.push(scope.unset("apiKey"));
        else if (draft.apiKey !== stored.apiKey) {
          writes.push(keyText === "" ? scope.unset("apiKey") : scope.set("apiKey", keyText));
        }

        Promise.all(writes).then(function () {
          setSaving(false);
          setCleared({});
          // Re-seed from what the Host accepted; it is the only authority.
          setDraft(seed(scope.getSnapshot()));
        }).catch(function () {
          setSaving(false);
          setFailed(true);
        });
      };

      var discard = function () {
        setDraft(seed(snap));
        setCleared({});
        setFailed(false);
      };

      var blocked = !dirty || invalid || saving;

      return reactJsxRuntime.jsxs("li", {
        className: "starry-card" + (open ? " is-open" : ""),
        children: [
          reactJsxRuntime.jsxs("button", {
            type: "button",
            className: "starry-header",
            "aria-expanded": open,
            "aria-label": (open ? "折叠" : "展开") + ": Starry",
            onClick: function () { setOpen(!open); },
            children: [
              reactJsxRuntime.jsxs("span", {
                className: "starry-headtext",
                children: [
                  reactJsxRuntime.jsx("span", { className: "starry-name", children: "Starry" }),
                  reactJsxRuntime.jsx("span", {
                    className: "starry-desc",
                    children: "角色卡与世界书注入，改写每一次 LLM 请求。"
                  })
                ]
              }),
              dirty ? reactJsxRuntime.jsx("span", {
                className: "starry-pending",
                children: "未保存"
              }) : null,
              reactJsxRuntime.jsx(Chevron, { open: open })
            ]
          }),
          open ? reactJsxRuntime.jsxs("div", {
            className: "starry-body",
            children: [
              reactJsxRuntime.jsx(HealthBar, { health: snap.value && snap.value.health }),
              !writable ? reactJsxRuntime.jsx("p", {
                className: "starry-readonly",
                role: "status",
                children: "当前部署不接受写入，以下为只读。"
              }) : null,
              reactJsxRuntime.jsx(Field, {
                field: "injectRatio",
                label: "注入预算比例",
                hint: "可用余量 = min(0.8, 比例) × 上下文窗口 − 已用估算 − 5%。调低偏向保留对话，调高偏向注入。",
                invalidHint: "请填 0 到 1 之间的数字。",
                placeholder: String(DEFAULT_INJECT_RATIO),
                numeric: true,
                value: draft.injectRatio,
                invalid: ratioInvalid,
                overridden: isOverridden(snap, "injectRatio") || Boolean(cleared.injectRatio),
                disabled: disabled,
                onReset: function () { resetField("injectRatio"); },
                onChange: function (v) { edit({ injectRatio: v }); }
              }),
              // Connection block, kept visually separate from the injection
              // defaults above: these two are not per-session settings and most
              // users should never touch them.
              reactJsxRuntime.jsxs("div", {
                className: "starry-group",
                children: [
                  reactJsxRuntime.jsx("p", {
                    className: "starry-grouphead",
                    children: "连接（可选）"
                  }),
                  reactJsxRuntime.jsx("p", {
                    className: "starry-groupnote",
                    children: "留空即自动连接本机 Starry 应用。只有 Starry 跑在别的地址、或自动发现失效时才需要填。两项要一起填。"
                  }),
                  reactJsxRuntime.jsx(Field, {
                    field: "baseUrl",
                    label: "Starry 地址",
                    hint: "例如 http://127.0.0.1:44777 。留空＝自动发现（读 Starry 写的 endpoint.json）。",
                    invalidHint: urlMalformed
                      ? "请填完整地址，以 http:// 或 https:// 开头。"
                      : "填了地址就必须填 API Key，否则这两项会被忽略。",
                    placeholder: "http://127.0.0.1:44777",
                    value: draft.baseUrl,
                    invalid: urlInvalid,
                    autoComplete: "off",
                    overridden: isOverridden(snap, "baseUrl") || Boolean(cleared.baseUrl),
                    disabled: disabled,
                    onReset: function () { resetField("baseUrl"); },
                    onChange: function (v) { edit({ baseUrl: v }); }
                  }),
                  reactJsxRuntime.jsx(Field, {
                    field: "apiKey",
                    label: "API Key",
                    hint: "Starry 应用里生成的 key。在这里填等于手动覆盖自动发现。",
                    invalidHint: "填了 API Key 就必须填地址，否则这两项会被忽略。",
                    placeholder: "留空＝自动发现",
                    // Masked by default; the 显示 toggle above flips it. Stored in
                    // plain settings either way, so this guards shoulder-surfing
                    // and screen shares, not storage.
                    type: revealKey ? "text" : "password",
                    autoComplete: "off",
                    value: draft.apiKey,
                    invalid: keyHalfPair,
                    revealed: revealKey,
                    onToggleReveal: function () { setRevealKey(!revealKey); },
                    overridden: isOverridden(snap, "apiKey") || Boolean(cleared.apiKey),
                    disabled: disabled,
                    onReset: function () { resetField("apiKey"); },
                    onChange: function (v) { edit({ apiKey: v }); }
                  })
                ]
              }),
              reactJsxRuntime.jsxs("div", {
                className: "starry-footer",
                children: [
                  failed ? reactJsxRuntime.jsx("p", {
                    className: "starry-failed",
                    role: "status",
                    children: "保存未生效，当前部署未接受这些值。"
                  }) : null,
                  reactJsxRuntime.jsx("button", {
                    type: "button",
                    className: "starry-discard",
                    disabled: !dirty || saving,
                    onClick: discard,
                    children: "放弃"
                  }),
                  reactJsxRuntime.jsx("button", {
                    type: "button",
                    className: "starry-save",
                    disabled: blocked,
                    onClick: save,
                    children: saving ? "保存中…" : "保存"
                  })
                ]
              })
            ]
          }) : null
        ]
      });
    }

    function isRoleSession(session) {
      return Boolean(session && session.projectionValues
        && typeof session.projectionValues["starry.role"] === "string");
    }

    function useRoleSummary(source, sessionId) {
      return react.useSyncExternalStore(
        function (listener) { return source.subscribe(listener); },
        function () { return source.getSnapshot().byId[sessionId]; });
    }

    function appearance(session) {
      return isRoleSession(session) ? session.projectionValues["starry.role-appearance"] : null;
    }

    function backgroundEnabled(sessionId) {
      try { return window.localStorage.getItem(BACKGROUND_PREF + sessionId) !== "off"; }
      catch (_) { return true; }
    }

    function signalBackgroundChange(sessionId) {
      window.dispatchEvent(new CustomEvent(BACKGROUND_CHANGED, { detail: sessionId }));
      window.dispatchEvent(new CustomEvent(SKILLS_CHANGED, { detail: sessionId }));
    }

    function selectSkillTarget(value) {
      skillTarget = value;
      skillTargetListeners.forEach(function (listener) { listener(); });
    }

    function StarrySkillIcon(props) {
      var trigger = react.useRef(null);
      function bind(element) {
        if (trigger.current) {
          trigger.current.element.removeEventListener("click", trigger.current.reset, true);
          trigger.current = null;
        }
        var button = element && element.closest("button, [role='menuitem']");
        if (!button) return;
        var reset = function () { selectSkillTarget(null); };
        button.addEventListener("click", reset, true);
        trigger.current = { element: button, reset: reset };
      }
      return reactJsxRuntime.jsx("svg", { ref: bind,
        width: props.size || 18, height: props.size || 18,
        viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.7,
        "aria-hidden": true,
        children: reactJsxRuntime.jsx("path", { d: "M4 3h12a2 2 0 0 1 2 2v16H6a2 2 0 0 1-2-2V3Zm0 14h14M8 7h6M8 11h5" }),
      });
    }

    function skillSessionChoices(snapshot, workspaces, target, current) {
      if (target && target.workspaceId) {
        var workspace = workspaces.items.find(function (item) { return item.workspaceId === target.workspaceId; });
        return workspace ? workspace.sessionIds.map(function (id) { return snapshot.byId[id]; }).filter(Boolean) : [];
      }
      var id = target && target.sessionId || current;
      return id && snapshot.byId[id] ? [snapshot.byId[id]] : [];
    }

    function StarrySkills(props) {
      var snapshot = react.useSyncExternalStore(
        function (listener) { return props.sessions.list.subscribe(listener); },
        function () { return props.sessions.list.getSnapshot(); });
      var workspaces = react.useSyncExternalStore(
        function (listener) { return props.workspaces.list.subscribe(listener); },
        function () { return props.workspaces.list.getSnapshot(); });
      var current = react.useSyncExternalStore(
        function (listener) { return props.selection.subscribe(listener); },
        function () { return props.selection.getSnapshot().sessionId; });
      var target = react.useSyncExternalStore(function (listener) {
        skillTargetListeners.add(listener);
        return function () { skillTargetListeners.delete(listener); };
      }, function () { return skillTarget; });
      var chosen = react.useState(null), revision = react.useState(0), result = react.useState(null);
      var choices = skillSessionChoices(snapshot, workspaces, target, current);
      var requested = chosen[0] && chosen[0].target === target ? chosen[0].id : target && target.sessionId || current;
      var session = choices.find(function (item) { return item.id === requested; }) || choices[0];
      var sessionId = session && session.id;
      var data = result[0] && result[0].sessionId === sessionId ? result[0] : null;
      react.useEffect(function () {
        if (!sessionId) return;
        var alive = true, request = null, ticket = 0;
        async function refresh() {
          var generation = ++ticket;
          if (request) request.abort();
          request = new AbortController();
          var signal = request.signal;
          result[1](function (previous) { return { sessionId: sessionId, loading: true,
            catalog: previous && previous.sessionId === sessionId ? previous.catalog : null }; });
          try {
            var catalog = await props.sessions.using(sessionId, { source: "controllerOperation" }, async function (reference) {
              await reference.ready;
              signal.throwIfAborted();
              var response = await fetch("api/starry.skills?session=" + encodeURIComponent(sessionId), {
                credentials: "same-origin", cache: "no-store", signal: signal,
              });
              var body = await response.json();
              if (!response.ok) throw new Error(body.message || "无法读取 Skill 列表");
              if (body.sessionId !== sessionId) throw new Error("Skill 会话标识不一致");
              return body;
            });
            if (alive && generation === ticket) result[1]({ sessionId: sessionId, catalog: catalog });
          } catch (error) {
            if (alive && generation === ticket && !signal.aborted) {
              result[1]({ sessionId: sessionId, error: error.message || "无法读取 Skill 列表" });
            }
          }
        }
        void refresh();
        var timer = window.setInterval(function () { void refresh(); }, 30000);
        function changed(event) { if (!event.detail || event.detail === sessionId) void refresh(); }
        window.addEventListener(SKILLS_CHANGED, changed);
        return function () {
          alive = false; if (request) request.abort();
          window.clearInterval(timer); window.removeEventListener(SKILLS_CHANGED, changed);
        };
      }, [sessionId, session, revision[0]]);
      var catalog = data && data.catalog;
      var labels = { role: "角色 Skill", cli: "通用 CLI Skill", workspace: "工作区 Skill", general: "通用 Skill" };
      var activation = { always: "始终触发", on_demand: "按需触发", manual: "手动触发" };
      return reactJsxRuntime.jsxs("section", { className: "starry-skills", children: [
        reactJsxRuntime.jsxs("div", { className: "starry-skills-toolbar", children: [
          reactJsxRuntime.jsx("strong", { children: "Skill" }),
          choices.length > 1 ? reactJsxRuntime.jsx("select", { value: sessionId, "aria-label": "查看会话的 Skill",
            onChange: function (event) { chosen[1]({ target: target, id: event.target.value }); },
            children: choices.map(function (item) {
              return reactJsxRuntime.jsx("option", { value: item.id, children: item.displayTitle }, item.id);
            }) }) : reactJsxRuntime.jsx("span", { children: session && session.displayTitle || "未选择会话" }),
          reactJsxRuntime.jsx("button", { type: "button", disabled: !sessionId || Boolean(data && data.loading),
            onClick: function () { revision[1](function (value) { return value + 1; }); }, children: "刷新" }),
          reactJsxRuntime.jsx("button", { type: "button", onClick: function () { props.back(); }, children: "返回对话" }),
        ] }),
        reactJsxRuntime.jsx("p", { className: "starry-skills-note",
          children: "角色 Skill 随会话隔离；通用 CLI 使用独立登录。调用名称以当前会话的生效项为准。" }),
        !sessionId ? reactJsxRuntime.jsx("p", { children: "请先打开一个会话，再查看它的 Skill。" }) : null,
        data && data.loading ? reactJsxRuntime.jsx("p", { role: "status", children: "正在刷新 Skill…" }) : null,
        data && data.error ? reactJsxRuntime.jsx("p", { role: "alert", children: data.error }) : null,
        catalog && catalog.warnings.map(function (warning) {
          return reactJsxRuntime.jsx("p", { role: "alert", children: warning }, warning);
        }),
        catalog && Object.keys(labels).map(function (source) {
          var rows = catalog.skills.filter(function (item) { return item.source === source; });
          return reactJsxRuntime.jsxs("div", { className: "starry-skills-section", children: [
            reactJsxRuntime.jsx("h3", { children: labels[source] + " · " + rows.length }),
            rows.length ? reactJsxRuntime.jsx("div", { className: "starry-skills-list",
              children: rows.map(function (item, index) {
                var state = item.effective ? "当前生效" : !item.enabled ? "已停用"
                  : !item.mounted ? "已配置" : item.shadowedBy ? "同名项优先" : "当前不可调用";
                return reactJsxRuntime.jsxs("div", { className: "starry-skills-row", children: [
                  reactJsxRuntime.jsxs("div", { className: "starry-skills-row-title", children: [
                    reactJsxRuntime.jsx("strong", { children: item.name }),
                    reactJsxRuntime.jsx("span", { children: state }),
                    item.activation && reactJsxRuntime.jsx("span", { children: activation[item.activation] }),
                    item.effective && item.invocation && reactJsxRuntime.jsx("span", {
                      children: [item.invocation.modelInvocable ? "模型可用" : "",
                        item.invocation.userInvocable ? "手动可用" : ""].filter(Boolean).join(" · ") }),
                  ] }),
                  reactJsxRuntime.jsx("p", { children: item.description }),
                  !item.effective && reactJsxRuntime.jsx("small", { children: item.shadowedBy
                    ? "当前同名项来自 " + item.shadowedBy.provider + " · " + item.shadowedBy.source
                    : item.reason || "请重新准备角色或检查工具授权" }),
                  item.path && reactJsxRuntime.jsx("small", { className: "starry-skills-path", children: item.path }),
                ] }, item.name + ":" + index);
              }) }) : reactJsxRuntime.jsx("p", { className: "starry-skills-note",
                children: source === "role" ? catalog.role ? "当前角色未绑定 Skill。" : "当前会话未关联角色。"
                  : "此来源没有可用 Skill。" }),
          ] }, source);
        }),
      ] });
    }

    function useBackgroundPreference(sessionId) {
      var state = react.useState(function () { return backgroundEnabled(sessionId); });
      react.useEffect(function () {
        function update() { state[1](backgroundEnabled(sessionId)); }
        window.addEventListener(BACKGROUND_CHANGED, update);
        window.addEventListener("storage", update);
        update();
        return function () {
          window.removeEventListener(BACKGROUND_CHANGED, update);
          window.removeEventListener("storage", update);
        };
      }, [sessionId]);
      return [state[0], function (enabled) {
        try { window.localStorage.setItem(BACKGROUND_PREF + sessionId, enabled ? "on" : "off"); }
        catch (_) { return; }
        state[1](enabled);
        signalBackgroundChange(sessionId);
      }];
    }

    function characterPath(target) {
      return "/character?" + new URLSearchParams({
        id: target.id, library: target.library, edit: "false",
      }).toString();
    }

    function StarryRoleView(props) {
      var anchor = react.useRef(null);
      react.useLayoutEffect(function () {
        return props.view.mount(props.sessionId, anchor.current);
      }, [props.view, props.sessionId]);
      return reactJsxRuntime.jsx("div", {
        ref: anchor, className: "starry-role-view-anchor", "aria-label": "角色",
      });
    }

    function createRoleViewSeat() {
      var current = null, listeners = new Set();
      function publish(value) {
        current = value;
        listeners.forEach(function (listener) { listener(); });
      }
      return {
        getSnapshot: function () { return current; },
        subscribe: function (listener) {
          listeners.add(listener);
          return function () { listeners.delete(listener); };
        },
        mount: function (sessionId, element) {
          var seat = { sessionId: sessionId, element: element };
          publish(seat);
          return function () { if (current === seat) publish(null); };
        },
      };
    }

    var configDrafts = new Map();
    var configLabels = { preset: "提示词预设", persona: "用户人设", rules: "正则规则", replies: "快捷回复", variables: "变量" };
    var configMacros = ["{{char}}", "{{user}}", "{{persona_description}}", "{{getvar::变量名}}"];

    function configButton(label, run, options) {
      return react.createElement("button", Object.assign({ type: "button", className: "starry-discard", onClick: run }, options), label);
    }

    function configField(label, value, change, rows) {
      return react.createElement("label", null, label, react.createElement(rows ? "textarea" : "input", {
        value: value, rows: rows, onChange: function (event) { change(event.target.value); },
      }));
    }

    function StarryConfigSeat(props) {
      var summary = useRoleSummary(props.sessions.list, props.sessionId);
      var role = appearance(summary);
      var identity = [props.sessionId, summary?.projectionValues?.["starry.role"], role?.library, role?.id].join(":");
      return react.createElement(react.Fragment, null,
        role && react.createElement(StarryRoleVersions, { key: props.sessionId, sessionId: props.sessionId }),
        react.createElement(StarryConfigPanel, Object.assign({ key: identity }, props)));
    }

    function StarryBlankConfigSeat(props) {
      var sessionId = useSelectedSession(props.selection);
      return sessionId ? react.createElement(StarryConfigSeat, Object.assign({}, props, { sessionId: sessionId })) : null;
    }

    function StarryConfigPanel(props) {
      var h = react.createElement;
      var [view, setView] = react.useState(null);
      var [dirty, setDirty] = react.useState(null);
      var [pane, setPane] = react.useState("preset");
      var [selected, select] = react.useState(0);
      var [status, setStatus] = react.useState("");
      var [work, setWork] = react.useState(false);
      var [preview, setPreview] = react.useState(null);
      var [sample, setSample] = react.useState("");
      var [sampleResult, setSampleResult] = react.useState(null);
      var [cardId, setCardId] = react.useState("");
      var [copyText, setCopyText] = react.useState(null);
      var [imported, setImported] = react.useState(null);
      var [draftDefaults, setDraftDefaults] = react.useState(null);
      var active = react.useRef(null);
      var file = react.useRef(null);
      var draft = dirty || view && view.applied;
      var cacheKey = view && [props.sessionId, view.scope, view.selection].join(":");
      var section = draft && draft[pane];
      var rows = !draft ? [] : pane === "preset" ? section && section.blocks || [] : Array.isArray(section) ? section : [];
      var item = rows[selected];

      var call = react.useCallback(async function (signal, data) {
        return await props.sessions.using(props.sessionId, { source: "controllerOperation" }, async function (reference) {
          await reference.ready;
          signal.throwIfAborted();
          var response = await fetch("api/starry.conversation-config?session=" + encodeURIComponent(props.sessionId), {
            credentials: "same-origin", cache: "no-store", signal: signal,
            ...(data ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) } : {}),
          });
          var payload = await response.json();
          if (!response.ok) throw new Error(payload.message || "无法读取对话配置");
          return payload;
        });
      }, [props.sessions, props.sessionId]);

      var read = react.useCallback(async function (controller) {
        try {
          var data = await call(controller.signal);
          if (controller.signal.aborted) return;
          var key = [props.sessionId, data.scope, data.selection].join(":");
          var saved = configDrafts.get(key);
          setView(data);
          setDirty(saved ? saved.value : null);
          setDraftDefaults(saved ? saved.defaults : null);
          setStatus(saved && saved.revision !== data.sessionRevision ? "已应用版本有更新；请比对保留的草稿后再应用。" : "");
        } catch (error) {
          if (!controller.signal.aborted) {
            setView(null);
            setPreview(null);
            setStatus(error.message);
          }
        }
      }, [call, props.sessionId]);

      react.useEffect(function () {
        var controller = new AbortController();
        active.current = controller;
        void read(controller);
        return function () { controller.abort(); active.current = null; };
      }, [read]);

      function cache(value, defaults) {
        if (!value && !defaults) { configDrafts.delete(cacheKey); return; }
        configDrafts.delete(cacheKey);
        configDrafts.set(cacheKey, { value: value, defaults: defaults, revision: view.sessionRevision });
        if (configDrafts.size > 80) configDrafts.delete(configDrafts.keys().next().value);
      }
      function edit(value) { setDirty(value); cache(value, draftDefaults); }
      function editDefaults(value) { setDraftDefaults(value); cache(dirty, value); }
      function setSection(value) { edit(Object.assign({}, draft, { [pane]: value })); }
      function setRows(value) { setSection(pane === "preset" ? Object.assign({}, section, { blocks: value }) : value); }
      function update(index, values) { setRows(rows.map(function (entry, at) { return at === index ? Object.assign({}, entry, values) : entry; })); }
      function navigate(next) { setPane(next); select(0); setSampleResult(null); setCopyText(null); }
      async function action(name, value, extra, receive) {
        var controller = active.current;
        if (!controller || controller.signal.aborted || work || !view) return;
        setWork(true); setStatus("");
        try {
          var data = await call(controller.signal, Object.assign({ action: name, value: value, selection: view.selection,
            revision: name === "apply" ? view.sessionRevision : view.libraryRevision, sessionRevision: view.sessionRevision }, extra));
          if (controller.signal.aborted) return;
          if (receive) receive(data);
          else {
            setView(data);
            if (name === "apply") edit(null);
            if (name === "defaults") editDefaults(null);
            setStatus(name === "apply" ? "已应用，下次发送时使用。" : "已保存。");
          }
        } catch (error) {
          if (!controller.signal.aborted) setStatus(error.message);
        } finally {
          if (!controller.signal.aborted) setWork(false);
        }
      }
      function libraryPicker(kind, label) {
        var entries = view.library[kind + "s"];
        return h("details", null, h("summary", null, label),
          entries.length ? entries.map(function (entry) {
            return h("div", { className: "starry-config-row", key: entry.id },
              configButton(entry.value.name, function () { setSection(entry.value); select(0); }),
              configButton("删除", function () { void action("delete-" + kind, entry.id); }, { disabled: work, "aria-label": "删除 " + entry.value.name }));
          }) : h("p", null, "还没有保存的条目。"));
      }
      function macroHelp(value, change) {
        return h("details", null, h("summary", null, "宏帮助"),
          h("div", { className: "starry-config-row" }, configMacros.map(function (macro) {
            return configButton(macro, function () { change(value + macro); }, { key: macro, title: "追加到正文" });
          })), h("small", null, "依次对应角色名、用户人设名、人设描述、指定变量。将「变量名」换成实际键，再用生效预览试展开。"));
      }
      function showPreview(useDraft) {
        void action("preview", useDraft ? draft : undefined, {}, function (data) { setPreview(Object.assign({ draft: useDraft }, data)); });
      }
      function download() {
        var url = URL.createObjectURL(new Blob([JSON.stringify({ format: "starry-dsh-preset", preset: section }, null, 2)], { type: "application/json" }));
        var anchor = document.createElement("a");
        anchor.href = url; anchor.download = "Starry-提示词预设.json"; anchor.click();
        setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
      }
      async function importFile(event) {
        var chosen = event.target.files[0]; event.target.value = "";
        if (!chosen) return;
        var signal = active.current && active.current.signal;
        try {
          if (chosen.size > 384 * 1024) throw new Error("预设文件过大");
          var body = JSON.parse(await chosen.text());
          if (!body || body.format !== "starry-dsh-preset" || !body.preset || typeof body.preset.name !== "string" ||
            !Array.isArray(body.preset.blocks)) throw new Error("请选择 Starry DSH 导出的预设 JSON");
          if (signal && !signal.aborted) setImported(body.preset);
        } catch (error) {
          if (signal && !signal.aborted) setStatus(error.message);
        }
      }
      async function copy(value) {
        try { await navigator.clipboard.writeText(value); setStatus("已复制，回到对话即可粘贴。"); }
        catch { setCopyText(value); }
      }
      function addRow() {
        var values = { preset: { name: "新分段", text: "", enabled: true }, rules: { name: "新规则", pattern: "", flags: "g", replacement: "", enabled: false },
          replies: { name: "新快捷回复", group: "", text: "", enabled: false }, variables: { name: "", value: "" } };
        setRows(rows.concat(values[pane])); select(rows.length);
      }
      function rowEditor() {
        if (!item) return h("p", null, "选择或添加条目。");
        return h("div", { className: "starry-config-editor" },
          configField(pane === "variables" ? "变量名" : "名称", item.name, value => update(selected, { name: value })),
          pane === "preset" && [configField("正文", item.text, value => update(selected, { text: value }), 5), macroHelp(item.text, value => update(selected, { text: value }))],
          pane === "replies" && [configField("分组", item.group, value => update(selected, { group: value })),
            configField("文本", item.text, value => update(selected, { text: value }), 4),
            configButton("复制文本", function () { void copy(item.text); }, { disabled: !item.enabled || !item.text.trim() || item.text.trimStart().startsWith("/") }),
            copyText !== null && h("textarea", { readOnly: true, value: copyText, "aria-label": "手动复制文本" })],
          pane === "variables" && configField("会话覆盖值", item.value, value => update(selected, { value: value })),
          pane === "rules" && [configField("查找表达式", item.pattern, value => update(selected, { pattern: value })), configField("标志", item.flags, value => update(selected, { flags: value })),
            configField("替换为", item.replacement, value => update(selected, { replacement: value })),
            h("small", null, "范围：预设分段文本；匹配全部命中。"),
            configField("试跑样例", sample, setSample, 2),
            configButton("试跑规则", function () { void action("test", undefined, { rule: item, sample: sample }, data => setSampleResult(data.text)); }, { disabled: work }),
            sampleResult !== null && h("pre", null, sampleResult || "（空文本）")]);
      }
      function rowList() {
        return h("div", { className: "starry-config-split" }, h("div", { className: "starry-config-list" },
          rows.map(function (entry, index) {
            function swap(delta) {
              var next = rows.slice(), target = index + delta;
              [next[index], next[target]] = [next[target], next[index]];
              setRows(next); select(target);
            }
            return h("div", { className: "starry-config-row", key: index },
              configButton((pane === "replies" && entry.group ? entry.group + " / " : "") + (entry.name || "未命名"),
                function () { select(index); setSampleResult(null); setCopyText(null); }, { "aria-pressed": index === selected }),
              Object.hasOwn(entry, "enabled") && h("label", { className: "starry-config-toggle" },
                h("input", { type: "checkbox", checked: entry.enabled, onChange: event => update(index, { enabled: event.target.checked }) }), "启用"),
              h("details", null, h("summary", { "aria-label": "更多操作" }, "…"), h("div", { className: "starry-config-row" },
                (pane === "rules" || pane === "preset") && [configButton("上移", () => swap(-1), { disabled: index === 0 }), configButton("下移", () => swap(1), { disabled: index === rows.length - 1 })],
                configButton(pane === "variables" ? "移除覆盖" : "删除", function () { setRows(rows.filter((_, at) => at !== index)); select(0); }))));
          }), configButton(pane === "preset" ? "添加分段" : "添加条目", addRow)),
        rowEditor());
      }
      function variableDefaults() {
        var entries = draftDefaults || view.library.defaults;
        return h("details", null, h("summary", null, "本地默认值"),
          h("p", null, "单独保存；同账号下未覆盖同名变量的会话会在下次发送时读到新值。"),
          entries.map(function (entry, index) {
            function change(key, value) { editDefaults(entries.map((other, at) => at === index ? Object.assign({}, other, { [key]: value }) : other)); }
            return h("div", { className: "starry-config-row", key: index },
              configField("名称", entry.name, value => change("name", value)),
              configField("默认值", entry.value, value => change("value", value)),
              h("small", null, draft.variables.some(other => other.name === entry.name) ? "本会话已覆盖" : "本会话读取默认值"),
              configButton("删除默认值", () => editDefaults(entries.filter((_, at) => at !== index))));
          }), h("div", { className: "starry-config-row" },
            configButton("添加默认值", () => editDefaults(entries.concat({ name: "", value: "" }))),
            configButton("保存本地默认值", () => { void action("defaults", entries); }, { disabled: work || !draftDefaults })));
      }

      return h("section", { className: "starry-config" },
        h("header", { className: "starry-config-bar" }, h("div", null, h("h2", null, "对话配置"), h("p", null, "配置保存在 DSH 宿主，仅用于你的角色会话。")),
          h("div", { className: "starry-config-row" },
            view && configButton("生效预览", () => showPreview(false), { disabled: work }),
            props.back && configButton("返回对话", props.back))),
        status && h("p", { role: "status" }, status),
        !view ? (status ? configButton("重新读取", () => { if (active.current) void read(active.current); }) : h("p", null, "正在读取本地配置…")) : h(react.Fragment, null,
          h("div", { className: "starry-config-summary", "aria-label": "已经应用的配置" },
            [["提示词预设", view.applied.preset?.name || "未选用"], ["我扮演", view.applied.persona?.name || "引航者"],
              ["正则规则", view.applied.rules.filter(entry => entry.enabled).length + " 条启用"],
              ["会话变量", view.applied.variables.length + " 个覆盖值"]].map(([label, value]) => h("div", { key: label }, h("small", null, label), h("strong", null, value)))),
          preview && h("div", { className: "starry-config-preview" }, h("div", { className: "starry-config-bar" }, h("h3", null, preview.draft ? "草稿预览" : "已应用配置预览"), configButton("关闭预览", () => setPreview(null))),
            h("p", null, "我扮演：" + preview.user + "。这里只显示 Starry 配置片段。"), preview.description && h("pre", null, preview.description),
            preview.blocks.map((block, index) => h("pre", { key: index }, "【" + block.name + "】\n" + block.text)),
            preview.warnings.length > 0 && h("pre", null, preview.warnings.join("\n"))),
          h("div", { className: "starry-config-work" },
            h("nav", { className: "starry-config-nav", "aria-label": "配置分类" }, Object.keys(configLabels).map(key => h(react.Fragment, { key: key },
              key === "variables" && h("small", null, "会话工具"), configButton(configLabels[key], () => navigate(key), { "aria-current": pane === key, disabled: work })))),
            h("div", { className: "starry-config-main" },
              h("h3", null, configLabels[pane]),
              h("fieldset", { disabled: work, style: { display: "grid", gap: 8, minWidth: 0, margin: 0, padding: 0, border: 0 } },
                pane === "preset" && h(react.Fragment, null, libraryPicker("preset", "从本地预设库选用"),
                  h("div", { className: "starry-config-row" },
                    configButton("新建预设", () => { setSection({ name: "新预设", blocks: [] }); select(0); }),
                    h("details", null, h("summary", null, "更多预设操作"), h("div", { className: "starry-config-row" },
                      configButton("导入", () => file.current.click()), configButton("导出", download, { disabled: !section }),
                      configButton("另存为本地预设", () => { void action("save-preset", section); }, { disabled: !section }),
                      configButton("将已应用预设设为新会话默认", () => { void action("starter"); }, { disabled: !view.applied.preset }),
                      view.library.starter && configButton("清除默认预设", () => { void action("starter", undefined, { clear: true }); }))),
                    h("input", { hidden: true, type: "file", accept: ".json,application/json", onChange: importFile, ref: file })),
                  view.library.starter && h("small", null, "新会话默认：" + view.library.starter.name),
                  imported && h("div", { className: "starry-config-row" }, h("span", null, imported.name + " · " + imported.blocks.length + " 个分段"),
                    configButton("存入本地预设库", () => { void action("save-preset", imported, {}, data => { setImported(null); setView(data); setStatus("已导入，可从本地预设库选择。"); }); }), configButton("取消导入", () => setImported(null))),
                  section && [configField("预设名称", section.name, name => setSection(Object.assign({}, section, { name: name }))), rowList(), configButton("本会话不使用预设", () => setSection(null))]),
                pane === "persona" && h(react.Fragment, null, libraryPicker("persona", "从本地人设库选用"),
                  h("div", { className: "starry-config-row" }, configButton("新建人设", () => setSection({ name: "新人设", description: "" })),
                    h("details", null, h("summary", null, "从角色卡生成"),
                      configField("角色卡 ID（留空使用当前角色）", cardId, setCardId),
                      configButton("复制名称与描述", () => { void action("convert", undefined, { cardId: cardId }, data => {
                        setSection(data.persona);
                        setStatus(/\{\{\s*(?:char|user)\s*\}\}/i.test(data.persona.description) ? "人设含身份宏，请核对角色与用户的指代，再应用到会话。" : "已复制到草稿，可以先修改再应用。");
                      }); }))),
                  section && [configField("用户人设名称", section.name, name => setSection(Object.assign({}, section, { name: name }))),
                    configField("用户人设描述", section.description, value => setSection(Object.assign({}, section, { description: value })), 4),
                    macroHelp(section.description, value => setSection(Object.assign({}, section, { description: value }))),
                    h("div", { className: "starry-config-row" }, configButton("另存为本地人设", () => { void action("save-persona", section); }),
                      configButton("本会话不使用人设", () => setSection(null)))]),
                ["rules", "replies", "variables"].includes(pane) && rowList(), pane === "variables" && variableDefaults(),
                pane === "replies" && h("small", null, "在这里复制纯文本，切回对话后粘贴。快捷回复不会自动发送。")),
              h("footer", { className: "starry-config-bar starry-config-footer" }, h("small", null, dirty ? "有未应用的会话修改" : "当前配置已应用"),
                h("div", { className: "starry-config-row" }, configButton("预览草稿", () => showPreview(true), { disabled: !dirty || work }),
                  configButton("放弃修改", () => edit(null), { disabled: !dirty || work }),
                  configButton("应用到本会话", () => { void action("apply", draft); }, { className: "starry-save", disabled: !dirty || work }),
                  configButton("重新读取", () => { if (active.current) void read(active.current); }, { disabled: work })))))));
    }

    function useSelectedSession(selection) {
      return react.useSyncExternalStore(
        function (listener) { return selection.subscribe(listener); },
        function () { return selection.getSnapshot().sessionId; });
    }

    function StarryRoleUseStatus(props) {
      var status = react.useState(null);
      react.useEffect(function () {
        if (!props.sessionId || !props.active) return;
        var controller = new AbortController();
        async function refresh() {
          if (document.hidden || controller.signal.aborted) return;
          try {
            var response = await fetch("api/starry.role-selection?session=" + encodeURIComponent(props.sessionId),
              { signal: controller.signal, cache: "no-store" });
            var data = response.ok ? await response.json() : null;
            if (!controller.signal.aborted) status[1](data);
          } catch (_) { /* Keep the latest known status during a host reconnect. */ }
        }
        void refresh();
        var timer = setInterval(refresh, 5000);
        document.addEventListener("visibilitychange", refresh);
        return function () {
          controller.abort();
          clearInterval(timer);
          document.removeEventListener("visibilitychange", refresh);
        };
      }, [props.sessionId, props.active]);
      var data = status[0];
      return data && reactJsxRuntime.jsx("span", {
        role: "status", className: "starry-role-use-status", children: [
          data.snapshot && "角色保存版 " + data.snapshot.characterVersion,
          data.status && (data.snapshot ? " · " : "") + data.status.message,
        ],
      });
    }

    function StarryRoleVersions(props) {
      var h = react.createElement;
      var [versions, setVersions] = react.useState([]);
      var [cursor, setCursor] = react.useState("");
      var [page, setPage] = react.useState(null);
      var [workspace, setWorkspace] = react.useState("");
      var [task, setTask] = react.useState(null);
      var running = react.useRef(false);
      var request = react.useRef(null);
      async function run(action) {
        if (running.current) return;
        running.current = true;
        try { await action(); }
        catch (error) { setTask({ message: error.message, error: true }); }
        finally { running.current = false; }
      }
      function progress(result) {
        setTask({ message: result.message, authorizationUrl: result.authorizationUrl, busy: true });
      }
      async function prepare(snapshotId, create) {
        var key = JSON.stringify([snapshotId || null, create, workspace]);
        var id = request.current?.key === key ? request.current.id : window.crypto.randomUUID();
        request.current = { id: id, key: key };
        progress({ message: "正在准备角色…" });
        if (create) {
          if (!createRoleConversationFromSession) throw new Error("DSH 会话服务尚未准备好");
          await createRoleConversationFromSession(props.sessionId, id, progress, snapshotId, workspace || undefined);
          request.current = null;
          setTask(null);
          return;
        }
        var result = await awaitRoleOperation({ action: "start", kind: "update", requestId: id,
          sourceId: props.sessionId, snapshotId: snapshotId }, progress);
        if (result.status === "committed") {
          request.current = null;
          setTask({ message: "角色已更新，下个新回合生效" });
          roleChanged(props.sessionId);
          return;
        }
        if (result.status !== "prepared") throw new Error("角色版本未准备完成");
        setTask({ preview: result });
      }
      async function list(after) {
        var result = await roleOperation({ action: "versions", sourceId: props.sessionId, cursor: after });
        setVersions(previous => after && !result.reset
          ? Array.from(new Map(previous.concat(result.items).map(item => [item.id, item])).values()) : result.items);
        setCursor(result.nextCursor);
        setPage(result);
        if (result.mode === "online" && result.sourceTitle) props.onSourceTitle?.(result.sourceTitle);
        setTask(null);
      }
      function bookLabel(state) {
        if (!state) return "无";
        return [state.version ? "保存版 " + state.version : "无正文",
          state.order ? "第 " + state.order + " 本" : null,
          ...state.bindings.map(binding => (binding.enabled ? "启用" : "停用")
            + (binding.order === undefined ? "" : "（顺序 " + binding.order + "）"))].filter(Boolean).join("、");
      }
      function skillLabel(state) {
        if (!state) return "无";
        return [state.enabled ? "启用" : "停用", state.required ? "必要" : "可选",
          { always: "始终触发", on_demand: "按需触发", manual: "手动触发" }[state.activation],
          "顺序 " + state.order, state.purpose].filter(Boolean).join("、");
      }
      function changes(rows, describe, priorAvailable) {
        if (!rows?.length) return h("p", null, priorAvailable ? "无变化" : "候选版本无对应条目");
        return h("ul", null, rows.map(row => {
          var before = describe(row.before), after = describe(row.after);
          return h("li", { key: row.id }, row.name + "：" + (!priorAvailable ? after
            : before === after ? after + "；内容或其他配置有变化" : before + " → " + after));
        }));
      }
      return h("details", { className: "starry-role-progress" },
        h("summary", null, "角色版本"),
        h(StarryRoleUseStatus, { sessionId: props.sessionId, active: true }),
        !props.newOnly && h("button", { disabled: task?.busy || page?.mode === "offline", onClick: function () { void run(function () { return prepare(undefined, false); }); } }, "准备最新版本"),
        h("button", { disabled: task?.busy, onClick: function () { void run(function () { return list(""); }); } },
          page ? "刷新版本" : "查看已有版本"),
        cursor && h("button", { disabled: task?.busy, onClick: function () { void run(function () { return list(cursor); }); } }, "查看更多"),
        page?.mode === "offline" && h("p", { role: "status" }, versions.length
          ? "Starry 暂不可达，仅显示本机已下载且离线授权有效的版本。" : "Starry 暂不可达，本机没有可离线使用的版本。"),
        page?.sourceVersion && h("p", null, "源角色卡保存版 " + page.sourceVersion
          + (page.activeVersion && page.activeVersion !== page.sourceVersion ? "；此会话仍使用保存版 " + page.activeVersion : "")),
        props.newOnly && h("label", null, "新会话工作区", h("select", {
          value: workspace, onChange: function (event) { setWorkspace(event.target.value); },
        }, h("option", { value: "" }, "沿用原会话"),
        h("option", { value: DEDICATED_ROLE_WORKSPACE }, "使用角色专用工作区"),
        ...(props.workspaces || []).map(function (item) {
          return h("option", { key: item.workspaceId, value: item.workspaceId }, item.title || item.path);
        }))),
        props.newOnly && h("button", { disabled: task?.busy || page?.mode === "offline", onClick: function () { void run(function () { return prepare(undefined, true); }); } }, "用最新版新建"),
        versions.map(function (version) {
          return h("div", { key: version.id },
            h("span", { title: version.id }, ["角色卡保存版 " + version.characterVersion,
              "快照 " + version.id.slice(0, 10), version.id === page?.activeId ? "此会话正在使用" : null,
              version.createdAt ? new Date(version.createdAt).toLocaleString() : null,
              version.offlineUntil ? "可离线至 " + new Date(version.offlineUntil).toLocaleString()
                : version.cached ? "本机有缓存" : null].filter(Boolean).join(" · ")),
            h("button", { disabled: task?.busy, onClick: function () { void run(async function () {
              await navigator.clipboard.writeText(version.id);
              setTask({ message: "已复制快照 ID" });
            }); } }, "复制快照 ID"),
            h("button", { disabled: task?.busy, onClick: function () { void run(function () { return prepare(version.id, true); }); } }, "用此版新建"),
            !props.newOnly && h("button", { disabled: task?.busy, onClick: function () { void run(function () { return prepare(version.id, false); }); } }, "准备应用"));
        }),
        task?.preview && h("div", null,
          h("p", null, (task.preview.currentVersion ? "角色卡保存版 " + task.preview.currentVersion : "历史版本未认证")
            + " → 保存版 " + task.preview.characterVersion),
          !task.preview.priorAvailable && h("p", null, "本机无法核对原快照，以下列出候选版本的内容。"),
          h("strong", null, "世界书及绑定"), changes(task.preview.books, bookLabel, task.preview.priorAvailable),
          h("strong", null, "角色 Skill"), changes(task.preview.skills, skillLabel, task.preview.priorAvailable),
          task.preview.unavailable?.length ? h("ul", null, task.preview.unavailable.map(item =>
            h("li", { key: item.id }, "可选 Skill「" + item.name + "」将停用：" + item.reason))) : null,
          h("p", null, "保留聊天历史" + (task.preview.localConfig?.length ? "和本地配置：" + task.preview.localConfig.join("、") : "与本地配置")
            + "。模型仍可能从旧聊天读到旧设定。"),
          h("button", { onClick: function () { void run(async function () {
            var result = await awaitRoleOperation({ action: "apply", requestId: request.current.id }, progress);
            if (result.status !== "committed") throw new Error("角色更新尚未完成，请重试");
            request.current = null;
            roleChanged(props.sessionId);
            setPage(null);
            setVersions([]);
            setCursor("");
            setTask({ message: "角色已更新，下个新回合生效" });
          }); } }, "应用到下个回合")),
        task?.message && h("p", { role: task.error ? "alert" : "status" }, task.message),
        task?.authorizationUrl && h(StarryConsent, { url: task.authorizationUrl, origin: new URL(readWebUrl()).origin,
          onClose: function () {
            var current = request.current;
            request.current = null;
            if (current && cancelRoleConversation) void cancelRoleConversation(current.id).catch(function (error) {
              setTask({ message: error.message, error: true });
            });
          }, onError: function (error) { setTask({ message: error.message, error: true }); } }));
    }

    function StarryRolePageContent(props) {
      var sessionId = props.sessionId;
      var summary = useRoleSummary(props.sessions, sessionId);
      var target = appearance(summary);
      var enabled = useBackgroundPreference(sessionId);
      react.useEffect(function () {
        if (props.active) return function () { signalBackgroundChange(sessionId); };
      }, [sessionId, props.active]);
      var back = props.back ? reactJsxRuntime.jsx("button", {
        type: "button", onClick: props.back, children: "返回对话",
      }) : null;
      if (!target) return reactJsxRuntime.jsxs("div", {
        className: "starry-role-unavailable",
        children: [back, reactJsxRuntime.jsx("p", {
          role: "status", children: isRoleSession(summary)
            ? "角色需要重新准备，请从 Starry 角色页重新开始对话。"
            : "当前会话未关联角色。请从 Starry 角色详情页开始角色对话。",
        })],
      });
      return reactJsxRuntime.jsx(StarryWebPage, {
        path: characterPath(target), focused: true, label: "Starry", active: props.active,
        toolbarAction: [back, reactJsxRuntime.jsx(StarryRoleUseStatus, {
          sessionId: props.sessionId, active: props.active,
        }), reactJsxRuntime.jsx("button", {
          type: "button", "aria-pressed": enabled[0],
          onClick: function () { enabled[1](!enabled[0]); },
          children: "显示会话背景",
        })].filter(Boolean),
      });
    }

    function StarryWindowLayer(props) {
      var sessionId = useSelectedSession(props.selection);
      var panel = props.usePanelInfo(function (value) { return value.activePanelId; });
      var anchor = react.useRef(null);
      var frame = react.useState(null);
      var retained = react.useState(null);
      var seat = react.useSyncExternalStore(props.view.subscribe, props.view.getSnapshot);
      var bounds = react.useState(null);
      var fallback = panel === ROLE_PANEL;
      var native = panel === null && seat && seat.sessionId === sessionId;
      var visible = fallback || native;
      react.useEffect(function () {
        var overlay = anchor.current && anchor.current.closest("[data-shell-overlay]");
        var parent = overlay && overlay.parentElement;
        if (parent && parent.matches(".PIRFFq_frame")) frame[1](parent);
      }, []);
      react.useLayoutEffect(function () {
        if (!native || !frame[0] || !seat.element) {
          bounds[1](null);
          return;
        }
        var element = seat.element, parent = frame[0];
        function measure() {
          var rect = element.getBoundingClientRect(), base = parent.getBoundingClientRect();
          bounds[1]({ position: "absolute", gridArea: "auto",
            left: rect.left - base.left + parent.scrollLeft,
            top: rect.top - base.top + parent.scrollTop,
            width: rect.width, height: rect.height });
        }
        measure();
        var observer = new ResizeObserver(measure);
        observer.observe(element);
        observer.observe(parent);
        window.addEventListener("resize", measure);
        window.addEventListener("scroll", measure, true);
        return function () {
          observer.disconnect();
          window.removeEventListener("resize", measure);
          window.removeEventListener("scroll", measure, true);
        };
      }, [native, seat, frame[0]]);
      react.useLayoutEffect(function () {
        if (visible && sessionId && sessionId !== retained[0]) retained[1](sessionId);
      }, [visible, sessionId, retained[0]]);
      var open = visible && retained[0] === sessionId && (fallback || bounds[0]);
      return reactJsxRuntime.jsxs(react.Fragment, { children: [
        reactJsxRuntime.jsx("span", { ref: anchor, hidden: true }),
        frame[0] && sessionId && (panel === null || panel === ROLE_PANEL)
          ? reactJsxRuntime.jsx(StarryRoleBackdrop, {
            key: sessionId, sessionId: sessionId, sessions: props.sessions, frame: frame[0],
          }) : null,
        frame[0] && retained[0] ? createPortal(reactJsxRuntime.jsx("div", {
          className: "starry-role-page-seat", hidden: !open, style: fallback ? undefined : bounds[0],
          // React 18 forwards this boolean HTML attribute as an unknown string.
          inert: open ? undefined : "",
          children: reactJsxRuntime.jsx(StarryRolePageContent, {
            key: retained[0], sessionId: retained[0], sessions: props.sessions,
            back: fallback ? props.back : null, active: Boolean(open),
          }),
        }), frame[0]) : null,
      ] });
    }

    function StarryRoleBackdrop(props) {
      var sessionId = props.sessionId;
      var target = appearance(useRoleSummary(props.sessions, sessionId));
      var key = target ? sessionId + ":" + target.library + ":" + target.id : null;
      var enabled = useBackgroundPreference(sessionId)[0];
      var image = react.useState(null);
      react.useEffect(function () {
        if (!enabled || !key) {
          image[1](null);
          return;
        }
        var pending, current, etag, timer, restored = false, disposed = false;
        function clear() {
          if (current) URL.revokeObjectURL(current);
          current = null;
          etag = null;
          if (!disposed) image[1](null);
        }
        function cancel() {
          window.clearTimeout(timer);
          if (pending) {
            window.clearTimeout(pending.timeout);
            pending.abort();
            pending = null;
          }
        }
        async function refresh() {
          if (disposed || pending) return;
          window.clearTimeout(timer);
          var request = { controller: new AbortController() }, next;
          pending = request;
          var local = !restored;
          restored = true;
          var requestedEtag = etag, delay = local ? 0 : BACKGROUND_REFRESH;
          try {
            var interrupted = new Promise(function (_resolve, reject) {
              request.abort = function () {
                request.controller.abort();
                reject(request.controller.signal.reason);
              };
              request.timeout = window.setTimeout(request.abort, BACKGROUND_TIMEOUT);
            });
            var result = await Promise.race([interrupted, (async function () {
              var response = await fetch("api/starry.role-background?session=" + encodeURIComponent(sessionId)
                + (local ? "&cache=1" : ""), {
                credentials: "same-origin", cache: "no-store", signal: request.controller.signal,
                headers: requestedEtag ? { "If-None-Match": requestedEtag } : undefined,
              });
              return { response: response, blob: response.status === 200 ? await response.blob() : null };
            })()]);
            var response = result.response, blob = result.blob;
            if (disposed || pending !== request) return;
            if (request.controller.signal.aborted) {
              delay = BACKGROUND_RETRY;
              return;
            }
            if (response.status === 401 || response.status === 403) return;
            if (response.status === 408 || response.status === 429
              || response.status >= 500 && response.status < 600) {
              delay = BACKGROUND_RETRY;
              return;
            }
            if (response.status === 304) {
              if (!current) delay = requestedEtag ? 0 : BACKGROUND_RETRY;
              return;
            }
            if (blob && /^image\/(webp|png|jpeg)$/.test(blob.type)) {
              next = URL.createObjectURL(blob);
              var preview = new window.Image();
              preview.src = next;
              await Promise.race([interrupted, preview.decode()]);
              if (disposed || pending !== request || request.controller.signal.aborted) return;
              var previous = current;
              current = next;
              next = null;
              etag = response.headers.get("etag");
              image[1]({ key: key, url: current });
              if (previous) URL.revokeObjectURL(previous);
            } else if (!local && (response.status === 204 || response.status === 404)) clear();
            else if (response.status !== 204) delay = BACKGROUND_RETRY;
          } catch {
            if (!disposed && pending === request) delay = BACKGROUND_RETRY;
          } finally {
            if (next) URL.revokeObjectURL(next);
            window.clearTimeout(request.timeout);
            if (pending === request) {
              pending = null;
              if (!disposed) timer = window.setTimeout(refresh, delay);
            }
          }
        }
        function changed(event) {
          if (event.detail === sessionId || event.detail === null) {
            cancel();
            if (event.detail === null) {
              clear();
            } else void refresh();
          }
        }
        function visible() {
          if (!document.hidden) void refresh();
        }
        // Wait until the shell has attached this session on the daemon.
        timer = window.setTimeout(refresh, 200);
        window.addEventListener(BACKGROUND_CHANGED, changed);
        window.addEventListener("focus", refresh);
        window.addEventListener("online", refresh);
        document.addEventListener("visibilitychange", visible);
        return function () {
          disposed = true;
          cancel();
          clear();
          window.removeEventListener(BACKGROUND_CHANGED, changed);
          window.removeEventListener("focus", refresh);
          window.removeEventListener("online", refresh);
          document.removeEventListener("visibilitychange", visible);
        };
      }, [sessionId, key, enabled]);
      if (!enabled || !key || !image[0] || image[0].key !== key) return null;
      return createPortal(reactJsxRuntime.jsx("img", {
        className: "starry-role-backdrop", src: image[0].url, alt: "", "aria-hidden": true, draggable: false,
      }), props.frame);
    }

    function RoleWorkspaceIcon() {
      return reactJsxRuntime.jsxs("svg", {
        className: "starry-role-group-icon", width: 16, height: 16, viewBox: "0 0 16 16",
        fill: "none", stroke: "currentColor", strokeWidth: 1, strokeLinecap: "round",
        strokeLinejoin: "round", "aria-hidden": true, focusable: false,
        children: [
          reactJsxRuntime.jsx("circle", { cx: 8, cy: 4.25, r: 2.75,
            fill: "currentColor", fillOpacity: 0.12 }),
          reactJsxRuntime.jsx("path", { d: "M3 14v-1a5 5 0 0 1 10 0v1H3Z",
            fill: "currentColor", fillOpacity: 0.12 }),
        ],
      });
    }

    function RoleAddIcon() {
      return reactJsxRuntime.jsxs("svg", {
        width: 16, height: 16, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor",
        strokeWidth: 1.2, strokeLinecap: "round", strokeLinejoin: "round",
        "aria-hidden": true, focusable: false,
        children: [
          reactJsxRuntime.jsx("circle", { cx: 6.5, cy: 4.25, r: 2.5 }),
          reactJsxRuntime.jsx("path", { d: "M1.75 14v-1a4.75 4.75 0 0 1 9.5 0v1H1.75Z" }),
          reactJsxRuntime.jsx("path", { d: "M12.75 1.5v4M10.75 3.5h4" }),
        ],
      });
    }

    function roleIdentityGroups(snapshot, workspaceSnapshot, pinned, verifiedTitles) {
      var workspacesBySession = new Map();
      for (var workspace of workspaceSnapshot.items || []) {
        for (var id of workspace.sessionIds) {
          workspacesBySession.set(id, workspacesBySession.has(id) ? null : workspace);
        }
      }
      var groups = new Map();
      var sessions = snapshot.ids.map(function (id) { return snapshot.byId[id]; })
        .filter(isRoleSession)
        .sort(function (a, b) {
          var aCurrentBlank = a.blank && a.retainedBy && a.retainedBy.mainView > 0;
          var bCurrentBlank = b.blank && b.retainedBy && b.retainedBy.mainView > 0;
          return Number(Boolean(bCurrentBlank)) - Number(Boolean(aCurrentBlank))
            || Number(pinned.has(b.id)) - Number(pinned.has(a.id))
            || (b.updatedAt || 0) - (a.updatedAt || 0);
        });
      for (var session of sessions) {
        var target = appearance(session);
        var identity = target && typeof target.backendId === "string" && typeof target.accountId === "string" ? target : null;
        var key = identity ? JSON.stringify([identity.backendId, identity.accountId, identity.id]) : "unresolved";
        var group = groups.get(key);
        if (!group) {
          var title = identity ? session.projectionValues["starry.role"] : "待恢复角色会话";
          if (identity) {
            try { title = verifiedTitles.get(key) || window.localStorage.getItem(ROLE_SOURCE_PREF + key) || title; }
            catch (_) { title = verifiedTitles.get(key) || title; }
          }
          group = { key: key, identity: identity, workspaces: workspacesBySession,
            title: title, sessions: [],
            preferenceSessions: [] };
          groups.set(key, group);
        }
        group.sessions.push(session);
        group.preferenceSessions.push(session.id);
      }
      var names = new Map();
      for (var item of groups.values()) names.set(item.title, (names.get(item.title) || 0) + 1);
      return Array.from(groups.values(), function (group) {
        if (group.identity && names.get(group.title) > 1) {
          var identity = group.identity;
          group.source = new URL(identity.backendId).host + " · " + identity.accountId + " · " + identity.id.slice(0, 8);
        }
        return group;
      });
    }

    function isDedicatedRoleWorkspace(workspace, snapshot) {
      return typeof workspace.path === "string"
        && /\/Starry\/角色工作区\/[a-f0-9]{64}$/.test(workspace.path.replace(/\\/g, "/"))
        && workspace.sessionIds.every(function (id) { return isRoleSession(snapshot.byId[id]); });
    }

    function StarryRoleGroup(props) {
      var group = props.group;
      var allSessions = group.allSessions || group.sessions;
      var active = allSessions.find(function (session) {
        return !props.panelActive && session.retainedBy && session.retainedBy.mainView > 0;
      });
      var expanded = react.useState(function () {
        try {
          var saved = window.localStorage.getItem(ROLE_GROUP_PREF + group.key);
          if (saved === null && group.identity) {
            var oldPreference = function (key) {
              return window.localStorage.getItem(OLD_ROLE_GROUP_PREF + JSON.stringify(
                [key, group.identity.library, group.identity.id]));
            };
            var previous = group.preferenceSessions.map(function (sessionId) {
              var workspace = group.workspaces.get(sessionId);
              // A formerly detached session had its own group even if it has since been attached.
              return oldPreference(sessionId) || (workspace && oldPreference(workspace.workspaceId));
            });
            if (previous.some(function (value) { return value === "open" || value === "closed"; })) {
              saved = previous.every(function (value) { return value === "closed"; }) ? "closed" : "open";
              window.localStorage.setItem(ROLE_GROUP_PREF + group.key, saved);
            }
          }
          return Boolean(active) || saved !== "closed";
        }
        catch (_) { return true; }
      });
      var watermark = react.useState(5);
      var showDrafts = react.useState(false);
      var pending = react.useState(null);
      var showOptions = react.useState(false);
      var searching = Boolean(props.query && props.query.trim());
      var recentId;
      try { recentId = window.localStorage.getItem(ROLE_LAST_OPEN + group.key); } catch (_) { /* storage unavailable */ }
      var sourceSession = active || allSessions.find(function (session) {
        return session.id === recentId && !props.archived.has(session.id);
      }) || allSessions.reduce(function (recent, session) {
        if (props.archived.has(session.id)) return recent;
        return !recent || (session.updatedAt || 0) > (recent.updatedAt || 0) ? session : recent;
      }, null) || group.sessions[0];
      var coverSession = group.identity && group.preferenceSessions[0];
      var [cover, setCover] = react.useState(null);
      react.useEffect(function () {
        if (!coverSession) return;
        var controller;
        var coverUrl;
        var stopped = false;
        function publish(next) {
          if (coverUrl) window.URL.revokeObjectURL(coverUrl);
          coverUrl = next;
          setCover(next ? { key: group.key, url: next } : null);
        }
        async function refresh() {
          if (controller) controller.abort();
          var attempt = controller = new AbortController();
          try {
            var response = await fetch("api/starry.role-source?session=" + encodeURIComponent(coverSession),
              { signal: attempt.signal, credentials: "same-origin", cache: "no-store" });
            if (stopped || attempt.signal.aborted) return;
            if (response.ok) {
              var title = response.headers.get("x-starry-role-title");
              if (title) props.onSourceTitle(group.key, decodeURIComponent(title));
              if (response.status === 204) { publish(null); return; }
              var image = await response.blob();
              if (!stopped && !attempt.signal.aborted) publish(window.URL.createObjectURL(image));
            } else if ([401, 403, 404].includes(response.status)) publish(null);
          } catch (_) { /* retain the last verified image during a temporary outage */ }
        }
        setCover(null);
        void refresh();
        function invalidate(event) {
          if (event.detail) return;
          publish(null);
          void refresh();
        }
        window.addEventListener(BACKGROUND_CHANGED, invalidate);
        var timer = window.setInterval(refresh, BACKGROUND_REFRESH);
        return function () {
          stopped = true;
          controller?.abort();
          window.clearInterval(timer);
          window.removeEventListener(BACKGROUND_CHANGED, invalidate);
          if (coverUrl) window.URL.revokeObjectURL(coverUrl);
        };
      }, [group.key, coverSession]);
      var sourceWorkspace = sourceSession && group.workspaces.get(sourceSession.id);
      var canCreate = props.useWorkspaceAccess(sourceWorkspace && sourceWorkspace.workspaceId, "session/create");
      react.useEffect(function () {
        if (active) expanded[1](true);
      }, [active && active.id]);
      var index = 0, required = 5;
      for (var session of group.sessions) {
        if (session.blank) continue;
        index++;
        var activity = props.activity.get(session.id);
        if (index <= 50 && (activity.running || activity.childrenRunning || activity.pending
          || activity.completed || session.id === (active && active.id))) required = Math.max(required, index);
      }
      if (expanded[0] && required > watermark[0]) watermark[1](required);
      var limit = expanded[0] ? Math.max(required, watermark[0]) : watermark[0];
      var count = 0;
      var primaryDraft = group.sessions.find(function (session) { return session.blank; });
      var draftCount = group.sessions.filter(function (session) { return session.blank; }).length;
      var visible = group.sessions.filter(function (session) {
        return session.blank ? showDrafts[0] || session === primaryDraft || session === active || props.archivedFilter === "only"
          : ++count <= limit;
      });
      var hidden = Math.max(0, count - limit);
      var task = pending[0];
      async function create() {
        if (task && !task.error) return;
        var requestId = task && task.error && !cancelledConversations.has(task.requestId)
          ? task.requestId : window.crypto.randomUUID();
        expanded[1](true);
        pending[1]({ requestId: requestId, message: "正在准备角色…" });
        try {
          if (!createRoleConversationFromSession) throw new Error("DSH 会话服务尚未准备好");
          await createRoleConversationFromSession(sourceSession.id, requestId, async function (progress) {
            pending[1]({ requestId: requestId, message: progress.message,
              authorizationUrl: progress.authorizationUrl });
          });
          expanded[1](true);
          pending[1](null);
        } catch (error) {
          pending[1]({ requestId: requestId, message: error.message || "角色准备失败", error: true });
        }
      }
      return reactJsxRuntime.jsxs("details", {
        className: "starry-role-group", open: searching || expanded[0],
        onToggle: function (event) {
          if (searching) return;
          var open = event.currentTarget.open;
          expanded[1](open);
          if (!open) watermark[1](5);
          try { window.localStorage.setItem(ROLE_GROUP_PREF + group.key, open ? "open" : "closed"); }
          catch (_) { return; }
        },
        children: [
          reactJsxRuntime.jsxs("summary", {
            title: group.source || group.title, "aria-label": group.title + "，" + group.sessions.length + " 个会话",
            children: [
              reactJsxRuntime.jsx("span", { className: "starry-role-slot starry-role-person",
                children: cover && cover.key === group.key
                  ? reactJsxRuntime.jsx("img", { className: "starry-role-cover", src: cover.url, alt: "" })
                  : reactJsxRuntime.jsx(RoleWorkspaceIcon, {}) }),
              reactJsxRuntime.jsx("span", { className: "starry-role-slot starry-role-expand",
                children: reactJsxRuntime.jsx(primitives.IconTriangleRightFillRegular, {}) }),
              reactJsxRuntime.jsx("span", { className: "starry-role-group-label",
                children: group.source ? group.title + " · " + group.source : group.title }),
              reactJsxRuntime.jsxs("span", { className: "starry-role-actions",
                onClick: function (event) { event.stopPropagation(); event.preventDefault(); },
                children: [
                  group.identity && canCreate && reactJsxRuntime.jsx("button", { type: "button", className: "starry-role-menu",
                    title: "新建会话", "aria-label": group.title + "：新建会话",
                    disabled: Boolean(task && !task.error),
                    onClick: function (event) { event.preventDefault(); event.stopPropagation(); void create(); },
                    children: reactJsxRuntime.jsx(primitives.IconNewChatOutlineRegular, { size: 14 }),
                  }),
                  group.identity && reactJsxRuntime.jsx("button", { type: "button", className: "starry-role-menu",
                    title: "更多角色操作", "aria-label": group.title + "：更多角色操作", "aria-expanded": showOptions[0],
                    onClick: function (event) { event.preventDefault(); event.stopPropagation(); expanded[1](true); showOptions[1](!showOptions[0]); },
                    children: "…",
                  }),
                ],
              }),
            ],
          }),
          showOptions[0] && sourceSession && reactJsxRuntime.jsxs("div", { className: "starry-role-progress", children: [
            props.onOpenRole && reactJsxRuntime.jsx("button", { type: "button",
              disabled: props.archived.has(sourceSession.id), onClick: function () { props.onOpenRole(sourceSession.id); },
              children: "查看角色" }),
            reactJsxRuntime.jsx(StarryRoleVersions, { sessionId: sourceSession.id, newOnly: true,
              workspaces: props.workspaceOptions, onSourceTitle: function (title) { props.onSourceTitle(group.key, title); },
            }, sourceSession.id),
          ] }),
          reactJsxRuntime.jsx("div", { className: "starry-role-group-sessions",
            children: visible.map(function (session) {
              var owner = { sessionId: session.id, displayTitle: session.displayTitle };
              var workspace = group.workspaces.get(session.id);
              var workspaceTitle = workspace
                ? workspace.displayTitle || workspace.title || workspace.path
                : "工作区待修复";
              return reactJsxRuntime.jsxs("div", {
                className: "starry-role-row", title: session.displayTitle,
                "data-pinned": props.pinned.has(session.id),
                "data-archived": props.archived.has(session.id),
                "aria-current": session.id === (active && active.id) ? "page" : undefined,
                children: [
                  reactJsxRuntime.jsx("button", {
                    type: "button", className: "starry-role-title",
                    disabled: props.archived.has(session.id),
                    onClick: function () {
                      if (props.archived.has(session.id)) return;
                      try { window.localStorage.setItem(ROLE_LAST_OPEN + group.key, session.id); } catch (_) { /* still open */ }
                      props.onOpen(session.id);
                    },
                    children: [session.displayTitle, workspaceTitle && reactJsxRuntime.jsx("small", {
                      className: "starry-role-time", title: workspace?.path || session.cwd, children: " · " + workspaceTitle,
                    }, "workspace")],
                  }),
                  reactJsxRuntime.jsxs("span", {
                    className: "starry-role-actions",
                    onClick: function (event) { event.stopPropagation(); },
                    children: props.renderFactorySlot("contextMenu.button", {
                      target: { kind: "session", value: owner },
                      label: session.displayTitle + "：更多操作", className: "starry-role-menu",
                    }),
                  }),
                  reactJsxRuntime.jsx("span", { className: "starry-role-slot", style: { order: -1 },
                    children: !session.blank && !props.archived.has(session.id)
                      ? roleActivityDot(props.activity.get(session.id)) : null }),
                  !session.blank && reactJsxRuntime.jsxs("span", { className: "starry-role-resting", children: [
                    reactJsxRuntime.jsx("span", { className: "starry-role-time",
                      children: props.activity.get(session.id).pending || roleSessionTime(session.updatedAt) }),
                    props.pinned.has(session.id) && !props.archived.has(session.id)
                      ? reactJsxRuntime.jsx(primitives.IconPinFillRegular, { size: 12 }) : null,
                  ] }),
                ],
              }, String(session.id));
            }),
          }),
          draftCount > 1 && props.archivedFilter !== "only" ? reactJsxRuntime.jsx("button", { type: "button",
            className: "starry-role-overflow", "aria-expanded": showDrafts[0],
            onClick: function () { showDrafts[1](!showDrafts[0]); },
            children: showDrafts[0] ? "收起草稿" : "展开其他 " + (draftCount - 1) + " 个草稿",
          }) : null,
          count > required ? reactJsxRuntime.jsx("button", { type: "button",
            className: "starry-role-overflow", "aria-expanded": hidden === 0,
            onClick: function () { watermark[1](hidden === 0 ? required : hidden <= 5 ? Infinity : limit + 5); },
            children: hidden === 0 ? "收起会话" : "展开剩余 " + hidden + " 个会话",
          }) : null,
          task ? reactJsxRuntime.jsx("p", { className: "starry-role-progress",
            role: task.error ? "alert" : "status", children: task.message }) : null,
          task && task.authorizationUrl ? reactJsxRuntime.jsx(StarryConsent, {
            url: task.authorizationUrl, origin: new URL(readWebUrl()).origin,
            key: task.authorizationUrl,
            onClose: function () {
              pending[1]({ requestId: task.requestId, message: "角色准备已取消", error: true });
              if (cancelRoleConversation) void cancelRoleConversation(task.requestId).catch(function (error) {
                pending[1]({ requestId: task.requestId, message: error.message, error: true });
              });
            },
            onError: function (error) { pending[1]({ requestId: task.requestId, message: error.message, error: true }); },
          }) : null,
        ],
      });
    }

    function roleSessionTime(updatedAt) {
      var time = primitives.relativeTime(updatedAt || Date.now(), Date.now());
      return time.unit === "now" ? "刚刚" : time.n + ({ minutes: "分钟", hours: "小时",
        days: "天", months: "个月", years: "年" })[time.unit];
    }

    function roleActivityDot(activity) {
      var state = activity.pending ? "warning" : activity.running || activity.childrenRunning
        ? "ongoing" : activity.completed ? "done" : null;
      return state ? reactJsxRuntime.jsx("span", {
        title: activity.pending || (state === "ongoing" ? "运行中" : "已完成"),
        children: reactJsxRuntime.jsx(primitives.StateDot, { state: state }),
      }) : null;
    }

    function StarryRoleSection(props) {
      var expanded = react.useState(true);
      var [verifiedTitles, setVerifiedTitles] = react.useState(function () { return new Map(); });
      function rememberTitle(key, title) {
        try { window.localStorage.setItem(ROLE_SOURCE_PREF + key, title); } catch (_) { /* memory still updates */ }
        setVerifiedTitles(function (current) {
          return current.get(key) === title ? current : new Map(current).set(key, title);
        });
      }
      var source = props.sessions;
      var snapshot = react.useSyncExternalStore(
        function (listener) { return source.subscribe(listener); },
        function () { return source.getSnapshot(); });
      var workspaceSource = props.workspaces;
      var workspaceSnapshot = react.useSyncExternalStore(
        function (listener) { return workspaceSource.subscribe(listener); },
        function () { return workspaceSource.getSnapshot(); });
      var pinned = new Set(workspaceSnapshot.pinnedSessionIds);
      var archived = new Set(workspaceSnapshot.archivedSessionIds);
      var statuses = props.useSessionStatus(function (value) { return value; });
      var panelActive = props.usePanelInfo(function (value) { return value.activePanelId !== null; });
      var activity = new Map(snapshot.ids.map(function (id) {
        var session = snapshot.byId[id], status = statuses.get(id);
        var children = snapshot.projectionsBySession && snapshot.projectionsBySession[id];
        return [id, { running: status ? status.running : session.running,
          completed: status && status.completionUnread,
          pending: status && status.pendingInteraction && ({
            approval: "等待批准", "plan-review": "等待审核计划", question: "等待回答",
          })[status.pendingInteraction.kind],
          childrenRunning: Boolean(children && children.values.subagentCatalog
            && children.values.subagentCatalog.some(function (child) {
              var childStatus = statuses.get(child.id);
              return childStatus ? childStatus.running : snapshot.byId[child.id] && snapshot.byId[child.id].running;
            })),
        }];
      }));
      var groups = roleIdentityGroups(snapshot, workspaceSnapshot, pinned, verifiedTitles);
      var query = (props.query || "").trim().toLowerCase();
      if (query || props.archivedFilter) {
        groups = groups.map(function (group) {
          return Object.assign({}, group, { allSessions: group.sessions, sessions: group.sessions.filter(function (session) {
            var isArchived = archived.has(session.id);
            if (props.archivedFilter === "only" && !isArchived
              || props.archivedFilter === "default" && isArchived) return false;
            return !query || !session.blank && (
              [session.id, session.displayTitle, group.title, group.source, session.cwd]
                .some(function (text) { return typeof text === "string" && text.toLowerCase().includes(query); })
              || props.contentMatches && props.contentMatches.has(session.id));
          }) });
        }).filter(function (group) { return group.sessions.length > 0; });
      }
      return reactJsxRuntime.jsxs("details", {
        className: "starry-role-section", open: Boolean(query) || expanded[0],
        onToggle: function (event) { if (!query) expanded[1](event.currentTarget.open); },
        children: [
          reactJsxRuntime.jsxs("summary", { children: [
            reactJsxRuntime.jsx("span", { className: "starry-role-section-label", children: "角色" }),
            reactJsxRuntime.jsx(Chevron, {}),
            reactJsxRuntime.jsx("button", {
              type: "button", className: "starry-role-add", title: "新增角色", "aria-label": "新增角色",
              onClick: function (event) { event.preventDefault(); event.stopPropagation(); props.onSelect(); },
              children: reactJsxRuntime.jsx(RoleAddIcon, {}),
            }),
          ] }),
          reactJsxRuntime.jsx("div", { className: "starry-role-rows",
            children: groups.map(function (group) {
              return reactJsxRuntime.jsx(StarryRoleGroup,
                Object.assign({}, props, { group: group, pinned: pinned, archived: archived, workspaceOptions: workspaceSnapshot.items,
                  activity: activity, panelActive: panelActive, onSourceTitle: rememberTitle }), group.key);
            }),
          }),
        ],
      });
    }

    function StarryRoleSidebar(props) {
      var snapshot = props.useSessions(function (value) { return value; });
      var workspaceSnapshot = props.useWorkspaces(function (value) { return value; });
      var partition = react.useMemo(function () {
        var ids = snapshot.ids.filter(function (id) { return !isRoleSession(snapshot.byId[id]); });
        return {
          sessions: Object.assign({}, snapshot, { ids: ids,
            byId: Object.fromEntries(ids.filter(function (id) { return snapshot.byId[id]; })
              .map(function (id) { return [id, snapshot.byId[id]]; })) }),
          workspaces: Object.assign({}, workspaceSnapshot, {
            items: workspaceSnapshot.items.filter(function (workspace) {
              return !isDedicatedRoleWorkspace(workspace, snapshot);
            }).map(function (workspace) {
              return Object.assign({}, workspace, { sessionIds: workspace.sessionIds.filter(function (id) {
                return !isRoleSession(snapshot.byId[id]);
              }) });
            }),
          }),
        };
      }, [snapshot, workspaceSnapshot]);
      var view = props.useStore(function (value) { return value; });
      var query = react.useState("");
      var matches = react.useState({ query: "", ids: new Set() });
      var latest = react.useRef(null);
      latest.current = { snapshot: snapshot, workspaces: workspaceSnapshot, view: view, query: query[0] };
      var actions = react.useMemo(function () {
        var wrapped = Object.assign({}, props.actions);
        ["retainAccountKeys", "syncSessionOrders", "setSessionOrder", "setOrderBy"].forEach(function (name) {
          wrapped[name] = function () {
            var current = latest.current;
            return partitionOrderActions(props.actions, current.snapshot, current.workspaces, current.view)[name]
              .apply(null, arguments);
          };
        });
        return wrapped;
      }, [props.actions]);
      var alive = react.useRef(true);
      react.useEffect(function () {
        alive.current = true;
        return function () { alive.current = false; };
      }, []);
      var searchSessions = react.useMemo(function () {
        return async function (text, signal) {
          var result = await props.searchSessions(text, signal);
          var source = latest.current.snapshot;
          if (!signal.aborted && alive.current && latest.current.query.trim() === text) {
            matches[1]({ query: text, ids: new Set(result.items.filter(function (item) {
              return isRoleSession(source.byId[item.sessionId]);
            }).map(function (item) { return item.sessionId; })) });
          }
          return Object.assign({}, result, { items: result.items.filter(function (item) {
            return !isRoleSession(source.byId[item.sessionId]);
          }) });
        };
      }, [props.searchSessions]);
      var nativeProps = Object.assign({}, props, {
        useSessions: function (select) { return select(partition.sessions); },
        useWorkspaces: function (select) { return select(partition.workspaces); },
        actions: actions,
        renderSlot: function (slot) {
          var args = Array.from(arguments);
          args[0] = props.aliases.get(slot) || slot;
          return props.renderSlot.apply(null, args);
        },
        searchSessions: searchSessions,
        open: function (id) { query[1](""); props.open(id); },
      });
      // Capture the existing search controls without changing their handlers,
      // markup or focus behavior. The native component owns the query itself.
      return reactJsxRuntime.jsxs("div", {
        className: "starry-sidebar-browser",
        onChangeCapture: function (event) {
          if (event.target.tagName === "INPUT"
            && event.target.placeholder === props.t("search.placeholder")) {
            var text = event.target.value.replace(/\0/g, ""), end = 500;
            if (text.length > end && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
            query[1](text.slice(0, end));
          }
        },
        onKeyDownCapture: function (event) {
          if (event.key === "Escape" && event.target.tagName === "INPUT"
            && event.target.placeholder === props.t("search.placeholder")) query[1]("");
        },
        onClickCapture: function (event) {
          var button = event.target.closest("button");
          if (button && button.getAttribute("aria-label") === props.t("search.clear")) query[1]("");
        },
        children: [
          props.wide ? reactJsxRuntime.jsx(StarryRoleSection, Object.assign({}, props.roleProps, {
            query: query[0], archivedFilter: view.archivedFilter || "default",
            contentMatches: matches[0].query === query[0].trim() ? matches[0].ids : new Set(),
            useSessionStatus: props.useSessionStatus, useWorkspaceAccess: props.useWorkspaceAccess,
            usePanelInfo: props.usePanelInfo, renderFactorySlot: props.renderFactorySlot,
          })) : null,
          reactJsxRuntime.jsx(props.nativeComponent, nativeProps),
        ],
      });
    }

    function partitionOrderActions(actions, snapshot, workspaces, view) {
      var accounted = new Set(workspaces.items.flatMap(function (workspace) { return workspace.sessionIds; }));
      var members = Object.fromEntries(workspaces.items.map(function (workspace) {
        return [workspace.workspaceId, workspace.sessionIds];
      }));
      members[""] = snapshot.ids.filter(function (id) { return !accounted.has(id); });
      members.__flat_session_order__ = snapshot.ids;
      function complete(key, visibleOrder) {
        var ids = members[key] || [], allowed = new Set(ids);
        var saved = view.sessionOrderByAccount[key] || [];
        var baseline = saved.filter(function (id) {
          return allowed.has(id) || snapshot.phase !== "ready" || workspaces.phase !== "ready";
        });
        var present = new Set(baseline);
        ids.filter(function (id) { return !present.has(id); })
          .sort(function (a, b) {
            return ((snapshot.byId[b] || {}).updatedAt || 0) - ((snapshot.byId[a] || {}).updatedAt || 0);
          }).forEach(function (id) { baseline.push(id); });
        var visible = new Set(visibleOrder), cursor = 0;
        return baseline.map(function (id) { return visible.has(id) ? visibleOrder[cursor++] : id; });
      }
      function all(orders) {
        var keys = new Set(Object.keys(members));
        if (workspaces.phase !== "ready") Object.keys(view.sessionOrderByAccount).forEach(function (key) {
          keys.add(key);
        });
        return Object.fromEntries(Array.from(keys).map(function (key) {
          return [key, complete(key, orders[key] || [])];
        }));
      }
      return Object.assign({}, actions, {
        retainAccountKeys: function () { actions.retainAccountKeys(Object.keys(members)); },
        syncSessionOrders: function (orders) { actions.syncSessionOrders(all(orders)); },
        setSessionOrder: function (key, order, initial) {
          actions.setSessionOrder(key, complete(key, order), all(initial));
        },
        setOrderBy: function (mode, initial) { actions.setOrderBy(mode, all(initial)); },
      });
    }

    function registerPartitionedSidebar(sidebarCtx, roleProps) {
      var slots = sidebarCtx.slots, owner = null, disposeComposition = null, sequence = 0;
      function compose(native) {
        var aliases = new Map(), subscriptions = [];
        var prefix = "@starry/dsh-plugin/sidebar/" + (++sequence) + "/";
        function childrenOf(entry) {
          var declarations = {};
          Object.entries(entry.children || {}).forEach(function (pair) {
            var alias = prefix + pair[0];
            aliases.set(pair[0], alias);
            declarations[alias] = pair[1];
          });
          return declarations;
        }
        var dispose = slots.register({
          name: "sidebar.workspaces", priority: (native.options.priority || 0) - 10,
          store: native.store, locale: native.locale, inject: native.inject, children: childrenOf(native),
        }, function (props) {
          return reactJsxRuntime.jsx(StarryRoleSidebar, Object.assign({}, props, {
            nativeComponent: native.component, aliases: aliases, roleProps: roleProps,
          }));
        });
        function watch(name) {
          var entries = new Map();
          function sync() {
            var current = new Set(slots.entriesOfSlot(name));
            entries.forEach(function (release, entry) {
              if (!current.has(entry)) { release(); entries.delete(entry); }
            });
            current.forEach(function (entry) {
              if (entries.has(entry)) return;
              var children = childrenOf(entry);
              var release = slots.register(Object.assign({}, entry.options, {
                name: aliases.get(name), inject: entry.inject, store: entry.store,
                locale: entry.locale, children: children,
              }), function (props) {
                return reactJsxRuntime.jsx(entry.component, Object.assign({}, props, {
                  renderSlot: function (slot) {
                    var args = Array.from(arguments);
                    args[0] = aliases.get(slot) || slot;
                    return props.renderSlot.apply(null, args);
                  },
                }));
              });
              var childrenCleanups = Object.keys(entry.children || {}).map(watch);
              entries.set(entry, function () {
                childrenCleanups.forEach(function (cleanup) { cleanup(); });
                release();
              });
            });
          }
          var unsubscribe = slots.subscribe(name, sync);
          sync();
          return function () {
            unsubscribe();
            entries.forEach(function (release) { release(); });
            entries.clear();
          };
        }
        Object.keys(native.children).forEach(function (name) { subscriptions.push(watch(name)); });
        return function () {
          subscriptions.forEach(function (unsubscribe) { unsubscribe(); });
          dispose();
        };
      }
      function reconcile() {
        var native = slots.entries("sidebar.workspaces").find(function (entry) {
          return entry.children && entry.children["sidebar.workspaces.directoryFlow"];
        });
        if (native === owner) return;
        if (disposeComposition) disposeComposition();
        owner = native;
        disposeComposition = native ? compose(native) : null;
      }
      sidebarCtx.effect(function () {
        var unsubscribe = slots.subscribe("sidebar.workspaces", reconcile);
        reconcile();
        return function () {
          unsubscribe();
          if (disposeComposition) disposeComposition();
        };
      });
    }

    /**
     * The module's public surface.
     *
     * Starry panels and the role launcher use public host services. The durable
     * role record is authoritative; the browser owns no binding map.
     */
    var api = {
      name: name,
      inject: inject,
      apply: apply
    };

    function apply(ctx) {
      ctx.inject(["uiWorkspace"], function (operationCtx) {
        startRoleConversation = async function (intent, progress) {
          var role = intent.role, requestId = intent.requestId;
          if (!role || role.version !== 2 || typeof role.title !== "string"
            || !role.title.trim() || role.title.length > 256 || !Array.isArray(role.assetLocators)
            || role.assetLocators.length === 0 || role.assetLocators.length > MAX_ROLE_ASSETS) {
            throw new Error("角色参数无效");
          }
          var result = await awaitRoleOperation({ action: "start", kind: "new", role: role, requestId: requestId }, progress);
          if (result.status !== "committed" || typeof result.sessionId !== "string") throw new Error("角色会话状态无效");
          roleChanged(result.sessionId);
          return result.sessionId;
        };
        createRoleConversationFromSession = async function (sourceId, requestId, progress, snapshotId, workspaceId) {
          var dedicated = workspaceId === DEDICATED_ROLE_WORKSPACE;
          var result = await awaitRoleOperation({ action: "start", kind: "new", sourceId: sourceId,
            requestId: requestId, snapshotId: snapshotId, workspaceId: dedicated ? undefined : workspaceId,
            dedicatedWorkspace: dedicated ? true : undefined }, progress);
          if (result.status !== "committed" || typeof result.sessionId !== "string") throw new Error("角色会话状态无效");
          roleChanged(result.sessionId);
          openRoleConversation(result.sessionId);
          return result.sessionId;
        };
        disconnectRoleAccount = async function (intent) {
          await roleOperation({ action: "disconnect", backendId: intent.backendId, accountId: intent.accountId });
          signalBackgroundChange(null);
        };
        cancelRoleConversation = async function (requestId) {
          cancelledConversations.add(requestId);
          await roleOperation({ action: "cancel", requestId: requestId });
        };
        openRoleConversation = function (sessionId) {
          operationCtx.uiWorkspace.openSession(sessionId);
        };
        if (operationCtx.effect) operationCtx.effect(function () {
          return function () {
            startRoleConversation = null;
            createRoleConversationFromSession = null;
            openRoleConversation = null;
            disconnectRoleAccount = null;
            cancelRoleConversation = null;
          };
        });
      });
      ctx.inject(["slots", "sessions", "uiWorkspace", "layout"], function (roleCtx) {
        var sessions = roleCtx.sessions.list;
        var selection = roleCtx.uiWorkspace.selection;
        var view = createRoleViewSeat();
        roleCtx.slots.inject("main", function () {
          // Blank sessions have no native view row in the official host.
          // Their sidebar entry uses this seat until conversation starts.
          return roleCtx.slots.register({ name: "main", key: ROLE_PANEL }, function () { return null; });
        });
        roleCtx.slots.inject("conversation.view", function () {
          return roleCtx.slots.register({ name: "conversation.view", id: ROLE_PANEL,
            label: function () { return "角色"; }, order: 20,
            inject: function (sessionId) { return { sessionId: sessionId, view: view }; },
          }, StarryRoleView);
        });
        roleCtx.slots.inject("conversation.view", function () {
          return roleCtx.slots.register({ name: "conversation.view", id: CONFIG_PANEL,
            label: function () { return "对话配置"; }, order: 21,
            inject: function (sessionId) { return { sessionId: sessionId, sessions: roleCtx.sessions }; },
          }, StarryConfigSeat);
        });
        roleCtx.slots.inject("main", function () {
          return roleCtx.slots.register({ name: "main", key: CONFIG_PANEL,
            inject: function () { return { selection: selection, sessions: roleCtx.sessions,
              back: function () { roleCtx.layout.selectPanel(null); } }; },
          }, StarryBlankConfigSeat);
        });
        roleCtx.slots.inject("shell.overlay", function () {
          return roleCtx.slots.register({ name: "shell.overlay", id: "starry-role-backdrop",
            inject: function () { return { selection: selection, sessions: sessions, view: view,
              back: function () { roleCtx.layout.selectPanel(null); } }; },
          }, StarryWindowLayer);
        });
      });
      ctx.inject(["sessions", "workspaces", "uiWorkspace"], function (sidebarCtx) {
        sidebarCtx.inject(["contextMenus"], function (menuCtx) {
          ["session", "workspace"].forEach(function (kind) {
            menuCtx.effect(function () {
              return menuCtx.contextMenus.register({
                id: "starry.skills." + kind, target: kind, order: 51,
                observe: function () { return [sidebarCtx.sessions.list, sidebarCtx.workspaces.list]; },
                resolve: function (target) {
                  var intent = kind === "session" ? { sessionId: target.sessionId }
                    : { workspaceId: target.workspaceId };
                  var choices = skillSessionChoices(sidebarCtx.sessions.list.getSnapshot(),
                    sidebarCtx.workspaces.list.getSnapshot(), intent);
                  if (!choices.length) return [];
                  return [{ id: "view-skills", label: "查看 Skill", run: function () {
                    var fresh = skillSessionChoices(sidebarCtx.sessions.list.getSnapshot(),
                      sidebarCtx.workspaces.list.getSnapshot(), intent);
                    if (!fresh.length) return;
                    selectSkillTarget(intent);
                    ctx.layout.selectPanel(SKILL_PANEL);
                  } }];
                },
              });
            });
          });
          menuCtx.effect(function () {
            return menuCtx.contextMenus.register({
              id: "starry.role.open", target: "session", order: 50,
              observe: function () { return [sidebarCtx.sessions.list, sidebarCtx.workspaces.list]; },
              resolve: function (target) {
                var session = sidebarCtx.sessions.list.getSnapshot().byId[target.sessionId];
                if (!isRoleSession(session) || !session.blank) return [];
                var unavailable = sidebarCtx.workspaces.list.getSnapshot().archivedSessionIds.includes(target.sessionId);
                return [{
                  id: "open-character", label: "打开角色详情",
                  disabled: unavailable,
                  run: function () {
                    var current = sidebarCtx.sessions.list.getSnapshot().byId[target.sessionId];
                    if (!isRoleSession(current) || !current.blank
                      || sidebarCtx.workspaces.list.getSnapshot().archivedSessionIds.includes(target.sessionId)) return;
                    sidebarCtx.uiWorkspace.openSession(target.sessionId);
                    ctx.layout.selectPanel(ROLE_PANEL);
                  },
                }, {
                  id: "open-conversation-config", label: "对话配置", disabled: unavailable,
                  run: function () {
                    var current = sidebarCtx.sessions.list.getSnapshot().byId[target.sessionId];
                    if (!isRoleSession(current) || !current.blank
                      || sidebarCtx.workspaces.list.getSnapshot().archivedSessionIds.includes(target.sessionId)) return;
                    sidebarCtx.uiWorkspace.openSession(target.sessionId);
                    ctx.layout.selectPanel(CONFIG_PANEL);
                  },
                }];
              },
            });
          });
        });
        sidebarCtx.slots.inject("sidebar.workspaces", function () {
          registerPartitionedSidebar(sidebarCtx, {
            sessions: sidebarCtx.sessions.list, workspaces: sidebarCtx.workspaces.list,
            onSelect: function () { ctx.layout.selectPanel("starry-me"); },
            onOpen: function (id) { sidebarCtx.uiWorkspace.openSession(id); },
            onOpenRole: function (id) { sidebarCtx.uiWorkspace.openSession(id); ctx.layout.selectPanel(ROLE_PANEL); },
          });
        });
      });
      ctx.inject(["sessions", "workspaces", "uiWorkspace", "layout", "connection"], function (skillCtx) {
        skillCtx.slots.inject("main", function () {
          return skillCtx.slots.register({ name: "main", key: SKILL_PANEL }, function () {
            return reactJsxRuntime.jsx(StarrySkills, { sessions: skillCtx.sessions, workspaces: skillCtx.workspaces,
              selection: skillCtx.uiWorkspace.selection, back: function () { skillCtx.layout.selectPanel(null); } });
          });
        });
        skillCtx.inject(["inputTriggers"], function (triggerCtx) {
          triggerCtx.effect(function () {
            return triggerCtx.inputTriggers.registerSource({
              trigger: "/", name: "starry-skills", order: 3,
              candidates: async function (_session, options) {
                return options.signal.aborted || !("starry-skills 查看 Skill".toLowerCase().includes(options.query.toLowerCase()))
                  ? [] : [{ name: "starry-skills", description: "查看当前会话的角色、CLI 与工作区 Skill" }];
              },
              onPick: function (event) {
                selectSkillTarget({ sessionId: event.session.sessionId });
                skillCtx.layout.selectPanel(SKILL_PANEL);
                return { text: "" };
              },
            });
          });
        });
        skillCtx.inject(["remote"], function (remoteCtx) {
          ["agent-preset/selected", "plugin-manager/changed", "agent/created", "agent/disposed"].forEach(function (event) {
            remoteCtx.remote.$on(event, function () {
              window.dispatchEvent(new CustomEvent(SKILLS_CHANGED, { detail: null }));
            });
          });
          remoteCtx.on("connection/reset", function () {
            window.dispatchEvent(new CustomEvent(SKILLS_CHANGED, { detail: null }));
          });
        });
      });
      ctx.slots.inject("sidebar.panellist", function () {
        return ctx.slots.register({ name: "sidebar.panellist", id: SKILL_PANEL, order: 1,
          label: function () { return "Skill"; } }, StarrySkillIcon);
      });
      ctx.slots.inject("main", function () {
        return ctx.slots.register({ name: "main", key: "starry" }, StarryWebPage);
      });
      ctx.slots.inject("sidebar.panellist", function () {
        return ctx.slots.register(
          { name: "sidebar.panellist", id: "starry", order: -4, label: function () { return "Starry"; } },
          StarryPanelIcon,
        );
      });
      [
        { id: "starry-cluster", label: "星团", path: "/cluster", icon: panelIcon("home") },
        { id: "starry-square", label: "广场", path: "/square", icon: panelIcon("square") },
        { id: "starry-me", label: "我的", path: "/me", icon: panelIcon("profile") },
        { id: "starry-profile", label: "个人中心", path: "/profile" },
      ].forEach(function (entry, index) {
        ctx.slots.inject("main", function () {
          return ctx.slots.register({ name: "main", key: entry.id },
            function () { return StarryWebPage(entry); });
        });
        if (entry.id === "starry-profile") return;
        ctx.slots.inject("sidebar.panellist", function () {
          return ctx.slots.register({ name: "sidebar.panellist", id: entry.id,
            order: -3 + index, label: function () { return entry.label; } }, entry.icon);
        });
      });
      ctx.slots.inject("sidebar.footer.action", function () {
        return ctx.slots.register({ name: "sidebar.footer.action", id: "starry-profile", order: 5 },
          function (props) {
            return reactJsxRuntime.jsx(StarryProfileAction, Object.assign({}, props, {
              onClick: function () { ctx.layout.selectPanel("starry-profile"); },
            }));
          });
      });
      ctx.inject(["settingsScope", "connection", "remote"], function (settingsCtx) {
        var scope = settingsCtx.settingsScope.bind({ namespace: "starry" });
        settingsCtx.slots.inject("settings.plugin.item", function () {
          return settingsCtx.slots.register(
            { name: "settings.plugin.item", id: "starry", order: 100 },
            function () { return reactJsxRuntime.jsx(StarryCard, { scope: scope }); }
          );
        });
      });
    }

    module.exports = api;
    return module.exports;
  }
});
