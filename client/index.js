/**
 * @starry/dsh-plugin — browser half.
 *
 * Registers Starry in the sidebar and renders its webpage in the main panel.
 * Contributes the Starry row configuration in the native plugin manager.
 * Binding selection belongs exclusively to Starry Gateway.
 * Written as a plain CJS module for DSH's `window.__ModuleLoader__`; no build step.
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
     * Borrowing native form controls is what keeps
     * the plugin consistent when the user switches theme or another plugin
     * restyles the shell: the controls ARE the host's controls, sharing its
     * token families, focus rings, and disabled treatment, instead of being a
     * lookalike that drifts on the next release.
     */
    var primitives = require("@deepseek-ai/dsh-client-ui-primitives");
    var Button = primitives.Button;

    var name = "starry-client";
    var inject = ["slots", "layout"];

    var WEB_URL_KEY = "@starry/dsh-plugin/web-url:v2";
    var LEGACY_WEB_URL_KEY = "@starry/dsh-plugin/web-url";
    var DEFAULT_WEB_URL = "https://dustarry.com/";
    var LEGACY_DEFAULT_WEB_URL = "http://127.0.0.1:6193/";
    var PROFILE_CACHE_KEY = "@starry/dsh-plugin/profile";
    var ROLE_PANEL = "starry-character";
    var CONFIG_PANEL = "starry-conversation-config";
    var rolePageEntry = null;
    var rolePageListeners = new Set();
    var configPageEntry = null;
    var configPageListeners = new Set();
    var pendingConfigNavigation = null;
    function selectConfigPage(layout, sessions, sessionId, pane) {
      var blank = sessions.getSnapshot().byId[sessionId]?.blank;
      configPageEntry = { sessionId: sessionId, pane: pane };
      pendingConfigNavigation = blank ? null : configPageEntry;
      configPageListeners.forEach(function (listener) { listener(); });
      layout.selectPanel(blank ? CONFIG_PANEL : null);
    }
    function selectRolePage(layout, sessions, sessionId, mode) {
      if (mode === "versions") {
        selectConfigPage(layout, sessions, sessionId, "role");
        return;
      }
      rolePageEntry = { sessionId: sessionId, mode: mode };
      rolePageListeners.forEach(function (listener) { listener(); });
      layout.selectPanel(ROLE_PANEL);
    }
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
      if (!response.ok || !result) {
        var error = new Error(result?.message || "DSH 角色服务不可用，请重试");
        error.code = result?.code;
        throw error;
      }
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
        error.code = result.code;
        throw error;
      }
      return result;
    }

    function roleChanged(sessionId) {
      window.dispatchEvent(new CustomEvent("starry:role-changed", { detail: String(sessionId) }));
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
      var active = react.useSyncExternalStore(
        function (listener) { return props.panelInfo.subscribe(listener); },
        function () { return props.panelInfo.getSnapshot().activePanelId === "starry-profile"; },
      );
      return reactJsxRuntime.jsxs("button", {
        type: "button", className: "starry-profile-action",
        "data-collapsed": !props.wide, "aria-current": active ? "page" : undefined,
        title: "Starry 个人中心", "aria-label": "Starry 个人中心",
        onClick: props.onClick,
        children: [
          profile && validAvatar(profile.avatar)
            ? reactJsxRuntime.jsx("img", { className: "starry-profile-avatar",
              src: profile.avatar, alt: "", width: 24, height: 24 })
            : reactJsxRuntime.jsx("span", { className: "starry-profile-avatar", "aria-hidden": true,
              children: reactJsxRuntime.jsx(primitives.IconUserOutlineMedium, { size: 16 }) }),
          props.wide ? reactJsxRuntime.jsx("span", {
            className: "starry-profile-label",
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
     * Starry layout and diagnostic styles. Injected once per document.
     */
    var CSS = [
      ".starry-profile-action{box-sizing:border-box;display:flex;align-items:center;gap:8px;flex:1;min-width:0;height:44px;margin-inline:2px;padding:6px;border:0;border-radius:var(--dsw-radius-md);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:14px;cursor:pointer;text-align:left;user-select:none}",
      ".starry-profile-action[data-collapsed=true]{flex:none;justify-content:center;gap:0;width:36px;height:36px;margin:0;padding:0}",
      "@media (hover:hover){.starry-profile-action:hover{background-color:var(--dsw-alias-interactive-bg-hover)}}",
      ".starry-profile-action[aria-current=page]{background-color:var(--dsw-alias-interactive-bg-hover)}",
      ".starry-profile-action .starry-profile-avatar{corner-shape:round;box-sizing:border-box;display:flex;align-items:center;justify-content:center;flex:none;width:24px;height:24px;border-radius:50%;clip-path:circle(50%);overflow:hidden;object-fit:cover;background:var(--dsw-alias-bg-skeleton);color:var(--dsw-alias-label-tertiary)}",
      ".starry-profile-action .starry-profile-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
      ".starry-sidebar-browser{display:contents}",
      ".starry-role-section>summary{box-sizing:border-box;height:36px;display:flex;align-items:center;justify-content:flex-end;gap:4px;padding-inline:var(--dsh-sidebar-row-padding) 1px;margin-inline-end:-4px;color:var(--dsw-alias-label-tertiary);cursor:pointer;font:inherit;line-height:20px;list-style:none}",
      ".starry-role-section-label{flex:1;min-width:0;position:relative;left:-1px}",
      ".starry-role-add{flex:none;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}",
      "@media(hover:hover){.starry-role-add:hover{background:var(--dsw-alias-interactive-bg-hover)}}",
      ".starry-role-section summary::-webkit-details-marker{display:none}",
      ".starry-role-section:not([open])>summary .starry-chevron{transform:rotate(-90deg)}",
      ".starry-role-section .starry-chevron{color:var(--dsw-alias-label-tertiary);flex:none;transition:transform .16s}",
      ".starry-role-group>summary,.starry-role-row{box-sizing:border-box;display:flex;align-items:center;gap:var(--dsh-sidebar-label-gap);min-width:0;height:32px;padding:0 8px;padding-inline-start:calc(var(--dsh-sidebar-row-padding) - var(--dsh-sidebar-paint-inset));border-inline:var(--dsh-sidebar-paint-inset) solid transparent;background-clip:padding-box;border-radius:var(--dsw-radius-md);color:var(--dsw-alias-label-primary);font:inherit;cursor:pointer;list-style:none;user-select:none}",
      ".starry-role-group>summary:hover{background:var(--dsw-alias-interactive-bg-hover)}",
      ".starry-role-slot{flex:none;width:16px;height:20px;display:inline-flex;align-items:center;justify-content:center;color:var(--dsw-alias-label-tertiary)}",
      ".starry-role-person{color:var(--dsw-alias-state-business-primary)}",
      ".starry-role-cover{width:16px;height:16px;object-fit:cover;corner-shape:round;border-radius:50%;clip-path:circle(50%)}",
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
      ".starry-role-manager{height:100%;overflow:auto;box-sizing:border-box;padding:20px 28px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-size:13px}",
      ".starry-role-manager>header,.starry-recovery-composer{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.starry-role-manager>header h2{margin:0 auto 0 0}.starry-role-manager fieldset{margin:12px 0;border:1px solid var(--dsw-alias-border-l2);border-radius:8px}.starry-role-manager fieldset label{display:block;padding:3px}.starry-role-manager button,.starry-role-manager select{margin:3px;color:inherit}",
      ".starry-recovery-composer{justify-content:space-between;margin:8px auto 16px;max-width:var(--dsh-composer-card-max-width);padding:12px 16px;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-base);font-size:13px}",
      ".starry-role-recovery-label{color:var(--dsw-alias-label-secondary);font-size:11px}",
      ".starry-role-view-anchor{flex:1;min-height:0;min-width:0}",
      "[data-conversation-scroll]:has(.starry-role-view-anchor){overflow:hidden}",
      "[data-slot='conversation.session']:has(.starry-role-view-anchor){display:flex;flex:1;min-height:0}",
      "[data-slot='conversation.session']:has(.starry-role-view-anchor)>div{flex:1;min-height:0}",
      "[data-conversation-scroll]:has(.starry-role-view-anchor) [data-composer-seat]{display:none}",
      ".starry-web-toolbar{display:flex;align-items:center;flex-wrap:wrap;gap:12px;padding:10px 16px;border-bottom:1px solid var(--dsw-alias-border-l2)}",
      ".starry-web-toolbar strong{flex:1;font-size:14px}",
      ".starry-role-use-status{display:block;min-width:0;max-width:100%;font-size:12px;font-weight:400;line-height:1.5;color:var(--dsw-alias-label-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
      ".starry-role-use-status.is-detailed{white-space:normal;overflow-wrap:anywhere;margin:8px 0}",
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
      /* health status bar: a dot plus one line of plain advice */
      ".starry-health{align-items:center;gap:8px;margin:12px 0 0;padding:8px 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;display:flex}",
      ".starry-health-dot{width:8px;height:8px;border-radius:50%;flex:none;background:var(--dsw-alias-label-tertiary)}",
      ".starry-health.is-ready .starry-health-dot{background:var(--dsw-alias-label-success,#3fa66a)}",
      ".starry-health.is-warn .starry-health-dot{background:var(--dsw-alias-label-warning,#d08a2a)}",
      ".starry-health.is-down .starry-health-dot{background:var(--dsw-alias-label-error)}",
      ".starry-health-text{min-width:0;flex:1;font-size:12px;line-height:1.5}",
      ".starry-health-note{color:var(--dsw-alias-label-tertiary);margin-left:6px}",
      ".starry-settings-note{margin:0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.5}",
      ".starry-discard,.starry-save{appearance:none;font:inherit;cursor:pointer;border:1px solid #0000;border-radius:8px;padding:5px 14px;font-size:13px;line-height:1.5}",
      ".starry-discard{border-color:var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);background:0 0}",
      ".starry-discard:hover:not(:disabled){color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-label-dimmed)}",
      ".starry-save{background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-layer-3)}",
      ".starry-discard:disabled,.starry-save:disabled{opacity:.4;cursor:default}",
      ".starry-discard:focus-visible,.starry-save:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}",
      ".starry-config{box-sizing:border-box;color:var(--dsw-alias-label-primary);max-width:1140px;margin:0 auto;align-self:flex-start;padding:20px;display:grid;gap:12px;font-size:13px;width:100%}",
      "[data-conversation-scroll]:has(.starry-config) [data-composer-seat]{display:none}",
      ".kiGsTW_root:has(.starry-config) .kiGsTW_widthHandle{display:none}",
      "html .PIRFFq_frame:has(>.starry-role-backdrop) .kiGsTW_root:has(.starry-config){background:var(--dsw-alias-bg-base)}",
      ".starry-config h2,.starry-config h3,.starry-config p{margin:0}.starry-config h2{font-size:20px}.starry-config h3{font-size:14px}.starry-config small,.starry-config p{color:var(--dsw-alias-label-secondary)}",
      ".starry-config-bar,.starry-config-row{display:flex;align-items:center;gap:8px;min-width:0;flex-wrap:wrap}.starry-config-bar{justify-content:space-between}.starry-config-summary,.starry-config-work{border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-3);overflow:hidden}",
      ".starry-config-summary{display:grid;grid-template-columns:repeat(4,minmax(0,1fr))}.starry-config-summary>div{padding:9px 12px;min-width:0}.starry-config-summary>div+div{border-inline-start:1px solid var(--dsw-alias-border-l2)}.starry-config-summary strong,.starry-config-summary small{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
      ".starry-config-work{display:grid;grid-template-columns:132px minmax(0,1fr)}.starry-config-nav{padding:8px;display:grid;align-content:start;gap:4px;border-inline-end:1px solid var(--dsw-alias-border-l2)}.starry-config-nav small{padding:8px 4px 0}.starry-config-nav [aria-current=true]{color:var(--dsw-alias-brand-primary);font-weight:600}",
      ".starry-config-main{display:grid;align-content:start;gap:10px;min-width:0;padding:13px}.starry-config-split{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.15fr);gap:12px}.starry-config-list,.starry-config-editor,.starry-config-preview{min-width:0;display:grid;align-content:start;gap:8px}.starry-config-list>div{padding:6px 0;border-bottom:1px solid var(--dsw-alias-border-l2)}.starry-config-list [aria-pressed=true]{color:var(--dsw-alias-brand-primary)}.starry-config-list .starry-config-row>button:first-child{max-width:100%;overflow:hidden;text-overflow:ellipsis}",
      ".starry-config-versions>section{display:flex;align-items:flex-start;flex-wrap:wrap;gap:8px}.starry-config-versions>section>div,.starry-config-versions>section>fieldset,.starry-config-versions>section>p,.starry-config-versions>section>[role=status]{flex-basis:100%;min-width:0}.starry-config-versions button{font:inherit;color:var(--dsw-alias-label-secondary);background:transparent;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:5px 14px;cursor:pointer}.starry-config-versions button:disabled{opacity:.4;cursor:default}.starry-config-versions fieldset{border:1px solid var(--dsw-alias-border-l2);border-radius:8px}.starry-config-versions fieldset label{display:flex;align-items:center;gap:6px;padding:3px}.starry-config-versions>section>div{display:flex;flex-wrap:wrap;align-items:center;gap:8px}.starry-config-versions>section>div>span,.starry-config-versions>section>div>p,.starry-config-versions>section>div>details{flex-basis:100%;overflow-wrap:anywhere}",
      ".starry-config label{display:grid;gap:4px;min-width:0}.starry-config label.starry-config-toggle{display:inline-flex;align-items:center;gap:4px;font-size:12px}.starry-config textarea,.starry-config input:not([type=checkbox]),.starry-config select{box-sizing:border-box;width:100%;padding:6px 8px;min-width:0;color:inherit;background:var(--dsw-alias-bg-layer-3);border:1px solid var(--dsw-alias-border-l2);border-radius:6px;font:inherit}.starry-config textarea{resize:vertical}.starry-config pre{white-space:pre-wrap;overflow-wrap:anywhere;margin:0;padding:8px;background:var(--dsw-alias-bg-layer-2);border-radius:6px}.starry-config details>summary{cursor:pointer}.starry-config-footer{border-top:1px solid var(--dsw-alias-border-l2);padding-top:10px}",
      ".starry-config-list>.starry-config-row{flex-wrap:nowrap;gap:6px}.starry-config-list>.starry-config-row>button:first-child{flex:1;min-width:0;text-align:start;white-space:nowrap}.starry-config-row-actions{display:flex;align-items:center;gap:4px;flex-shrink:0}.starry-config-reorder{display:grid;grid-template-rows:repeat(2,16px)}.starry-config-row-actions button{display:flex;align-items:center;justify-content:center;width:28px;height:32px;padding:0;border:0;border-radius:5px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}.starry-config-reorder button{height:16px}.starry-config-row-actions button:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}.starry-config-row-actions button:disabled{opacity:.3;cursor:default}.starry-config-row-actions button:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}",
      ".starry-config-list>.starry-config-source{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:8px;padding:8px 0 5px;color:var(--dsw-alias-label-secondary);font-size:12px}.starry-config-source-label{display:grid;gap:5px}.starry-config-native-badge{white-space:nowrap;flex:none}.starry-config-editor pre.starry-config-native-text{max-height:320px;overflow:auto}.starry-config-editor .starry-config-native-title{overflow-wrap:anywhere}",
      ".starry-config-request{display:grid;gap:8px;min-width:0}.starry-config-history{min-width:0;border:1px solid var(--dsw-alias-border-l2);border-radius:8px}.starry-config-history>details+details{border-top:1px solid var(--dsw-alias-border-l2)}.starry-config-history>summary,.starry-config-history>details>summary{padding:9px 10px}.starry-config-history summary>small{margin-inline-start:8px}.starry-config-history-body{display:grid;gap:6px;padding:0 10px 10px;max-height:300px;overflow:auto}",
      ".starry-menu-choice{display:flex;align-items:center;gap:2px}.starry-menu-note{margin:4px 10px;font-size:12px;color:var(--dsw-alias-label-secondary)}",
      ".starry-variable-group{border:1px solid var(--dsw-alias-border-l2);border-radius:8px;overflow:hidden}.starry-variable-group h4{margin:0;padding:8px 10px;font-size:12px;background:var(--dsw-alias-bg-layer-2)}.starry-variable+.starry-variable{border-top:1px solid var(--dsw-alias-border-l2)}.starry-variable>summary{display:grid;grid-template-columns:minmax(0,1.2fr) auto minmax(0,1fr);align-items:center;gap:10px;padding:8px 10px}.starry-variable>summary>span:first-child{display:grid;gap:3px;min-width:0}.starry-variable strong{font-size:12px}.starry-variable code{font-size:11px;overflow-wrap:anywhere;color:var(--dsw-alias-label-secondary)}.starry-variable-value{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;color:var(--dsw-alias-label-secondary)}.starry-variable>p,.starry-variable>small,.starry-variable>button{margin:6px 10px}.starry-variable>pre{margin:8px 10px;max-height:240px;overflow:auto}.starry-variable [data-status=unavailable]{color:var(--dsw-alias-state-error-primary)}",
      ".starry-variable[data-status=empty]>summary{color:var(--dsw-alias-label-secondary);opacity:.55}.starry-menu-choice[data-empty=true]{opacity:.55}",
      ".starry-config-picker{display:flex;align-items:center;justify-content:space-between;gap:8px;flex:1;min-width:0;text-align:start}.starry-config-picker>span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.starry-config-icon{display:inline-flex;align-items:center;justify-content:center;flex:none;width:32px;height:32px;padding:0}.starry-config-toolbar{display:flex;align-items:center;gap:6px}.starry-config-toolbar>.starry-config-picker{max-width:none}.starry-config-variable-section{display:grid;gap:8px;border-top:1px solid var(--dsw-alias-border-l2);padding-top:12px}.starry-config-default-row{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.4fr) auto;align-items:end;gap:8px}.starry-config-default-row>small{grid-column:1/-1}.starry-config-macro-field{display:grid;gap:4px;min-width:0}.starry-config-macro-field>div{display:flex;align-items:center;justify-content:space-between;gap:8px}.starry-config-macro-field .starry-discard{font-size:12px;padding:3px 8px}.starry-config-version-row{display:flex;align-items:center;flex-wrap:nowrap;gap:8px;width:100%}.starry-config-version-row>span{flex:1;min-width:0;overflow-wrap:anywhere}",
      ".starry-config-versions>section>.starry-config-version-row{flex-wrap:nowrap}.starry-config-versions>section>.starry-config-version-row>span{flex-basis:auto}.starry-config-version-row>button{flex:none;white-space:nowrap}",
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

    function Chevron() {
      return reactJsxRuntime.jsx("svg", {
        className: "starry-chevron", width: 14, height: 14, viewBox: "0 0 14 14", fill: "none", "aria-hidden": true,
        children: reactJsxRuntime.jsx("path", {
          d: "M3.5 5.25 7 8.75l3.5-3.5", stroke: "currentColor", strokeWidth: 1.4,
          strokeLinecap: "round", strokeLinejoin: "round",
        }),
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

    var STARRY_SETTINGS = "starry";
    var SETTINGS_LABELS = {
      unavailable: "当前无法读取 Starry 设置。", readOnly: "当前设置为只读。",
      saveFailed: "未能保存设置，请检查当前配置后重试。", save: "保存", saving: "保存中…", discard: "放弃",
    };

    function StarrySettings(props) {
      if (props.view === "summary") return "Starry 注入预算、服务连接与网关状态";
      return reactJsxRuntime.jsx(StarrySettingsForm, { form: props.form, mirror: props.mirror });
    }

    function StarrySettingsForm({ form, mirror }) {
      var descriptor = react.useSyncExternalStore(
        listener => mirror.subscribe(listener),
        () => mirror.getSnapshot().view?.namespaces.find(entry => entry.ns === STARRY_SETTINGS),
      );
      var snap = form?.state;
      var values = snap?.value || {};
      var ready = snap?.status === "ready" && descriptor?.revision === snap.revision;
      var keyConfigured = descriptor?.secrets?.some(secret =>
        secret.set && secret.path.length === 1 && secret.path[0] === "apiKey") === true;
      var [draft, setDraft] = react.useState({});
      var [saving, setSaving] = react.useState(false);
      var [failed, setFailed] = react.useState(false);
      var disabled = !ready || !snap.writable || saving;
      var ratioText = String(draft.injectRatio === null ? snap?.base?.injectRatio ?? DEFAULT_INJECT_RATIO
        : draft.injectRatio ?? values.injectRatio ?? DEFAULT_INJECT_RATIO);
      var ratio = Number(ratioText.trim());
      var ratioInvalid = draft.injectRatio != null && (!ratioText.trim() || !Number.isFinite(ratio) || ratio < 0 || ratio > 1);
      var resetConnection = draft.resetConnection === true;
      var url = String(draft.baseUrl ?? values.baseUrl ?? "").trim();
      var key = (draft.apiKey || "").trim();
      var urlChanged = draft.baseUrl !== undefined && url !== (values.baseUrl || "");
      var editingEndpoint = !resetConnection && (urlChanged || key !== "");
      var urlMalformed = editingEndpoint && url !== "" && !/^https?:\/\/[^\s]+$/i.test(url);
      var incomplete = editingEndpoint && Boolean(url) !== Boolean(key || keyConfigured);
      var ops = [];
      if (draft.injectRatio === null) ops.push({ op: "unset", path: ["injectRatio"] });
      else if (draft.injectRatio !== undefined && ratio !== values.injectRatio) {
        ops.push({ op: "set", path: ["injectRatio"], value: ratio });
      }
      if (resetConnection) ops.push({ op: "unset", path: ["baseUrl"] }, { op: "unset", path: ["apiKey"] });
      else {
        if (urlChanged) ops.push({ op: "set", path: ["baseUrl"], value: url });
        if (key) ops.push({ op: "set", path: ["apiKey"], value: key });
      }

      var invalid = ratioInvalid || urlMalformed || incomplete;
      var edit = (field, text) => {
        setFailed(false);
        setDraft(previous => Object.assign({}, previous,
          field === "injectRatio" ? {} : { resetConnection: false }, { [field]: text }));
      };
      var discard = () => { setDraft({}); setFailed(false); };
      var save = async () => {
        if (disabled || invalid || ops.length === 0) return;
        setSaving(true);
        setFailed(false);
        try {
          if (await form.mutate(ops, snap.revision)) discard();
          else setFailed(true);
        } catch {
          setFailed(true);
        } finally {
          setSaving(false);
        }
      };
      var bindings = values.bindings;
      var bindingStatus = bindings?.state === "noBinding" ? "网关尚未配置资源绑定。"
        : bindings?.state === "resolved" && bindings.isDefault
          ? `默认绑定：${bindings.profileName}（${bindings.cards} 张角色卡 / ${bindings.worldbooks} 本世界书）`
          : null;
      var fieldProps = { disabled, overriddenLabel: "已覆盖", resetLabel: "重置" };
      return reactJsxRuntime.jsxs(primitives.SettingsForm, {
        labels: SETTINGS_LABELS,
        state: { available: ready, writable: !!snap?.writable, dirty: ops.length > 0 || invalid, invalid, saving, failed },
        onSave: save, onDiscard: discard,
        children: [
          reactJsxRuntime.jsx(HealthBar, { health: values.health }),
          bindingStatus && reactJsxRuntime.jsx("p", { className: "starry-settings-note", children: bindingStatus }),
          reactJsxRuntime.jsx(primitives.SettingsValueField, {
            ...fieldProps, id: "starry-inject-ratio", label: "注入预算比例", numeric: true,
            text: ratioText, invalid: ratioInvalid, overridden: !!snap?.user && Object.hasOwn(snap.user, "injectRatio"),
            hint: "调低会为对话留出更多空间。", invalidLabel: "请填 0 到 1 之间的数字。",
            onEdit: text => edit("injectRatio", text), onReset: () => edit("injectRatio", null),
          }),
          reactJsxRuntime.jsx(primitives.SettingsValueField, {
            ...fieldProps, id: "starry-base-url", label: "Starry 地址",
            text: resetConnection ? String(snap?.base?.baseUrl ?? "") : String(draft.baseUrl ?? values.baseUrl ?? ""),
            hint: "默认自动连接本机 Starry；手动连接需要同时配置地址和 API Key。",
            invalid: urlMalformed || incomplete,
            invalidLabel: urlMalformed ? "请填以 http:// 或 https:// 开头的完整地址。" : "请同时配置地址和 API Key。",
            onEdit: text => edit("baseUrl", text),
          }),
          reactJsxRuntime.jsx(primitives.SettingsSecretField, {
            id: "starry-api-key", label: "API Key", disabled,
            text: draft.apiKey || "", configured: keyConfigured,
            hint: "留空保留现有密钥。输入新密钥后保存即可替换。",
            stateLabel: resetConnection ? "待恢复默认连接" : keyConfigured ? "已配置" : "未配置",
            onEdit: text => edit("apiKey", text),
          }),
          (keyConfigured || values.baseUrl) && reactJsxRuntime.jsx(Button, {
            type: "button", disabled: disabled || resetConnection,
            onClick: () => {
              setFailed(false);
              setDraft(previous => ({ injectRatio: previous.injectRatio, resetConnection: true }));
            },
            children: "恢复默认连接",
          }),
        ],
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

    function hydrateRoleSummaries(sessions) {
      if (typeof sessions.refreshProjections !== "function") return;
      var source = sessions.list, stopped = false, running = false;
      var attempted = new Set();
      var rejected = new Set();
      async function refresh() {
        if (stopped || running) return;
        running = true;
        try {
          for (;;) {
            var snapshot = source.getSnapshot();
            var ids = snapshot.ids.filter(function (id) {
              var values = snapshot.byId[id]?.projectionValues;
              return !attempted.has(id) && (!values
                || !Object.prototype.hasOwnProperty.call(values, "starry.role")
                || typeof values["starry.role"] === "string"
                  && !Object.prototype.hasOwnProperty.call(values, "starry.role-appearance"));
            }).slice(0, 2);
            if (stopped || !ids.length) break;
            ids.forEach(function (id) { attempted.add(id); });
            await Promise.all(ids.map(async function (id) {
              try { await sessions.refreshProjections(id); }
              catch (error) {
                rejected.add(id);
                console.warn("Starry role summary read failed:", id, error.message);
              }
            }));
          }
        } finally { running = false; }
      }
      var release = source.subscribe(function () { void refresh(); });
      var retry = window.setInterval(function () {
        var snapshot = source.getSnapshot();
        attempted.forEach(function (id) {
          if (!snapshot.byId[id] || rejected.has(id) || snapshot.projectionsBySession?.[id]?.state === "error") attempted.delete(id);
        });
        rejected.clear();
        void refresh();
      }, 5000);
      void refresh();
      return function () { stopped = true; release(); window.clearInterval(retry); };
    }

    function appearance(session) {
      return isRoleSession(session) ? session.projectionValues["starry.role-appearance"] : null;
    }

    function roleSessionTitle(session) {
      var directory = session.cwd?.split(/[\\/]/).filter(Boolean).at(-1);
      return session.title || session.projectionValues?.title
        || (session.displayTitle !== directory ? session.displayTitle : null) || "新对话";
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
      }, [props.sessions, sessionId, revision[0]]);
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
    var variableStatusLabels = { available: "可用", empty: "空值", unavailable: "不可用", dynamic: "动态生成" };

    function StarryVariableCatalogue(props) {
      var h = react.createElement;
      var [query, search] = react.useState("");
      var entries = props.entries.filter(entry => [entry.label, entry.macro, entry.description, ...(entry.aliases || [])]
        .join(" ").toLowerCase().includes(query.trim().toLowerCase()));
      var groups = Array.from(new Set(entries.map(entry => entry.group)));
      return h("section", { className: "starry-config-variable-section", "aria-label": "内置变量目录" },
        h("h3", null, "内置变量与当前值"),
        h("p", null, "角色字段读取当前选定版本。当前值按编辑中的配置预览；修改需应用后才用于发送。时间在每轮开始时确定，动态工具在展开时生成。"),
        configField("搜索变量", query, search),
        props.error && h("small", { role: "status" }, props.error),
        groups.map(group => h("div", { key: group, className: "starry-variable-group" },
          h("h4", null, group),
          entries.filter(entry => entry.group === group).map(entry => h("details", { key: entry.macro, className: "starry-variable", "data-status": entry.status },
            h("summary", null, h("span", null, h("strong", null, entry.label), h("code", null, entry.macro)),
              h("small", { "data-status": entry.status }, variableStatusLabels[entry.status]),
              h("span", { className: "starry-variable-value" }, entry.status === "unavailable" ? "—"
                : entry.value === "" ? "（空文本）" : entry.value === "\n" ? "（换行）" : entry.value)),
            h("p", null, entry.description),
            entry.aliases.length > 0 && h("small", null, "可用别名：" + entry.aliases.join(" ")),
            h("pre", null, entry.status === "unavailable" ? entry.description : entry.value || "（空文本）"),
            configButton("复制变量", () => { void navigator.clipboard.writeText(entry.macro).catch(() => props.copy(entry.macro)); }))))),
        entries.length === 0 && h("p", null, "没有匹配的变量。"));
    }

    function configButton(label, run, options) {
      return react.createElement("button", Object.assign({ type: "button", className: "starry-discard", onClick: run }, options), label);
    }

    function configField(label, value, change, rows) {
      return react.createElement("label", null, label, react.createElement(rows ? "textarea" : "input", {
        value: value, rows: rows, onChange: function (event) { change(event.target.value); },
      }));
    }

    function configIcon(path) {
      return react.createElement("svg", { width: 16, height: 16, viewBox: "0 0 24 24", fill: "none",
        stroke: "currentColor", strokeWidth: 1.7, strokeLinecap: "round", strokeLinejoin: "round",
        "aria-hidden": true }, react.createElement("path", { d: path }));
    }

    var trashIcon = "M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7";
    function StarryMenu(props) {
      var h = react.createElement, trigger = react.useRef(null);
      var [open, setOpen] = react.useState(false);
      var items = props.items.filter(Boolean);
      function run(item, callback) {
        if (props.disabled || item.disabled) return;
        setOpen(false);
        callback();
      }
      react.useEffect(function () { setOpen(false); }, [props.disabled, props.label]);
      var anchor = configButton(props.children || h(primitives.IconEllipsisOutlineRegular), function (event) {
        event.preventDefault(); event.stopPropagation(); setOpen(!open);
      }, { className: props.className || "starry-discard starry-config-icon", ref: trigger,
        title: props.label, "aria-label": props.label, "aria-haspopup": "menu",
        "aria-expanded": open, "data-context-menu-trigger": "", disabled: props.disabled,
        onKeyDown: function (event) {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault(); event.stopPropagation(); setOpen(true);
          }
        } });
      var picker = items.some(item => Object.hasOwn(item, "checked") || item.remove);
      return h(primitives.Menu, {
        open: open && !props.disabled, anchor: anchor, anchorRef: trigger, portal: true, autoFocus: true,
        align: "end", contextual: true, minWidthFromAnchor: Boolean(props.wide),
        returnFocus: () => trigger.current, onClose: () => setOpen(false),
        items: picker ? [] : items.map((item, index) => ({
          id: String(index), label: item.label, disabled: item.disabled, danger: item.danger,
          icon: item.icon, separatorBefore: item.separatorBefore,
        })),
        onSelect: id => { var item = items[Number(id)]; if (item) run(item, item.run); },
      }, props.note && h("p", { className: "starry-menu-note" }, props.note),
      picker && items.map(function (item, index) {
        return h("div", { className: "starry-menu-choice", key: item.key || index, "data-empty": item.empty || undefined },
          h(primitives.MenuItemButton, { selected: item.checked, disabled: item.disabled,
            wrapperProps: { style: { flex: 1, minWidth: 0 } }, onSelect: () => run(item, item.run) }, item.label),
          item.remove && h(Button, { size: "sm", role: "menuitem",
            style: { color: "var(--dsw-alias-state-error-primary)" },
            icon: h(primitives.IconTrashOutlineRegular), "aria-label": "删除 " + item.label,
            disabled: item.removeDisabled, onClick: () => {
              if (props.disabled || item.removeDisabled) return;
              setOpen(false); item.remove();
            } }));
      }));
    }

    function StarryMacroField(props) {
      var h = react.createElement, field = react.useRef(null);
      var [query, search] = react.useState("");
      function insert(macro) {
        var target = field.current;
        var start = target.selectionStart, end = target.selectionEnd;
        props.change(props.value.slice(0, start) + macro + props.value.slice(end));
        window.setTimeout(function () {
          if (field.current !== target || !target.isConnected) return;
          target.focus(); target.setSelectionRange(start + macro.length, start + macro.length);
        }, 0);
      }
      return h("div", { className: "starry-config-macro-field" },
        h("div", null, h("span", null, props.label), h(StarryMenu, { label: "插入变量",
          className: "starry-discard", children: "插入变量",
          note: h("input", { value: query, placeholder: "搜索变量", "aria-label": "搜索可插入变量",
            onChange: event => search(event.target.value) }),
          items: (props.variables || []).filter(entry => [entry.macro, entry.label, ...(entry.aliases || [])]
            .join(" ").toLowerCase().includes(query.toLowerCase())).map(entry => ({
            key: entry.macro, checked: false, empty: entry.status === "empty",
            label: entry.label + " " + entry.macro + " · " + variableStatusLabels[entry.status],
            disabled: entry.status === "unavailable", run: () => { insert(entry.macro); search(""); },
          })) })),
        h("textarea", { ref: field, value: props.value, rows: props.rows, "aria-label": props.label,
          onChange: event => props.change(event.target.value) }),
        h("details", null, h("summary", null, "变量说明"),
          h("small", null, "角色字段使用 {{char.字段名}}；自定义变量使用 {{getvar::变量名}}。完整说明、当前值与可用状态见「变量」分类。")));
    }

    function StarryConfigSeat(props) {
      var summary = useRoleSummary(props.sessions.list, props.sessionId);
      var role = appearance(summary);
      var identity = [props.sessionId, summary?.projectionValues?.["starry.role"], role?.library, role?.id].join(":");
      return react.createElement(StarryConfigPanel, Object.assign({}, props, { key: identity, role: role }));
    }

    function StarryBlankConfigSeat(props) {
      var sessionId = useSelectedSession(props.selection);
      return sessionId ? react.createElement(StarryConfigSeat, Object.assign({}, props, { sessionId: sessionId })) : null;
    }

    function useConfigPageEntry() {
      return react.useSyncExternalStore(function (listener) {
        configPageListeners.add(listener);
        return function () { configPageListeners.delete(listener); };
      }, function () { return configPageEntry; });
    }

    function StarryConfigNavigation(props) {
      var entry = useConfigPageEntry();
      react.useLayoutEffect(function () {
        if (!entry || pendingConfigNavigation !== entry || entry.sessionId !== props.sessionId) return;
        props.selectView(CONFIG_PANEL);
        pendingConfigNavigation = null;
      }, [entry, props.sessionId, props.selectView]);
      return null;
    }

    function StarryConfigPanel(props) {
      var h = react.createElement;
      var entry = useConfigPageEntry();
      var [view, setView] = react.useState(null);
      var [dirty, setDirty] = react.useState(null);
      var [pane, setPane] = react.useState(entry?.sessionId === props.sessionId && entry.pane
        || (props.role?.pendingRecovery ? "role" : "preset"));
      var labels = Object.assign({}, configLabels, props.role ? { role: "角色版本" } : {});
      var [selected, select] = react.useState(0);
      var [status, setStatus] = react.useState("");
      var [work, setWork] = react.useState(false);
      var [preview, setPreview] = react.useState(null);
      var [sample, setSample] = react.useState("");
      var [sampleResult, setSampleResult] = react.useState(null);
      var [cardId, setCardId] = react.useState(null);
      var [copyText, setCopyText] = react.useState(null);
      var [imported, setImported] = react.useState(null);
      var [draftDefaults, setDraftDefaults] = react.useState(null);
      var [builtins, setBuiltins] = react.useState([]);
      var [variableError, setVariableError] = react.useState("");
      var [blockStates, setBlockStates] = react.useState([]);
      var [lastRequest, setLastRequest] = react.useState(null);
      var [openHistory, setOpenHistory] = react.useState({});
      var [openGroups, setOpenGroups] = react.useState({ native: false, preset: true });
      var active = react.useRef(null);
      var file = react.useRef(null);
      var historyRead = react.useRef(null);
      var draft = dirty || view && view.applied;
      var cacheKey = view && [props.sessionId, view.scope, view.selection].join(":");
      var section = draft && draft[pane];
      var rows = !draft ? [] : pane === "preset" ? section && section.blocks || [] : Array.isArray(section) ? section : [];
      var nativeSections = pane === "preset" ? view?.native?.sections : undefined;
      var nativeItem = nativeSections?.[selected?.nativeIndex];
      var item = typeof selected === "number" ? rows[selected] : undefined;
      var variableEntries = builtins.map(entry => entry.group === "自定义变量" && draft
        ? Object.assign({}, entry, { description: (draft.variables.some(value => value.name === entry.name)
          ? "本会话覆盖。" : "本地默认值。") + entry.description }) : entry);
      react.useEffect(function () {
        if (entry?.sessionId === props.sessionId && entry.pane) setPane(entry.pane);
      }, [entry, props.sessionId]);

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
          select(current => typeof current === "number" ? current : 0);
          setBuiltins(data.variables || []);
          setBlockStates(data.blockStates || []);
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
        if (!view || !draft) return;
        var controller = new AbortController();
        var timer = setTimeout(async function () {
          try {
            var data = await call(controller.signal, { action: "variables", selection: view.selection,
              value: draft, defaults: draftDefaults || view.library.defaults });
            if (!controller.signal.aborted) {
              setBuiltins(data.variables || []); setBlockStates(data.blockStates || []); setVariableError("");
            }
          } catch (error) {
            if (!controller.signal.aborted) setVariableError("当前值预览未更新：" + error.message);
          }
        }, 250);
        return function () { clearTimeout(timer); controller.abort(); };
      }, [call, view, draft, draftDefaults]);

      react.useEffect(function () {
        var controller = new AbortController();
        active.current = controller;
        void read(controller);
        function changed(event) {
          if (event.detail !== props.sessionId) return;
          controller.abort();
          controller = new AbortController();
          active.current = controller;
          setWork(false);
          setView(null);
          setVariableError("");
          setPreview(null);
          setLastRequest(null);
          setOpenHistory({});
          void read(controller);
        }
        window.addEventListener("starry:role-changed", changed);
        return function () {
          controller.abort(); active.current = null;
          window.removeEventListener("starry:role-changed", changed);
        };
      }, [read]);

      function cache(value, defaults) {
        if (!value && !defaults) { configDrafts.delete(cacheKey); return; }
        configDrafts.delete(cacheKey);
        configDrafts.set(cacheKey, { value: value, defaults: defaults, revision: view.sessionRevision });
        if (configDrafts.size > 80) configDrafts.delete(configDrafts.keys().next().value);
      }
      function edit(value) { setDirty(value); cache(value, draftDefaults); }
      function editDefaults(value) { setDraftDefaults(value); cache(dirty, value); }
      function setSection(value) {
        edit(Object.assign({}, draft, { [pane]: value }));
      }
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
            setView(current => Object.assign({}, current, data));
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
        var builtIns = kind === "preset" ? view.builtInPresets : [];
        var serialized = JSON.stringify(section);
        var chosen = entries.findIndex(entry => JSON.stringify(entry.value) === serialized);
        return h(StarryMenu, { label: label, wide: true, disabled: work,
          className: "starry-discard starry-config-picker",
          children: [h("span", null, section?.name || "未选用"), configIcon("m6 9 6 6 6-6")],
          note: kind === "preset" ? "选择或编辑预设后，应用到当前会话。" : entries.length ? null : "本地库为空，可新建或导入。",
          items: [...(kind === "preset" ? builtIns.map(entry => ({ key: entry.id, label: entry.value.name,
            checked: JSON.stringify(entry.value) === serialized, run: () => { setSection(structuredClone(entry.value)); select(0); } }))
            : [{ label: "本会话不使用", checked: !section, run: () => { setSection(null); select(0); } }]),
            ...entries.map((entry, index) => ({ key: entry.id,
              label: entry.value.name + (builtIns.some(item => item.value.name === entry.value.name) ? "（本地）" : ""), checked: index === chosen,
              run: () => { setSection(entry.value); select(0); },
              remove: () => { void action("delete-" + kind, entry.id); }, removeDisabled: work }))] });
      }
      function showPreview(useDraft) {
        void action("preview", useDraft ? draft : undefined, useDraft ? { defaults: draftDefaults || view.library.defaults } : {}, function (data) {
          if (typeof data?.preset !== "string" || !Array.isArray(data.warnings) ||
            !data.warnings.every(warning => typeof warning === "string") || !Array.isArray(data.blocks) ||
            !data.blocks.every(block => typeof block?.name === "string" && typeof block.text === "string" &&
              Array.isArray(block.messages) && block.messages.every(part => typeof part?.text === "string" &&
                ["system", "user", "assistant"].includes(part.role) &&
                ["beforeHistory", "atDepth", "afterHistory"].includes(part.position) &&
                (part.position !== "atDepth" || Number.isInteger(part.depth))))) {
            throw new Error("预览结果格式不正确。请重新打开对话配置后重试。");
          }
          setPreview({ ...data, draft: useDraft });
        });
      }
      async function readLastRequest() {
        var controller = active.current;
        if (!view || !controller || controller.signal.aborted || historyRead.current === controller) return;
        historyRead.current = controller;
        setLastRequest({ loading: true });
        try {
          var result = await call(controller.signal, { action: "inspect-request", selection: view.selection });
          if (!controller.signal.aborted) setLastRequest(result);
        } catch (error) {
          if (!controller.signal.aborted) setLastRequest({ actualError: error.message });
        } finally {
          if (historyRead.current === controller) historyRead.current = null;
        }
      }
      function requestSection(key, label, contents, className) {
        var actual = lastRequest?.actual;
        return h("details", { key: key, className: className, open: !!openHistory[key],
          onToggle: event => {
            var open = event.currentTarget.open;
            setOpenHistory(current => !!current[key] === open ? current : Object.assign({}, current, { [key]: open }));
            if (open && !lastRequest) void readLastRequest();
          } },
          h("summary", null, label, h("small", null, " 上次发送 · 只读")),
          openHistory[key] && h("div", { className: "starry-config-history-body" },
            !lastRequest || lastRequest.loading ? h("p", { role: "status" }, "正在读取上次发送…")
              : lastRequest.actualError ? h("p", { role: "status" }, lastRequest.actualError)
              : !actual ? h("p", null, "尚无可回放的模型请求记录。")
              : contents(actual)));
      }
      function requestHistory() {
        var actual = lastRequest?.actual;
        function texts(entries, empty) {
          return entries.length ? entries.map((entry, index) => h("pre", { key: index }, entry)) : h("p", null, empty);
        }
        return h("section", { "aria-label": "上次发送", className: "starry-config-request" },
          h("div", { className: "starry-config-bar" }, h("h3", null, "上次发送"),
            lastRequest && configButton(lastRequest.actualError ? "重试读取" : "刷新", () => { void readLastRequest(); },
              { disabled: lastRequest.loading, "aria-label": lastRequest.actualError ? "重试读取上次发送" : "刷新上次发送" })),
          actual && h("p", null, [actual.time && new Date(actual.time).toLocaleString(), actual.model,
            actual.messageCount + " 条消息"].filter(Boolean).join(" · ")),
          requestSection("system", "合并后的系统提示", sent => h("pre", null, sent.system || "（无系统提示）"), "starry-config-history"),
          h("section", { className: "starry-config-history", "aria-label": "其他请求内容" },
            requestSection("runtime", "运行上下文", sent => texts(sent.runtime, "（无运行上下文）")),
            requestSection("injections", "世界书与 Skill", sent => h(react.Fragment, null,
              h("small", null, "作为系统提示发送的世界书正文见「合并后的系统提示」。"),
              texts(sent.injections, "（无独立注入消息）"))),
            requestSection("tools", "工具定义" + (actual ? " · " + actual.tools.length : ""), sent => sent.tools.length
              ? h("pre", null, JSON.stringify(sent.tools, null, 2)) : h("p", null, "（无工具定义）"))));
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
        try { await navigator.clipboard.writeText(value); setStatus("已复制。"); }
        catch { setCopyText(value); }
      }
      function addRow() {
        var values = { preset: { kind: "custom", name: "新分段", text: "", enabled: true }, rules: { name: "新规则", pattern: "", flags: "g", replacement: "", enabled: false },
          replies: { name: "新快捷回复", group: "", text: "", enabled: false }, variables: { name: "", value: "" } };
        setRows(rows.concat(values[pane])); select(rows.length);
      }
      function rowEditor() {
        if (nativeItem && nativeItem.name === selected.name) {
          return h("div", { className: "starry-config-editor", "aria-label": "DSH 原生段正文" },
            h("div", { className: "starry-config-bar" },
              h("h3", { className: "starry-config-native-title" }, nativeItem.name),
              configButton("复制正文", () => { void copy(nativeItem.text); }, { disabled: !nativeItem.text })),
            h("small", null, "DSH · 只读。显示本次启动中最近观测到的模板，变量由宿主在发送时展开。"),
            h("pre", { className: "starry-config-native-text", tabIndex: 0 }, nativeItem.text || "（空段）"),
            copyText !== null && h("textarea", { readOnly: true, value: copyText, "aria-label": "手动复制正文" }));
        }
        if (!item) return h("p", null, "选择或添加条目。");
        return h("div", { className: "starry-config-editor" },
          pane === "preset" && h("small", null, item.kind === "role"
            ? "角色核心必选；模板须保留角色名称、描述与性格变量。"
            : item.kind === "persona" ? "读取「用户人设」中选用的人设；未配置时不发送。"
            : item.kind === "custom" ? "自定义模板；可以独立启用、排序或删除。"
            : item.kind === "examples" ? "按说话者拆成独立消息。当前 DSH 不支持在聊天历史前投递这些消息。"
            : item.kind === "depth" || item.kind === "history" ? "保留角色卡指定的位置；当前 DSH 不支持在该位置投递此预设分段。"
            : "读取当前选定角色版本的材料；空值时不发送。"),
          configField(pane === "variables" ? "变量名" : "名称", item.name, value => update(selected, { name: value })),
          pane === "preset" && h(StarryMacroField, { key: selected, label: "正文", value: item.text,
            change: value => update(selected, { text: value }), rows: 5, variables: variableEntries }),
          pane === "replies" && [configField("分组", item.group, value => update(selected, { group: value })),
            configField("文本", item.text, value => update(selected, { text: value }), 4),
            configButton("复制文本", function () { void copy(item.text); }, { disabled: !item.enabled || !item.text.trim() || item.text.trimStart().startsWith("/") }),
            copyText !== null && h("textarea", { readOnly: true, value: copyText, "aria-label": "手动复制文本" })],
          pane === "variables" && configField("会话覆盖值", item.value, value => update(selected, { value: value })),
          pane === "rules" && [configField("查找表达式", item.pattern, value => update(selected, { pattern: value })), configField("标志", item.flags, value => update(selected, { flags: value })),
            configField("替换为", item.replacement, value => update(selected, { replacement: value })),
            h("small", null, "范围：角色核心以外的预设分段文本；匹配全部命中。"),
            configField("试跑样例", sample, setSample, 2),
            configButton("试跑规则", function () { void action("test", undefined, { rule: item, sample: sample }, data => setSampleResult(data.text)); }, { disabled: work }),
            sampleResult !== null && h("pre", null, sampleResult || "（空文本）")]);
      }
      function rowList() {
        function groupHeader(key, label, description, collapsible = true) {
          var open = openGroups[key];
          var action = (open ? "收起" : "展开") + label;
          return h("div", { className: "starry-config-source", key: key + "-source" },
            h("div", { className: "starry-config-source-label" }, h("strong", null, label), h("small", null, description)),
            collapsible && h("div", { className: "starry-config-row-actions" },
              configButton(configIcon(open ? "m6 15 6-6 6 6" : "m6 9 6 6 6-6"),
                () => setOpenGroups(current => Object.assign({}, current, { [key]: !current[key] })),
                { title: action, "aria-label": action, "aria-expanded": open })));
        }
        var editableRows = rows.map(function (entry, index) {
            function swap(delta) {
              var next = rows.slice(), target = index + delta;
              if (target < 0 || target >= rows.length) return;
              [next[index], next[target]] = [next[target], next[index]];
              setRows(next); select(target);
            }
            function iconButton(label, path, onClick, disabled) {
              return configButton(configIcon(path), onClick,
              { title: label, "aria-label": label, disabled: disabled });
            }
            var state = blockStates[index], emptyBlock = pane === "preset" && state?.status === "empty";
            return h("div", { className: "starry-config-row", key: index, style: emptyBlock ? { opacity: 0.55 } : undefined },
              configButton((pane === "replies" && entry.group ? entry.group + " / " : "") + (entry.name || "未命名"),
                function () { select(index); setSampleResult(null); setCopyText(null); }, { "aria-pressed": index === selected }),
              Object.hasOwn(entry, "enabled") && h("label", { className: "starry-config-toggle" },
                h("input", { type: "checkbox", checked: entry.enabled, disabled: pane === "preset" && entry.kind === "role",
                  onChange: event => update(index, { enabled: event.target.checked }) }),
                pane === "preset" && entry.kind === "role" ? "必选" : emptyBlock ? "无材料" : "启用"),
              pane === "preset" && state?.unavailable && h("small", null, "当前宿主无法投递"),
              h("div", { className: "starry-config-row-actions" },
                (pane === "rules" || pane === "preset") && h("div", { className: "starry-config-reorder" },
                  iconButton("上移", "m6 15 6-6 6 6", () => swap(-1), index === 0),
                  iconButton("下移", "m6 9 6 6 6-6", () => swap(1), index === rows.length - 1)),
                iconButton(pane === "variables" ? "移除覆盖" : "删除", trashIcon,
                  function () { setRows(rows.filter((_, at) => at !== index)); select(0); }, pane === "preset" && entry.kind === "role")));
          });
        var list = pane === "preset" ? [
          groupHeader("native", "DSH 原生系统提示",
            !nativeSections ? "当前原生分段尚未取得，可在下方查看上次发送的合并正文。"
              : (nativeSections.length ? nativeSections.length + " 段 · 只读 · 按宿主顺序" : "最近一次观测中没有原生系统段。"),
            !!nativeSections?.length),
          ...(openGroups.native ? nativeSections || [] : []).map((block, index) => h("div", { className: "starry-config-row", key: "native-" + index },
            configButton(block.name, () => { select({ nativeIndex: index, name: block.name }); setCopyText(null); },
              { title: block.name, "aria-pressed": selected?.nativeIndex === index && selected.name === block.name }),
            h("small", { className: "starry-config-native-badge" }, "DSH · 只读"))),
          groupHeader("preset", "Starry 预设", "可投递的系统分段接在 DSH 系统段之后。排序仅在本组内生效。"),
          ...(openGroups.preset ? editableRows : []),
        ] : editableRows;
        var selectedGroupOpen = pane !== "preset" || openGroups[typeof selected === "number" ? "preset" : "native"];
        return h("div", { className: "starry-config-split" },
          h("div", { className: "starry-config-list", "aria-label": pane === "preset" ? "系统提示组装顺序" : undefined },
            list, (pane !== "preset" || openGroups.preset) && configButton(pane === "preset" ? "添加分段" : "添加条目", addRow)),
          selectedGroupOpen && rowEditor());
      }
      function variableDefaults() {
        var entries = draftDefaults || view.library.defaults;
        return h("section", { className: "starry-config-variable-section", "aria-label": "本地默认值" },
          h("h3", null, "本地默认值"),
          h("p", null, "同账号的会话共用，单独保存。未设置同名覆盖值的会话会在下次发送时使用。"),
          entries.map(function (entry, index) {
            function change(key, value) { editDefaults(entries.map((other, at) => at === index ? Object.assign({}, other, { [key]: value }) : other)); }
            return h("div", { className: "starry-config-default-row", key: index },
              configField("名称", entry.name, value => change("name", value)),
              configField("默认值", entry.value, value => change("value", value)),
              configButton(configIcon(trashIcon), () => editDefaults(entries.filter((_, at) => at !== index)),
                { className: "starry-discard starry-config-icon", title: "删除默认值", "aria-label": "删除默认值 " + entry.name }),
              h("small", null, draft.variables.some(other => other.name === entry.name) ? "本会话已覆盖" : "本会话读取默认值"),
            );
          }), h("div", { className: "starry-config-row" },
            configButton("添加默认值", () => editDefaults(entries.concat({ name: "", value: "" }))),
            configButton("放弃默认值修改", () => editDefaults(null), { disabled: work || !draftDefaults }),
            configButton("保存本地默认值", () => { void action("defaults", entries); },
              { className: "starry-save", disabled: work || !draftDefaults }),
            h("small", null, draftDefaults ? "有未保存的默认值修改" : "本地默认值已保存")));
      }

      return h("section", { className: "starry-config" },
        h("header", { className: "starry-config-bar" }, h("div", null, h("h2", null, "对话配置"), h("p", null, "配置保存在 DSH 宿主，仅用于你的角色会话。")),
          h("div", { className: "starry-config-row" },
            view && configButton("当前配置预览", () => showPreview(false), { disabled: work }),
            props.back && configButton("返回对话", props.back))),
        status && h("p", { role: "status" }, status),
        h(react.Fragment, null,
          view && h("div", { className: "starry-config-summary", "aria-label": "已经应用的配置" },
            [["提示词预设", view.applied.preset?.name || view.defaultPreset.name], ["我扮演", view.applied.persona?.name || "引航者"],
              ["正则规则", view.applied.rules.filter(entry => entry.enabled).length + " 条启用"],
              ["会话变量", view.applied.variables.length + " 个覆盖值"]].map(([label, value]) => h("div", { key: label }, h("small", null, label), h("strong", null, value)))),
          preview && h("div", { className: "starry-config-preview" },
            h("div", { className: "starry-config-bar" },
              h("h3", null, preview.draft ? "当前草稿组装" : "当前配置组装"),
              configButton("关闭预览", () => setPreview(null))),
            h("p", null, "预设：" + preview.preset + "。按当前角色版本与配置展开；下次发送时重新确定时间、输入与原生上下文。上次发送记录见「提示词预设」。"),
            preview.blocks.map((block, index) => h("section", { key: index },
              h("h4", null, block.name),
              block.unparsed && h("small", null, "无法识别说话者或深度设置，保留正文供查看，本段不发送。"),
              block.messages.length ? block.messages.map((part, partIndex) => h("div", { key: partIndex },
                h("small", null, part.role + " · " + ({ beforeHistory: "聊天历史前", afterHistory: "聊天历史后",
                  atDepth: "聊天深度 " + part.depth }[part.position])
                  + (part.delivery === "unsupported" ? " · 当前 DSH 不投递" : "")),
                h("pre", null, part.text))) : h("pre", null, block.text))),
            preview.warnings.length > 0 && h("pre", null, preview.warnings.join("\n"))),
          h("div", { className: "starry-config-work" },
            h("nav", { className: "starry-config-nav", "aria-label": "配置分类" }, Object.keys(labels).map(key => h(react.Fragment, { key: key },
              key === "variables" && h("small", null, "会话工具"), configButton(labels[key], () => navigate(key), { "aria-current": pane === key, disabled: work })))),
            h("div", { className: "starry-config-main" },
              h("h3", null, labels[pane]),
              pane === "role" ? h(StarryRoleManagement, {
                sessionId: props.sessionId, sessions: props.sessions.list, workspaces: props.workspaces.list,
                target: props.role,
              }) : !view ? (status ? configButton("重新读取", () => { if (active.current) void read(active.current); })
                : h("p", null, "正在读取本地配置…")) : h(react.Fragment, null,
              h("fieldset", { disabled: work, style: { display: "grid", gap: 8, minWidth: 0, margin: 0, padding: 0, border: 0 } },
                pane === "preset" && h(react.Fragment, null,
                  h("div", { className: "starry-config-toolbar" }, libraryPicker("preset", "选择提示词预设"),
                    configButton(configIcon("M12 5v14M5 12h14"), () => {
                      setSection(Object.assign(structuredClone(view.defaultPreset), { name: "新预设" })); select(0);
                    },
                      { className: "starry-discard starry-config-icon", title: "新建预设", "aria-label": "新建预设" }),
                    h(StarryMenu, { label: "更多预设操作", disabled: work, items: [
                      { label: "导入", run: () => file.current.click() }, { label: "导出", run: download, disabled: !section },
                      { label: "另存为本地预设", run: () => { void action("save-preset", section); },
                        disabled: !section || view.builtInPresets.some(entry => JSON.stringify(entry.value) === JSON.stringify(section)) },
                      { label: "将已应用预设设为新会话默认", run: () => { void action("starter"); }, disabled: !view.applied.preset },
                      view.library.starter && { label: "新会话恢复默认预设", run: () => { void action("starter", undefined, { clear: true }); } },
                    ] }),
                    h("input", { hidden: true, type: "file", accept: ".json,application/json", onChange: importFile, ref: file })),
                  h("small", null, "新会话默认：" + (view.library.starter || view.defaultPreset).name),
                  imported && h("div", { className: "starry-config-row" }, h("span", null, imported.name + " · " + imported.blocks.length + " 个分段"),
                    configButton("存入本地预设库", () => { void action("save-preset", imported, {}, data => { setImported(null); setView(current => Object.assign({}, current, data)); setStatus("已导入，可从本地预设库选择。"); }); }), configButton("取消导入", () => setImported(null))),
                  section && [configField("预设名称", section.name, name => setSection(Object.assign({}, section, { name: name }))),
                    h("h3", { key: "assembly-title" }, "系统提示组装"), rowList()]),
                pane === "persona" && h(react.Fragment, null,
                  h("div", { className: "starry-config-toolbar" }, libraryPicker("persona", "选择用户人设"),
                    configButton(configIcon("M12 5v14M5 12h14"), () => setSection({ name: "新人设", description: "" }),
                      { className: "starry-discard starry-config-icon", title: "新建人设", "aria-label": "新建人设" }),
                    h(StarryMenu, { label: "更多人设操作", disabled: work, items: [
                      { label: "另存为本地人设", run: () => { void action("save-persona", section); }, disabled: !section },
                      { label: "从角色卡生成", run: () => setCardId("") },
                    ] })),
                  cardId !== null && h("div", { className: "starry-config-variable-section" },
                      configField("角色卡 ID（留空使用当前角色）", cardId, setCardId),
                      configButton("复制名称与描述", () => { void action("convert", undefined, { cardId: cardId }, data => {
                        setSection(data.persona);
                        setStatus(/\{\{\s*(?:char|user)\s*\}\}/i.test(data.persona.description) ? "人设含身份宏，请核对角色与用户的指代，再应用到会话。" : "已复制到草稿，可以先修改再应用。");
                         setCardId(null);
                       }); }),
                       configButton("取消生成", () => setCardId(null))),
                  section && [configField("用户人设名称", section.name, name => setSection(Object.assign({}, section, { name: name }))),
                    h(StarryMacroField, { label: "用户人设描述", value: section.description,
                      change: value => setSection(Object.assign({}, section, { description: value })), rows: 4, variables: variableEntries })]),
                pane === "variables" && [h(StarryVariableCatalogue, { entries: variableEntries, error: variableError, copy: copy }),
                  copyText !== null && h("textarea", { readOnly: true, value: copyText, "aria-label": "手动复制变量" }),
                  h("h3", null, "本会话覆盖"), h("p", null, "只影响当前会话，点击底部「应用到本会话」生效。")],
                ["rules", "replies", "variables"].includes(pane) && rowList(), pane === "variables" && variableDefaults(),
                pane === "replies" && h("small", null, "在这里复制纯文本，切回对话后粘贴。快捷回复不会自动发送。")),
              pane === "preset" && view?.unplacedLore?.length > 0 && h("details", null,
                h("summary", null, "最近匹配但未投递的世界书 · " + view.unplacedLore.length),
                h("p", null, "条目需要当前 DSH 无法提供的消息角色或插入位置。"),
                h("ul", null, view.unplacedLore.map(entry => h("li", { key: JSON.stringify([entry.book, entry.uid]) },
                  entry.book + " / " + entry.uid + " · " + entry.placement.role + " · " +
                  ({ before: "角色预设前", after: "角色预设后", atDepth: "聊天深度 " + entry.placement.depth,
                    anTop: "作者注释前", anBottom: "作者注释后", emTop: "示例前", emBottom: "示例后",
                    outlet: "出入口 " + (entry.placement.outlet || "") }[entry.placement.position]))))),
              pane === "preset" && requestHistory(),
              h("footer", { className: "starry-config-bar starry-config-footer" }, h("small", null, dirty ? "有未应用的会话修改" : "当前配置已应用"),
                h("div", { className: "starry-config-row" }, configButton("预览草稿", () => showPreview(true), { disabled: !dirty || work }),
                  configButton("放弃修改", () => edit(null), { disabled: !dirty || work }),
                  configButton("应用到本会话", () => { void action("apply", draft); }, { className: "starry-save", disabled: !dirty || work }),
                  configButton("重新读取", () => { if (active.current) void read(active.current); }, { disabled: work }))))))));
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
        var revision = 0;
        async function refresh() {
          if (document.hidden || controller.signal.aborted) return;
          var ticket = ++revision;
          try {
            var response = await fetch("api/starry.role-selection?session=" + encodeURIComponent(props.sessionId),
              { signal: controller.signal, cache: "no-store" });
            var data = response.ok ? await response.json() : null;
            if (!controller.signal.aborted && ticket === revision) status[1](data);
          } catch (_) { /* Keep the latest known status during a host reconnect. */ }
        }
        void refresh();
        var timer = setInterval(refresh, 5000);
        function changed(event) { if (event.detail === props.sessionId) void refresh(); }
        window.addEventListener("starry:role-changed", changed);
        document.addEventListener("visibilitychange", refresh);
        return function () {
          controller.abort();
          clearInterval(timer);
          window.removeEventListener("starry:role-changed", changed);
          document.removeEventListener("visibilitychange", refresh);
        };
      }, [props.sessionId, props.active]);
      var data = status[0];
      var version = data && data.snapshot && "角色保存版 " + data.snapshot.characterVersion;
      var message = data && data.status && (props.detailed ? data.status.message : {
        online: "角色可用", offline: "角色离线可用", unavailable: "角色待恢复",
      }[data.status.state]);
      return data && reactJsxRuntime.jsx("span", {
        role: "status", className: "starry-role-use-status" + (props.detailed ? " is-detailed" : ""),
        children: [version, message].filter(Boolean).join(" · "),
      });
    }

    function StarryRoleVersions(props) {
      var h = react.createElement;
      var [versions, setVersions] = react.useState([]);
      var [cursor, setCursor] = react.useState("");
      var [page, setPage] = react.useState(null);
      var [workspace, setWorkspace] = react.useState("");
      var [task, setTask] = react.useState(null);
      var [targets, setTargets] = react.useState([]);
      var running = react.useRef(false);
      var request = react.useRef(null);
      var batchActive = react.useRef(null);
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
        setTask(null);
      }
      async function prepareBatch(snapshotId, previous) {
        var selected = previous ? previous.filter(entry => entry.previewRequired).map(entry => entry.row)
          : props.recoveryCandidates.filter(row => targets.includes(row.id));
        if (!selected.length) return;
        var batch = { cancelled: false, current: null };
        batchActive.current = batch;
        var entries = previous ? [...previous] : [];
        try {
          for (var [index, row] of selected.entries()) {
            var id = window.crypto.randomUUID();
            batch.current = id;
            progress({ message: "正在检查 " + row.label + "（" + (index + 1) + "/" + selected.length + "）…" });
            var result = await awaitRoleOperation({ action: "start", kind: "update", requestId: id,
              sourceId: row.id, snapshotId: snapshotId, recoveryOnly: true }, progress);
            if (batch.cancelled || result.status !== "prepared" || !result.snapshotId
              || (snapshotId && result.snapshotId !== snapshotId)) {
              throw new Error("批量恢复未准备完成");
            }
            snapshotId = result.snapshotId;
            var entry = { row: row, id: id, preview: result };
            if (previous) entries[entries.findIndex(item => item.row.id === row.id)] = entry;
            else entries.push(entry);
          }
          setTask({ batch: entries, message: previous ? "预览已更新，请核对后再次确认恢复。" : null });
        } catch (error) {
          if (!previous) throw error;
          setTask({ batch: entries, message: error.message, error: true });
        } finally { batchActive.current = null; }
      }
      async function applyBatch(entries) {
        var failed = [], completed = 0;
        for (var entry of entries) {
          try {
            progress({ message: "正在恢复 " + entry.row.label + "…" });
            var result = await awaitRoleOperation({ action: "apply", requestId: entry.id }, progress);
            if (result.status === "prepared") {
              failed.push({ ...entry, error: "角色版本需要重新预览并确认", previewRequired: true });
              continue;
            }
            if (result.status !== "committed") throw new Error("恢复未确认");
            completed += 1;
            roleChanged(entry.row.id);
            setTargets(previous => previous.filter(id => id !== entry.row.id));
          } catch (error) {
            failed.push({ ...entry, error: error.message, previewRequired: error.code === "preview_required" });
          }
        }
        setTask({ batch: failed, message: "已恢复 " + completed + " 个会话"
          + (failed.length ? "；" + failed.length + " 个未完成" : "，下个新回合生效。"), error: failed.length > 0 });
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
      return h("section", { "aria-label": props.newOnly ? "新建角色会话" : "角色版本" },
        h(StarryRoleUseStatus, { sessionId: props.sessionId, active: true, detailed: true }),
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
        !props.newOnly && props.recoveryCandidates?.length > 0 && h("fieldset", {
          disabled: task?.busy || Boolean(task?.batch?.length),
        }, h("legend", null, "批量恢复此角色的旧会话"),
        h("p", null, "原快照无法核实的会话可选择一个可用版本。已有可用版本的会话不会被替换。"),
        h("button", { type: "button", onClick: function () {
          setTargets(targets.length === props.recoveryCandidates.length ? [] : props.recoveryCandidates.map(row => row.id));
        } }, targets.length === props.recoveryCandidates.length ? "取消全选" : "全选"),
        props.recoveryCandidates.map(row => h("label", { key: row.id }, h("input", {
          type: "checkbox", checked: targets.includes(row.id), onChange: function (event) {
            setTargets(event.target.checked ? targets.concat(row.id) : targets.filter(id => id !== row.id));
          },
        }), row.label)),
        h("button", { type: "button", disabled: !targets.length || page?.mode === "offline",
          onClick: function () { void run(function () { return prepareBatch(undefined); }); },
        }, "预览用最新版批量恢复")),
        versions.map(function (version) {
          return h("div", { key: version.id, className: "starry-config-version-row" },
            h("span", { title: version.id }, ["角色卡保存版 " + version.characterVersion,
              "快照 " + version.id.slice(0, 10), version.id === page?.activeId ? "此会话正在使用" : null,
              version.createdAt ? new Date(version.createdAt).toLocaleString() : null,
              version.offlineUntil ? "可离线至 " + new Date(version.offlineUntil).toLocaleString()
                : version.cached ? "本机有缓存" : null].filter(Boolean).join(" · ")),
            h("button", { disabled: task?.busy, onClick: function () {
              void run(function () { return prepare(version.id, Boolean(props.newOnly)); });
            } }, props.newOnly ? "用此版新建" : "预览并应用"),
            h(StarryMenu, { label: "保存版 " + version.characterVersion + "：更多操作", disabled: task?.busy, items: [
              { label: "复制快照 ID", run: () => { void run(async function () {
                await navigator.clipboard.writeText(version.id);
                setTask({ message: "已复制快照 ID" });
              }); } },
              !props.newOnly && { label: "用此版新建", run: () => { void run(function () { return prepare(version.id, true); }); } },
              !props.newOnly && targets.length > 0 && { label: "预览批量恢复", disabled: Boolean(task?.batch?.length),
                run: () => { void run(function () { return prepareBatch(version.id); }); } },
            ] }));
        }),
        task?.batch?.length > 0 && h("div", null,
          h("h3", null, "恢复为角色卡保存版 " + task.batch[0].preview.characterVersion),
          h("p", null, "旧快照未认证。确认后将保留每条会话的聊天记录、工作区和本地配置。"),
          task.batch.map(entry => h("details", { key: entry.id }, h("summary", null, entry.row.label,
            entry.error && "：" + entry.error),
          h("strong", null, "世界书及绑定"), changes(entry.preview.books, bookLabel, false),
          h("strong", null, "角色 Skill"), changes(entry.preview.skills, skillLabel, false),
          entry.preview.unavailable?.map(item => h("p", { key: item.id }, "可选 Skill「" + item.name + "」将停用：" + item.reason)))),
          task.batch.some(entry => entry.previewRequired)
            ? h("button", { onClick: function () {
              void run(function () { return prepareBatch(task.batch[0].preview.snapshotId, task.batch); });
            } }, "重新预览失效的会话")
            : h("button", { onClick: function () { void run(function () { return applyBatch(task.batch); }); } },
              task.error ? "重试未完成的会话" : "确认恢复 " + task.batch.length + " 个会话"),
          h("button", { onClick: function () { setTask(null); } }, "返回版本列表")),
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
            var batch = batchActive.current;
            if (batch) batch.cancelled = true;
            var id = batch ? batch.current : request.current?.id;
            request.current = null;
            if (id && cancelRoleConversation) void cancelRoleConversation(id).catch(function (error) {
              setTask({ message: error.message, error: true });
            });
          }, onError: function (error) { setTask({ message: error.message, error: true }); } }));
    }

    function StarryRolePageContent(props) {
      var sessionId = props.sessionId;
      var summary = useRoleSummary(props.sessions, sessionId);
      var target = appearance(summary);
      var enabled = useBackgroundPreference(sessionId);
      var entry = react.useSyncExternalStore(function (listener) {
        rolePageListeners.add(listener);
        return function () { rolePageListeners.delete(listener); };
      }, function () { return rolePageEntry; });
      var mode = props.back && entry?.sessionId === sessionId ? entry.mode : "detail";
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
      if (mode === "new") return react.createElement("div", { className: "starry-role-manager" },
        react.createElement("header", null, react.createElement("h2", null, "新建角色会话"),
          configButton("返回角色详情", function () { selectRolePage(props.layout, props.sessions, sessionId, "detail"); })),
        react.createElement(StarryRoleManagement, {
          sessionId: sessionId, sessions: props.sessions, workspaces: props.workspaces,
          target: target, newOnly: true,
        }));
      return reactJsxRuntime.jsx(StarryWebPage, {
        path: characterPath(target), focused: true, label: "Starry", active: props.active,
        toolbarAction: [back, reactJsxRuntime.jsx(StarryRoleUseStatus, {
          sessionId: props.sessionId, active: props.active,
        }), reactJsxRuntime.jsx("button", {
          type: "button", onClick: function () { selectConfigPage(props.layout, props.sessions, sessionId, "role"); },
          children: target.pendingRecovery ? "恢复角色版本" : "版本管理",
        }), reactJsxRuntime.jsx("button", {
          type: "button", "aria-pressed": enabled[0],
          onClick: function () { enabled[1](!enabled[0]); },
          children: "显示会话背景",
        })].filter(Boolean),
      });
    }

    function StarryRoleManagement(props) {
      var h = react.createElement;
      var list = react.useSyncExternalStore(
        listener => props.sessions.subscribe(listener), () => props.sessions.getSnapshot());
      var workspaces = react.useSyncExternalStore(
        listener => props.workspaces.subscribe(listener), () => props.workspaces.getSnapshot());
      var target = props.target;
      var candidates = list.ids.flatMap(function (id) {
        var row = list.byId[id], role = appearance(row);
        return role?.pendingRecovery && role.id === target.id && role.backendId === target.backendId
          && role.accountId === target.accountId && !workspaces.archivedSessionIds.includes(id)
          ? [{ id: id, label: roleSessionTitle(row) + (row.updatedAt ? " · " + new Date(row.updatedAt).toLocaleString() : "") }]
          : [];
      });
      return h("div", { className: "starry-config-versions" },
        h(StarryRoleVersions, { sessionId: props.sessionId, newOnly: props.newOnly,
          workspaces: workspaces.items, recoveryCandidates: candidates }));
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
            key: retained[0], sessionId: retained[0], sessions: props.sessions, workspaces: props.workspaces,
            layout: props.layout,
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
      function openRole(id, mode) {
        props.onOpenRole(id, mode);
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
                  group.identity && sourceSession && canCreate && !props.archived.has(sourceSession.id)
                    && reactJsxRuntime.jsx("button", { type: "button", className: "starry-role-menu",
                    title: "新建会话", "aria-label": group.title + "：新建会话",
                    onClick: function (event) { event.preventDefault(); event.stopPropagation(); openRole(sourceSession.id, "new"); },
                    children: reactJsxRuntime.jsx(primitives.IconNewChatOutlineRegular, { size: 14 }),
                  }),
                  group.identity && sourceSession && props.renderFactorySlot("contextMenu.button", {
                    target: { kind: "starry-role", value: { key: group.key, sessionId: sourceSession.id } },
                    className: "starry-role-menu", label: group.title + "：更多角色操作",
                  }),
                ],
              }),
            ],
          }),
          reactJsxRuntime.jsx("div", { className: "starry-role-group-sessions",
            children: visible.map(function (session) {
              var title = roleSessionTitle(session);
              var owner = { sessionId: session.id, displayTitle: title };
              var workspace = group.workspaces.get(session.id);
              var workspaceTitle = workspace
                ? workspace.displayTitle || workspace.title || workspace.path
                : "工作区待修复";
              return reactJsxRuntime.jsxs("div", {
                className: "starry-role-row", title: title,
                "data-pinned": props.pinned.has(session.id),
                "data-archived": props.archived.has(session.id),
                "aria-current": session.id === (active && active.id) ? "page" : undefined,
                children: [
                  reactJsxRuntime.jsx("button", {
                    type: "button", className: "starry-role-title", title: title + " · " + workspaceTitle,
                    disabled: props.archived.has(session.id),
                    onClick: function () {
                      if (props.archived.has(session.id)) return;
                      try { window.localStorage.setItem(ROLE_LAST_OPEN + group.key, session.id); } catch (_) { /* still open */ }
                      props.onOpen(session.id);
                    },
                    children: [title, appearance(session)?.pendingRecovery && reactJsxRuntime.jsx("small", {
                      className: "starry-role-recovery-label", children: " · 待恢复",
                    }, "recovery")],
                  }),
                  reactJsxRuntime.jsxs("span", {
                    className: "starry-role-actions",
                    onClick: function (event) { event.stopPropagation(); },
                    children: props.renderFactorySlot("contextMenu.button", {
                      target: { kind: "session", value: owner },
                      label: title + "：更多操作", className: "starry-role-menu",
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
              [session.id, roleSessionTitle(session), group.title, group.source, session.cwd]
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
                Object.assign({}, props, { group: group, pinned: pinned, archived: archived,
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
      ctx.inject(["sessions"], function (summaryCtx) {
        summaryCtx.effect(function () { return hydrateRoleSummaries(summaryCtx.sessions); });
      });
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
      ctx.inject(["slots", "sessions", "uiWorkspace", "layout", "workspaces"], function (roleCtx) {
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
        roleCtx.slots.inject("conversation.composer", function () {
          return roleCtx.slots.register({ name: "conversation.composer", priority: -5,
            select: function (owner) {
              return !owner.pendingInteraction && appearance(sessions.getSnapshot().byId[owner.sessionId])?.pendingRecovery
                ? { sessionId: owner.sessionId } : null;
            },
            inject: function (sessionId) {
              return { onRestore: function () { selectConfigPage(roleCtx.layout, sessions, sessionId, "role"); } };
            },
          }, function (props) {
            return react.createElement("div", { className: "starry-recovery-composer" },
              react.createElement("span", { role: "status" }, "聊天记录仍可查看。恢复角色版本后即可继续对话。"),
              configButton("恢复角色版本", props.onRestore));
          });
        });
        roleCtx.slots.inject("conversation.view", function () {
          return roleCtx.slots.register({ name: "conversation.view", id: CONFIG_PANEL,
            label: function () { return "对话配置"; }, order: 21,
            inject: function (sessionId) { return { sessionId: sessionId, sessions: roleCtx.sessions,
              workspaces: roleCtx.workspaces }; },
          }, StarryConfigSeat);
        });
        roleCtx.slots.inject("conversation.session.header", function () {
          var native = roleCtx.slots.entriesOfSlot("conversation.session.header")[0];
          if (!native) return;
          // Reuse the header's session store and injected selectView callback.
          // This invisible contribution adds no button or replacement header.
          return roleCtx.slots.register({ name: "conversation.session.header.utilities", id: "starry-config-navigation",
            store: native.store,
            inject: function (sessionId, actions) {
              return { sessionId: sessionId, selectView: native.inject(sessionId, actions).selectView };
            },
          }, StarryConfigNavigation);
        });
        roleCtx.slots.inject("main", function () {
          return roleCtx.slots.register({ name: "main", key: CONFIG_PANEL,
            inject: function () { return { selection: selection, sessions: roleCtx.sessions,
              workspaces: roleCtx.workspaces,
              back: function () { roleCtx.layout.selectPanel(null); } }; },
          }, StarryBlankConfigSeat);
        });
        roleCtx.slots.inject("shell.overlay", function () {
          return roleCtx.slots.register({ name: "shell.overlay", id: "starry-role-backdrop",
            inject: function () { return { selection: selection, sessions: sessions, view: view, workspaces: roleCtx.workspaces.list,
              layout: roleCtx.layout,
              back: function () { roleCtx.layout.selectPanel(null); } }; },
          }, StarryWindowLayer);
        });
      });
      ctx.inject(["sessions", "workspaces", "uiWorkspace"], function (sidebarCtx) {
        sidebarCtx.inject(["contextMenus"], function (menuCtx) {
          function roleGroup(target) {
            return roleIdentityGroups(sidebarCtx.sessions.list.getSnapshot(),
              sidebarCtx.workspaces.list.getSnapshot(), new Set(), new Map())
              .find(group => group.identity && group.key === target.key);
          }
          function roleSource(target) {
            var group = roleGroup(target);
            return group?.sessions.find(session => session.id === target.sessionId);
          }
          menuCtx.slots.inject("contextMenu.icon", function* () {
            for (var entry of [
              ["starry.role.detail", primitives.IconEyeOutlineRegular],
              ["starry.role.versions", primitives.IconLayersOutlineRegular],
              ["starry.role.delete", primitives.IconTrashOutlineRegular],
            ]) yield menuCtx.slots.register({ name: "contextMenu.icon", key: entry[0] }, entry[1]);
          });
          menuCtx.effect(function () {
            return menuCtx.contextMenus.register({
              id: "starry.role.actions", target: "starry-role", order: 50,
              observe: () => [sidebarCtx.sessions.list, sidebarCtx.workspaces.list],
              resolve: function (target) {
                if (!roleSource(target)) return [];
                var unavailable = sidebarCtx.workspaces.list.getSnapshot().archivedSessionIds.includes(target.sessionId);
                return [["detail", "查看角色"], ["versions", "版本管理"]].map(function (entry) {
                  return { id: entry[0], label: entry[1], disabled: unavailable,
                    icon: { key: "starry.role." + entry[0] },
                    run: function () {
                      if (!roleSource(target)
                        || sidebarCtx.workspaces.list.getSnapshot().archivedSessionIds.includes(target.sessionId)) return;
                      sidebarCtx.uiWorkspace.openSession(target.sessionId);
                      selectRolePage(ctx.layout, sidebarCtx.sessions.list, target.sessionId, entry[0]);
                    } };
                });
              },
            });
          });
          menuCtx.inject(["remoteAccess"], function (accessCtx) {
            var request = null, listeners = new Set();
            var deletion = {
              getSnapshot: () => request,
              subscribe: function (listener) { listeners.add(listener); return () => listeners.delete(listener); },
            };
            function publish(value) { request = value; listeners.forEach(listener => listener()); }
            function archiveAccess(id) {
              return accessCtx.remoteAccess.source("session", id, "workspace/archiveSession");
            }
            function remaining(target) {
              var archived = sidebarCtx.workspaces.list.getSnapshot().archivedSessionIds;
              return roleGroup(target)?.sessions.filter(session => !archived.includes(session.id)) || [];
            }
            accessCtx.effect(function () {
              return menuCtx.contextMenus.register({
                id: "starry.role.delete", target: "starry-role", order: 300,
                observe: target => [sidebarCtx.sessions.list, sidebarCtx.workspaces.list,
                  ...remaining(target).map(session => archiveAccess(session.id))],
                resolve: function (target) {
                  var rows = remaining(target);
                  if (!rows.length) return [];
                  return [{ id: "delete", label: "删除角色", icon: { key: "starry.role.delete" },
                    danger: true, separatorBefore: true,
                    disabled: rows.some(session => !archiveAccess(session.id).getSnapshot()),
                    run: function () {
                      var group = roleGroup(target), current = remaining(target);
                      if (!group || !current.length || current.some(session => !archiveAccess(session.id).getSnapshot())) return;
                      publish({ target: target, title: group.title, ids: current.map(session => session.id) });
                    } }];
                },
              });
            });
            function close() { if (!request?.busy) publish(null); }
            async function confirm() {
              if (!request || request.busy) return;
              var captured = request;
              publish(Object.assign({}, captured, { busy: true, error: null }));
              try {
                var rows = remaining(captured.target);
                if (rows.some(session => !captured.ids.includes(session.id))) {
                  throw new Error("角色会话列表已变化，请关闭后重新选择「删除角色」。");
                }
                if (rows.some(session => !archiveAccess(session.id).getSnapshot())) {
                  throw new Error("没有归档全部角色会话的权限，请核对权限后重试。");
                }
                for (var id of captured.ids) {
                  if (!remaining(captured.target).some(session => session.id === id)) continue;
                  if (!archiveAccess(id).getSnapshot()) throw new Error("会话归档权限已变化，请核对后重试。");
                  await sidebarCtx.uiWorkspace.archiveSession(id, { stopActivity: true });
                }
                if (remaining(captured.target).length) {
                  throw new Error("仍有未归档的角色会话，请关闭后重新选择「删除角色」。");
                }
                publish(null);
                menuCtx.contextMenus.notify("角色已移出默认侧栏，可从归档列表恢复。", true);
              } catch (error) {
                publish(Object.assign({}, captured, { busy: false, error: error.message || String(error) }));
              }
            }
            accessCtx.slots.inject("shell.overlay", function () {
              return accessCtx.slots.register({ name: "shell.overlay", id: "starry-role-delete" }, function () {
                var value = react.useSyncExternalStore(deletion.subscribe, deletion.getSnapshot);
                var h = react.createElement;
                return value && h(primitives.Modal, { open: true, title: "删除角色", closeLabel: "关闭",
                  onClose: close,
                  description: "将「" + value.title + "」的 " + value.ids.length
                    + " 个会话归档并移出默认侧栏。聊天记录、工作区文件和 Starry 角色卡保留，可从归档列表恢复。运行中的会话将停止。",
                  footer: h(react.Fragment, null,
                    h(Button, { variant: "outline", disabled: value.busy, onClick: close }, "取消"),
                    h(Button, { variant: "outline", disabled: value.busy, onClick: () => { void confirm(); },
                      style: { color: "var(--dsw-alias-state-error-primary)" } }, value.busy ? "正在移除…" : "删除角色")),
                }, value.error && h("p", { role: "alert" }, value.error));
              });
            });
            accessCtx.effect(function () { return () => { listeners.clear(); request = null; }; });
          });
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
                    selectRolePage(ctx.layout, sidebarCtx.sessions.list, target.sessionId, "detail");
                  },
                }, {
                  id: "open-conversation-config", label: "对话配置", disabled: unavailable,
                  run: function () {
                    var current = sidebarCtx.sessions.list.getSnapshot().byId[target.sessionId];
                    if (!isRoleSession(current) || !current.blank
                      || sidebarCtx.workspaces.list.getSnapshot().archivedSessionIds.includes(target.sessionId)) return;
                    sidebarCtx.uiWorkspace.openSession(target.sessionId);
                    selectConfigPage(ctx.layout, sidebarCtx.sessions.list, target.sessionId);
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
            onOpenRole: function (id, mode) { sidebarCtx.uiWorkspace.openSession(id); selectRolePage(ctx.layout, sidebarCtx.sessions.list, id, mode); },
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
              panelInfo: ctx.layout.panelInfo,
              onClick: function () { ctx.layout.selectPanel("starry-profile"); },
            }));
          });
      });
      ctx.inject(["slots", "configForms"], function (settingsCtx) {
        var mirror = settingsCtx.configForms.describe();
        settingsCtx.slots.inject("plugins.row.config", function () {
          return settingsCtx.slots.register({
            name: "plugins.row.config", key: "@starry/dsh-plugin#" + STARRY_SETTINGS,
            inject: () => ({ mirror }),
          }, StarrySettings);
        });
      });
    }

    module.exports = api;
    return module.exports;
  }
});
