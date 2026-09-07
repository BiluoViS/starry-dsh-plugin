/**
 * @starry/dsh-plugin — browser half.
 *
 * Contributes one card to the settings "Plugin configuration" tab through the
 * official `settings.plugin.item` slot, editing the `starry` settings
 * namespace (characterCardId / worldbookId / injectRatio) that the host side
 * registers and reads. Written as a plain CJS module for DSH's
 * `window.__ModuleLoader__`; no build step.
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
    var IconPlus = primitives.IconPlusOutline16;
    var IconClose = primitives.IconCloseOutline16;

    var name = "starry-client";
    /**
     * `connection` and `remote` are REQUIRED even though this file never touches
     * them: `settingsScope.bind()` resolves the transport through the CALLER's
     * context (`ctx.get("connection")` for the api, `ctx.get("remote")` for the
     * forwarded `settings/document-updated` invalidation). Omitting them makes
     * those lookups fail inside bind, so the scope never reads the Host and the
     * card stays unavailable forever. The official cards inject the same set.
     */
    var inject = ["slots", "settingsScope", "connection", "remote"];

    /** Default injection budget ratio, mirroring the host-side schema default. */
    var DEFAULT_INJECT_RATIO = 0.7;

    // #region stylesheet
    /**
     * Card + field chrome, mirroring the official cards through the same design
     * tokens. Injected once, tagged so a reload does not stack duplicates.
     */
    var CSS = [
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
      /* worldbook rows: input grows, delete button keeps its intrinsic width */
      ".starry-rows{flex-direction:column;gap:6px;display:flex}",
      ".starry-row{align-items:center;gap:6px;display:flex}",
      ".starry-row>span:first-child{flex:1 1 auto;min-width:0}",
      ".starry-rowdel{flex:0 0 auto}",
      ".starry-rowadd{margin-top:2px}",
      /* bind-role dialog: Modal owns the card chrome, we only stack the fields */
      ".starry-dlg-field{flex-direction:column;gap:6px;display:flex}",
      ".starry-dlg-field+.starry-dlg-field{margin-top:14px}",
      ".starry-dlg-error{color:var(--dsw-alias-label-error,#e5484d);margin-top:10px;font-size:12px}",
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
      ".starry-discard:focus-visible,.starry-save:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}"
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

    /**
     * The module's public surface.
     *
     * Settings card only. The per-session binding dialog and its store were
     * removed in task 9.2: the plugin submits its workspace and the planner
     * resolves the binding, so a second place to choose a card would be a second
     * authority -- and when two authorities disagree the symptom is the model
     * answering as the wrong character, with nothing on screen to explain it.
     *
     * A session id was never a good binding key for a person to work with
     * either; bindings are configured per workspace in the Starry app.
     *
     * The host session menu patch in `dsh-client-ui-workspace` is written
     * defensively (it requires this module in a try/catch and guards on
     * `BindRoleDialog !== undefined`), so dropping the export leaves it inert
     * rather than broken.
     */
    var api = {
      name: name,
      inject: inject,
      apply: apply
    };

    function apply(ctx) {
      var scope = ctx.settingsScope.bind({ namespace: "starry" });
      ctx.slots.inject("settings.plugin.item", function () {
        return ctx.slots.register(
          { name: "settings.plugin.item", id: "starry", order: 100 },
          function () { return reactJsxRuntime.jsx(StarryCard, { scope: scope }); }
        );
      });
    }

    module.exports = api;
    return module.exports;
  }
});
