/**
 * Task 9.3: injection still reaches the model after the binding source changed.
 *
 * This is the one claim in group 9 that source inspection cannot settle. 9.1 moved
 * binding resolution out of the host and 9.2 deleted the host's own binding store,
 * so "does a card still arrive at the model" became a question about a running
 * system: the host says where it is, a separate process decides what applies, and
 * the answer has to land in the two places the loop actually reads.
 *
 * So this drives the PRODUCTION seams. `apply` registers them on `ctx.on`, and a
 * stand-in ctx captures the two listeners and invokes them -- the same functions
 * the host runs, not a reimplementation. That matters specifically here: these
 * seams live inside the `apply` closure, which is exactly why two earlier
 * mutations (a host-side short circuit on the card seam, a smuggled card id in the
 * worldbook request) survived the entire suite. Nothing reached them.
 *
 * The planner is real too. `bin/serve.dart` runs over the test's original SillyTavern assets --
 * one card, three worldbooks, 22 entries -- with a real bindings file, and the
 * seams reach it over loopback HTTP through a discovery file, as in production. A
 * mocked `resolveInjections` would have agreed with itself while proving nothing
 * about the wire, the auth header or the request shape the planner accepts.
 *
 * Three things were discovered by running it rather than assumed, and each would
 * have been invisible to a mock:
 *   - the service authenticates with `Authorization: Bearer`, not the custom
 *     header the client's own docs made me expect;
 *   - the carrier had no bindings source at all, so every workspace-form request
 *     answered `noBinding` -- correct for a carrier that serves none, but it made
 *     the path the host now uses exclusively unexercisable outside the app;
 *   - asking for one book returns no entries even for a matching probe, because
 *     the always-on entries live in the other two. A narrower request is not a
 *     smaller answer; it is a different question.
 */
import { test as baseTest, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeHttpSeamAssets } from "./http-seam-assets.mjs";
import { withEmptyOwnerDomain } from "./gateway-owner-fixture.mjs";

import { ordinaryRoleStorage } from "./ordinary-role-storage.mjs";
import { apply } from "../lib/dsh/index.js";
import { availableInjectionTokens, resolveInjections, RESOLVE_INJECTIONS_PATH } from "../lib/client/index.js";

const PORT = 44905;
const API_KEY = "k-93-seams";
const SERVICE_DIR = process.env.STARRY_SERVICE_DIR ?? "D:\\Starry-AI\\starry_injection_service";
const DART = process.env.STARRY_TEST_DART;
const SKIP = DART === undefined || !existsSync(join(SERVICE_DIR, "bin", "serve.dart"));
const test = (name, fn) => baseTest(name, { skip: SKIP }, fn);

/**
 * The bound workspace, and the session that claims to be in it.
 *
 * Written to the bindings file in lower case while the host reports the original
 * case, so the normalisation the planner performs is part of what passes here
 * rather than something asserted separately.
 */
const WORKSPACE_PATH = "D:\\Workspace\\Project";
const BOUND_SESSION = "sess-bound";
const UNBOUND_SESSION = "sess-unbound";
const CURRENT_STEP_MODEL = "deepseek-v3-current-step";

let service;
let serviceExited = false;
let scratch = "";
let owner;
const originalFetch = globalThis.fetch;
const resolveRequests = [];

/** Captured production listeners, keyed by the event they registered for. */
const seams = new Map();
const warnings = [];

/** Minimal ctx: enough for `apply` to install its seams, nothing more. */
const disposers = [];
function makeCtx() {
  return {
    ...ordinaryRoleStorage(scratch),
    on(event, listener) {
      seams.set(event, listener);
      return () => {};
    },
    // installSettingsSection opens its own ctx.inject(["settings"], ...). With no
    // settings service the section never mounts and the composition entry stays
    // the source -- the headless case.
    inject(services, callback) {
      if (services.includes("storageDomain") || services.includes("workspaces")) callback(this);
    },
    logger: {
      info: () => {},
      warn: (line) => warnings.push(line),
      error: (line) => warnings.push(line),
      debug: () => {},
    },
    effect(fn) { const cleanup = fn(); if (typeof cleanup === "function") disposers.push(cleanup); },
    // The host maps a session to a workspace through this service; the plugin
    // submits the path it finds here together with the current-step model. One
    // session is in the bound workspace and one is in an unbound workspace.
    workspaces: {
      list: {
        get: () => ({
          items: [
            {
              workspaceId: "ws-probe",
              path: WORKSPACE_PATH,
              sessionIds: [BOUND_SESSION],
            },
            {
              workspaceId: "ws-other",
              path: "D:\\somewhere\\else",
              sessionIds: [UNBOUND_SESSION],
            },
          ],
        }),
      },
    },
    // No tokenMeter on purpose: AdapterCtx marks it optional, and its absence
    // must not stop injection.
  };
}

before(async () => {
  if (SKIP) return;
  scratch = mkdtempSync(join(tmpdir(), "starry-93-"));
  const discoveryFile = join(scratch, "endpoint.json");
  const bindingsFile = join(scratch, "bindings.json");
  const assetBindingFile = writeHttpSeamAssets(scratch);

  // All three books, because the always-on entries are spread across them.
  // Lower-cased path: the host will report the original case.
  writeFileSync(
    bindingsFile,
    JSON.stringify({
      workspaces: {
        "d:\\workspace\\project": {
          card: "atlas-watcher",
          worldbooks: [
            "atlas-observatory",
            "atlas-crews",
            "atlas-weather",
          ],
        },
      },
    }),
    "utf8",
  );

  const serviceOutput = [];
  service = spawn(
    DART,
    [
      "run",
      "bin/serve.dart",
      "--binding",
      assetBindingFile,
      "--bindings",
      bindingsFile,
      "--port",
      String(PORT),
      "--api-key",
      API_KEY,
      "--publish-discovery=true",
      "--discovery-file",
      discoveryFile,
    ],
    { cwd: SERVICE_DIR, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
  );

  service.stdout.on("data", (chunk) => serviceOutput.push(chunk.toString()));
  service.stderr.on("data", (chunk) => serviceOutput.push(chunk.toString()));
  service.on("error", (error) => serviceOutput.push(error.stack ?? String(error)));
  service.on("exit", () => {
    serviceExited = true;
  });

  const deadline = Date.now() + 120_000;
  let ready = false;
  while (Date.now() < deadline) {
    if (serviceExited) break;
    if (existsSync(discoveryFile)) {
      try {
        const response = await fetch(`http://127.0.0.1:${PORT}/v1/health`, {
          headers: {
            Authorization: `Bearer ${API_KEY}`,
            "X-Starry-Api-Version": "1",
          },
        });
        if (response.ok) {
          const health = await response.json();
          // Asserted rather than trusted: a suite that passed against an empty
          // inventory would prove nothing about injection, and an empty inventory
          // is the state this project sat in for a long time.
          assert.equal(health.assets.worldbooks, 3, "expected 3 real worldbooks");
          assert.equal(health.assets.characterCards, 1);
          ready = true;
          break;
        }
      } catch {
        // not listening yet
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.ok(
    ready,
    `injection service did not become ready; output: ${serviceOutput.join("")}`,
  );

  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.endsWith(RESOLVE_INJECTIONS_PATH) && typeof init?.body === "string") {
      resolveRequests.push(JSON.parse(init.body));
    }
    return await originalFetch(input, init);
  };

  const ctx = makeCtx();
  owner = withEmptyOwnerDomain(ctx, scratch);
  apply(ctx, { endpointFile: discoveryFile, injectRatio: 0.7 });
  await owner.ready();

  assert.ok(seams.has("system-prompt/assemble"), "card seam did not register");
  assert.ok(seams.has("agent/pre-step"), "worldbook seam did not register");
});

after(async () => {
  if (SKIP) return;
  await owner?.close();
  globalThis.fetch = originalFetch;
  if (service?.pid !== undefined && !serviceExited) {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(service.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
    } else {
      try {
        process.kill(service.pid, "SIGTERM");
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    }
    const deadline = Date.now() + 5_000;
    while (!serviceExited && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    // A child that ignores SIGTERM must not keep the suite alive forever.
    if (!serviceExited) {
      try {
        process.kill(service.pid, "SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  if (scratch && existsSync(scratch)) {
    rmSync(scratch, { recursive: true, force: true });
  }
});

/**
 * A session whose log is empty: nothing injected yet.
 *
 * Deliberately no `append`: BindableSession declares none, so the log is
 * read-only from the plugin's side -- enforced by the compiler, which is why 9.2
 * dropped the test that also asserted it.
 */
/**
 * A host message.
 *
 * content is a BLOCK ARRAY, not a string. lattenText counts only
 * {type:'text'} blocks on purpose, so worldbook keywords cannot fire on tool
 * results or reasoning -- i.e. on the model's own output. Passing a bare string
 * yields an empty probe and the seam then correctly injects nothing, which is how
 * this test first failed.
 */
function userMessage(text) {
  return { role: "user", content: [{ type: "text", text }] };
}
function makeAgent(id = BOUND_SESSION) {
  return {
    id,
    session: {
      // events is load-bearing: scanInjectedKeys iterates it to build the
      // alreadyInjected set, so a session without it makes the seam THROW and
      // fail open -- which looks identical to "no entries matched" unless you
      // read the warning. That is how this test failed twice. Empty array means
      // nothing has been injected into this session yet.
      snapshotEvents: () => [],
      read: () => ({ messages: [] }),
    },
  };
}

async function assembleStep(agent, model = CURRENT_STEP_MODEL) {
  const seam = seams.get("system-prompt/assemble");
  const base = {
    sections: [{ name: "host:base", text: "you are a tool" }],
    variables: { model },
  };
  return await seam({}, { agent }, async () => base);
}

test("a bound workspace gets its persona section from the current-step model", async () => {
  const agent = makeAgent();
  const result = await assembleStep(agent);

  // The host decides nothing about bindings now, so a section appearing here
  // means the whole round trip worked: path submitted, path normalised, binding
  // matched, card loaded and rendered, section returned.
  const starry = result.sections.filter(
    (section) => section.name === "starry:character-card",
  );
  assert.equal(
    starry.length,
    1,
    `expected one card section, got ${JSON.stringify(result.sections.map((s) => s.name))}; warnings: ${JSON.stringify(warnings)}`,
  );

  // The real fixture card, not a placeholder.
  assert.match(starry[0].text, /陆离/);

  // Injection adds; it never replaces what the host assembled.
  assert.ok(result.sections.some((section) => section.name === "host:base"));
  assert.equal(
    resolveRequests.at(-1)?.model,
    CURRENT_STEP_MODEL,
    JSON.stringify(resolveRequests),
  );
});

test("an unbound workspace gets no section, and no error", async () => {
  const agent = makeAgent(UNBOUND_SESSION);
  const result = await assembleStep(agent);

  // `noBinding` is a legitimate answer, distinct from a failure: the step
  // proceeds with the host's own prompt untouched.
  assert.deepEqual(
    result.sections.map((section) => section.name),
    ["host:base"],
  );
});

test("a diagnostic assembly with no agent is left untouched", async () => {
  const seam = seams.get("system-prompt/assemble");
  const base = { sections: [{ name: "host:base", text: "x" }] };

  const result = await seam({}, {}, async () => base);

  // No agent means this is not a model request; injecting a persona would
  // misreport what an agent would actually send.
  assert.deepEqual(
    result.sections.map((section) => section.name),
    ["host:base"],
  );
});

test("worldbook entries use the same current-step model as the card", async () => {
  const agent = makeAgent();
  await assembleStep(agent);
  const seam = seams.get("agent/pre-step");
  const claimed = [userMessage("蓝雾是什么？")];
  const decision = { kind: "enter", messages: [...claimed] };

  const result = await seam(
    { agent, messages: claimed },
    async () => decision,
  );

  assert.equal(result.kind, "enter");
  assert.ok(
    result.messages.length > claimed.length,
    `nothing was injected; warnings: ${JSON.stringify(warnings)}`,
  );

  // Injected before the claimed batch, so the entries are context the user's
  // message is read against rather than a reply to it.
  const injected = result.messages.slice(0, result.messages.length - claimed.length);
  assert.ok(injected.length >= 1);

  // The claimed message survives intact and stays last.
  const last = result.messages[result.messages.length - 1];
  assert.equal(last.content[0].text, "蓝雾是什么？");
  assert.equal(
    resolveRequests.at(-1)?.model,
    CURRENT_STEP_MODEL,
    JSON.stringify(resolveRequests),
  );
});

test("the same workspace is resolved again when the current-step model changes", async () => {
  const agent = makeAgent();
  const firstModel = "deepseek-cache-a";
  const secondModel = "deepseek-cache-b";
  const before = resolveRequests.length;

  await assembleStep(agent, firstModel);
  await assembleStep(agent, secondModel);

  const cardRequests = resolveRequests.slice(before).filter((request) => request.probe === undefined);
  assert.deepEqual(
    cardRequests.map((request) => request.model),
    [firstModel, secondModel],
    JSON.stringify(resolveRequests),
  );
});

test("later assemblies re-resolve the same workspace and model", async () => {
  const agent = makeAgent();
  const before = resolveRequests.length;
  await assembleStep(agent);
  await assembleStep(agent);
  assert.equal(resolveRequests.length - before, 2);
});

test("a missing assembly model fails open and does not issue a request", async () => {
  const seam = seams.get("system-prompt/assemble");
  const agent = makeAgent();
  const before = resolveRequests.length;
  const base = { sections: [{ name: "host:base", text: "x" }], variables: {} };

  const result = await seam({}, { agent }, async () => base);

  assert.deepEqual(result.sections.map((section) => section.name), ["host:base"]);
  assert.equal(resolveRequests.length, before);
});

test("a consumed model snapshot is not reused by a later pre-step", async () => {
  const agent = makeAgent();
  await assembleStep(agent);
  const seam = seams.get("agent/pre-step");
  const claimed = [userMessage("蓝雾是什么？")];
  const decision = { kind: "enter", messages: [...claimed] };

  await seam({ agent, messages: claimed }, async () => decision);
  const afterFirstStep = resolveRequests.length;
  const second = await seam({ agent, messages: claimed }, async () => decision);

  assert.deepEqual(second, decision);
  assert.equal(resolveRequests.length, afterFirstStep);
});

test("an unbound workspace injects no entries", async () => {
  const agent = makeAgent(UNBOUND_SESSION);
  await assembleStep(agent);
  const seam = seams.get("agent/pre-step");
  const claimed = [userMessage("蓝雾是什么？")];
  const decision = { kind: "enter", messages: [...claimed] };

  const result = await seam(
    { agent, messages: claimed },
    async () => decision,
  );

  assert.equal(result.messages.length, claimed.length);
});

test("a tool continuation claims nothing and injects nothing", async () => {
  const seam = seams.get("agent/pre-step");
  const decision = {
    kind: "enter",
    messages: [userMessage("prior")],
  };

  // Every step reaches this seam, including tool continuations, whose claimed
  // batch is empty. Nothing new was said, so there is nothing to match.
  const result = await seam({ agent: makeAgent(), messages: [] }, async () => decision);

  assert.deepEqual(result, decision);
});

/**
 * The two wired boundary fields, driven through the production seams against the
 * real service -- the only place that can show they actually travel.
 */
test("the recall override reaches the service on the worldbook call only", async t => {
  // A fresh apply with the knobs set, so this pins what the seam SENDS rather
  // than what a helper returns in isolation.
  const localSeams = new Map();
  const ctx = makeCtx();
  const localOwner = withEmptyOwnerDomain(ctx, scratch);
  t.after(() => localOwner.close());
  ctx.on = (event, listener) => {
    localSeams.set(event, listener);
    return () => {};
  };
  apply(ctx, {
    endpointFile: join(scratch, "endpoint.json"),
    injectRatio: 0.7,
    recallMinScore: 0.3,
    recallMaxCandidates: 2,
  });
  await localOwner.ready();

  const agent = makeAgent();
  const cardSeam = localSeams.get("system-prompt/assemble");
  await cardSeam({}, { agent }, async () => ({
    sections: [{ name: "host:base", text: "x" }],
    variables: { model: CURRENT_STEP_MODEL },
  }));

  // The card call selects no entries, so tuning recall there would be noise.
  const cardRequest = resolveRequests.at(-1);
  assert.equal(cardRequest?.probe, undefined);
  assert.equal(cardRequest?.recall, undefined);

  const claimed = [userMessage("宕╂簝鐥囨槸浠€涔堬紵")];
  const decision = { kind: "enter", messages: [...claimed] };
  const result = await localSeams.get("agent/pre-step")(
    { agent, messages: claimed },
    async () => decision,
  );

  // The service ACCEPTED it: a rejected body would come back 400 and the seam
  // would fail open with nothing injected.
  assert.ok(
    result.messages.length > claimed.length,
    `recall override was not accepted; warnings: ${JSON.stringify(warnings)}`,
  );
  assert.deepEqual(resolveRequests.at(-1)?.recall, { minScore: 0.3, maxCandidates: 2 });
});

test("no recall knobs means no recall field on the wire", async () => {
  // The default `apply` from `before` has no knobs set. An absent field lets each
  // book keep its own recallPolicy; sending one the user never chose would
  // override an author who deliberately tuned a book.
  const agent = makeAgent();
  await assembleStep(agent);
  const claimed = [userMessage("宕╂簝鐥囨槸浠€涔堬紵")];
  const decision = { kind: "enter", messages: [...claimed] };

  await seams.get("agent/pre-step")({ agent, messages: claimed }, async () => decision);

  const request = resolveRequests.at(-1);
  assert.ok(request !== undefined);
  assert.equal(request.probe !== undefined, true, "expected the worldbook call");
  assert.equal("recall" in request, false, JSON.stringify(request));
});

test("an unbound workspace stays fail-open while outcome is consumed", async () => {
  // The service answers `noBinding` for this workspace and `resolved` with zero
  // entries for a bound one that matched nothing. Both look identical on screen,
  // and the host is the only side that can tell the user which it was.
  //
  // What is pinned here is the property the seam is judged on: reading `outcome`
  // must not change the conversation. AGENTS.md section 1 makes fail-open
  // unconditional, and a diagnostic is exactly the kind of addition that quietly
  // introduces a throwing path -- `publishBindings` is therefore not awaited and
  // swallows its own failures. Here the settings service is absent entirely,
  // which is the headless case and the harshest version of that test.
  const agent = makeAgent(UNBOUND_SESSION);
  await assembleStep(agent);
  const claimed = [userMessage("宕╂簝鐥囨槸浠€涔堬紵")];
  const decision = { kind: "enter", messages: [...claimed] };
  const before = warnings.length;

  const result = await seams.get("agent/pre-step")(
    { agent, messages: claimed },
    async () => decision,
  );

  // Unchanged conversation: no entries added, nothing dropped, still `enter`.
  assert.equal(result.kind, "enter");
  assert.equal(result.messages.length, claimed.length);
  assert.equal(result.messages[0].content[0].text, "宕╂簝鐥囨槸浠€涔堬紵");

  // And no injection failure was logged: `noBinding` is a legitimate answer, not
  // an error, so consuming it must not start reporting one.
  const added = warnings.slice(before);
  assert.deepEqual(
    added.filter((line) => line.includes("threw")),
    [],
    JSON.stringify(added),
  );
});

test("a non-enter decision is passed through", async () => {
  const seam = seams.get("agent/pre-step");
  const decision = { kind: "halt" };

  const result = await seam(
    { agent: makeAgent(), messages: [userMessage("蓝雾")] },
    async () => decision,
  );

  assert.deepEqual(result, decision);
});

test("an explicitly pending legacy role cannot continue as an ordinary model turn", async () => {
  const agent = makeAgent();
  agent.session.snapshotEvents = () => [{ type: "plugin:starry/role", data: {
    schema: "starry.conversation-role", schemaVersion: 1, status: "unverified",
    identity: { backendId: "https://api.dustarry.com", accountId: "7",
      characterId: "20000000-0000-4000-8000-000000000001" },
    titleAtSelection: "Ada",
  } }];
  const messages = [userMessage("继续")];
  const decision = await seams.get("agent/pre-step")({ agent, messages }, async () => ({ kind: "enter", messages }));
  assert.deepEqual(decision, { kind: "reject" });
});

test("public allowance agrees with real HTTP exact-fit admission", async () => {
  const options = { baseUrl: `http://127.0.0.1:${PORT}`, apiKey: API_KEY, timeoutMs: 10_000 };
  const request = { worldbookIds: ["atlas-observatory"], probe: "" };
  const baseline = await resolveInjections(request, options);
  assert.ok(baseline && "entries" in baseline, JSON.stringify(baseline));
  assert.equal(baseline.entries.length, 1);
  const entry = baseline.entries[0];
  const cost = Math.ceil(entry.content.trim().length / 4) + 4;
  for (const remaining of [cost, cost - 1, 0]) {
    const budget = { contextWindow: 1000, currentEstimate: 900 - remaining, injectRatio: 0.9 };
    assert.equal(availableInjectionTokens(budget.contextWindow, budget.currentEstimate, budget.injectRatio), remaining);
    const result = await resolveInjections({ ...request, budget }, options);
    assert.ok(result && "entries" in result, JSON.stringify(result));
    assert.deepEqual(result.entries, remaining === cost ? [entry] : []);
  }
});
