// The bindings read: what a workspace resolves to, and how each failure differs.
//
// The distinction under most scrutiny is "nothing is bound" versus "we could not
// ask". Both produce an empty panel, but the advice is opposite -- bind a card
// versus check the connection -- so collapsing them would reproduce exactly the
// ambiguity `outcome` was added to remove on the resolve path.

import { strict as assert } from "node:assert";
import test from "node:test";

import { fetchBindings, isBindingsFailure } from "../lib/client/bindings.js";

const BASE = { baseUrl: "http://127.0.0.1:44777", apiKey: "sk-starry-test" };

function jsonResponse(status, body) {
  return async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
}

const VIEW = {
  profiles: [
    {
      id: "p1",
      name: "Default",
      isDefault: true,
      assets: [
        { locator: "local#character/card-1", role: "card", resourceType: "character", resourceId: "card-1" },
        { locator: "local#worldbook/wb-1", role: "worldbook" },
      ],
    },
  ],
  workspaces: [
    { normalizedPath: "d:\\proj", profileId: "p1", displayPath: "D:\\Proj\\" },
  ],
  openLibraries: ["local"],
};

test("a populated view survives the boundary field for field", async () => {
  const view = await fetchBindings({ ...BASE, fetchImpl: jsonResponse(200, VIEW) });

  assert.ok(!isBindingsFailure(view));
  assert.equal(view.profiles.length, 1);
  assert.equal(view.profiles[0].name, "Default");
  assert.equal(view.profiles[0].isDefault, true);
  assert.equal(view.profiles[0].assets.length, 2);
  assert.equal(view.profiles[0].assets[0].locator, "local#character/card-1");
  assert.equal(view.profiles[0].assets[0].resourceId, "card-1");
  assert.deepEqual(view.openLibraries, ["local"]);
});

test("displayPath is preserved separately from the matching key", async () => {
  // The key is case-folded and separator-stripped by the writer; showing it back
  // to the user would look like the app had mangled their path.
  const view = await fetchBindings({ ...BASE, fetchImpl: jsonResponse(200, VIEW) });

  assert.ok(!isBindingsFailure(view));
  assert.equal(view.workspaces[0].normalizedPath, "d:\\proj");
  assert.equal(view.workspaces[0].displayPath, "D:\\Proj\\");
});

test("an asset whose locator did not parse is reported, not dropped", async () => {
  // A binding into an unparseable locator is precisely the case worth showing,
  // so the optional decoded fields must not act as a filter.
  const view = await fetchBindings({
    ...BASE,
    fetchImpl: jsonResponse(200, {
      profiles: [
        { id: "p1", name: "P", isDefault: false, assets: [{ locator: "garbage", role: "card" }] },
      ],
      workspaces: [],
      openLibraries: [],
    }),
  });

  assert.ok(!isBindingsFailure(view));
  assert.equal(view.profiles[0].assets[0].locator, "garbage");
  assert.equal(view.profiles[0].assets[0].resourceType, undefined);
});

test("an empty view is a usable answer, not a failure", async () => {
  const view = await fetchBindings({
    ...BASE,
    fetchImpl: jsonResponse(200, { profiles: [], workspaces: [], openLibraries: [] }),
  });

  assert.ok(!isBindingsFailure(view), "nothing bound must not read as unreachable");
  assert.deepEqual(view.profiles, []);
});

test("a rejected key is unauthorized, distinct from unreachable", async () => {
  const result = await fetchBindings({ ...BASE, fetchImpl: jsonResponse(401, { error: "unauthorized" }) });

  assert.ok(isBindingsFailure(result));
  assert.equal(result.kind, "unauthorized");
});

test("a transport error is unavailable and never throws", async () => {
  const result = await fetchBindings({
    ...BASE,
    fetchImpl: async () => {
      throw new Error("ECONNREFUSED");
    },
  });

  assert.ok(isBindingsFailure(result));
  assert.equal(result.kind, "unavailable");
  assert.match(result.message, /ECONNREFUSED/);
});

test("a 200 that is not view-shaped is bad-response, not an empty view", async () => {
  // Returning {} here would render "nothing is bound" off an arbitrary object,
  // which is the worst outcome because it looks authoritative.
  const result = await fetchBindings({ ...BASE, fetchImpl: jsonResponse(200, { totally: "wrong" }) });

  assert.ok(isBindingsFailure(result));
  assert.equal(result.kind, "bad-response");
});

test("a malformed profile fails the whole read rather than being skipped", async () => {
  const result = await fetchBindings({
    ...BASE,
    fetchImpl: jsonResponse(200, {
      profiles: [{ id: "p1", name: "P" }], // missing isDefault and assets
      workspaces: [],
      openLibraries: [],
    }),
  });

  assert.ok(isBindingsFailure(result));
  assert.equal(result.kind, "bad-response");
});

test("a missing endpoint is reported without a request being made", async () => {
  let called = false;
  const result = await fetchBindings({
    baseUrl: "",
    apiKey: "",
    fetchImpl: async () => {
      called = true;
      return new Response("{}");
    },
  });

  assert.ok(isBindingsFailure(result));
  assert.equal(result.kind, "unavailable");
  assert.equal(called, false, "must not call out with no endpoint configured");
});

test("the request carries the version header and bearer key", async () => {
  let seenUrl = "";
  let seenHeaders = null;
  await fetchBindings({
    ...BASE,
    fetchImpl: async (url, init) => {
      seenUrl = url;
      seenHeaders = init.headers;
      return new Response(JSON.stringify({ profiles: [], workspaces: [], openLibraries: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });

  assert.equal(seenUrl, "http://127.0.0.1:44777/v1/bindings");
  assert.equal(seenHeaders["Authorization"], "Bearer sk-starry-test");
  assert.equal(seenHeaders["X-Starry-Api-Version"], "1");
});

test("an unexpected extra wire key cannot reach the caller", async () => {
  const view = await fetchBindings({
    ...BASE,
    fetchImpl: jsonResponse(200, {
      profiles: [
        {
          id: "p1",
          name: "P",
          isDefault: true,
          assets: [{ locator: "local#character/c", role: "card", injected: "surprise" }],
          secret: "leak",
        },
      ],
      workspaces: [],
      openLibraries: [],
    }),
  });

  assert.ok(!isBindingsFailure(view));
  assert.equal(view.profiles[0].secret, undefined);
  assert.equal(view.profiles[0].assets[0].injected, undefined);
});

// Regression: caught by a real cross-process run, not by a stub.
//
// The service reports open libraries by WIRE value, so an account library
// appears as `account#<hash>` -- never as bare `account`. Splitting a locator
// on its FIRST `#` therefore yields a library name that can never be in
// `openLibraries`, which reported every account-library asset as unavailable
// and would have told the user to open a library that was already open.
test("the library segment is taken from the right of the type separator", async () => {
  const { libraryOfLocator } = await import("../lib/dsh/index.js");

  assert.equal(libraryOfLocator("local#character/card-1"), "local");
  assert.equal(
    libraryOfLocator("account#abc123#worldbook/wb-1"),
    "account#abc123",
    "an account library keeps its hash: it is one wire value, not two",
  );
  assert.equal(libraryOfLocator("garbage"), null, "no type separator: unparseable");
  assert.equal(libraryOfLocator("nohash/card-1"), null, "no library separator: unparseable");
});

// --- ignored broken bindings (GET /v1/bindings extension) -----------------

const VIEW_WITH_IGNORED = {
  ...VIEW,
  ignoredBrokenBindings: {
    count: 2,
    entries: [
      {
        reason: "missing_profile",
        safeId: "a1b2c3d4e5f6",
        profileId: "p9",
        // These wire fields must NOT cross the boundary:
        path: "/home/user/secret/workspace",
        locator: "local#character/secret-card",
        apiKey: "sk-leak",
        content: "should-not-leak",
      },
      {
        reason: "library_unavailable",
        safeId: "001122334455",
        // profileId intentionally absent here
      },
    ],
  },
};

test("ignored broken bindings: count and entries survive the boundary", async () => {
  const view = await fetchBindings({ ...BASE, fetchImpl: jsonResponse(200, VIEW_WITH_IGNORED) });

  assert.ok(!isBindingsFailure(view));
  assert.ok(view.ignoredBrokenBindings !== undefined);
  assert.equal(view.ignoredBrokenBindings.count, 2);
  assert.equal(view.ignoredBrokenBindings.entries.length, 2);
  assert.equal(view.ignoredBrokenBindings.entries[0].reason, "missing_profile");
  assert.equal(view.ignoredBrokenBindings.entries[0].safeId, "a1b2c3d4e5f6");
  assert.equal(view.ignoredBrokenBindings.entries[0].profileId, "p9");
  assert.equal(view.ignoredBrokenBindings.entries[1].reason, "library_unavailable");
  assert.equal(view.ignoredBrokenBindings.entries[1].safeId, "001122334455");
  assert.equal(view.ignoredBrokenBindings.entries[1].profileId, undefined);
});

test("ignored broken bindings: path/locator/key/content never cross the boundary", async () => {
  const view = await fetchBindings({ ...BASE, fetchImpl: jsonResponse(200, VIEW_WITH_IGNORED) });

  assert.ok(!isBindingsFailure(view));
  const first = view.ignoredBrokenBindings.entries[0];
  // Only safe fields may exist; the dangerous ones must be gone.
  assert.deepEqual(Object.keys(first).sort(), ["profileId", "reason", "safeId"]);
  assert.equal(first.path, undefined);
  assert.equal(first.locator, undefined);
  assert.equal(first.apiKey, undefined);
  assert.equal(first.content, undefined);
});

test("ignored broken bindings: an unknown reason string is accepted (forward compat)", async () => {
  const view = await fetchBindings({
    ...BASE,
    fetchImpl: jsonResponse(200, {
      ...VIEW,
      ignoredBrokenBindings: {
        count: 1,
        entries: [{ reason: "some_future_reason_we_havent_seen", safeId: "ff00ff00ff00" }],
      },
    }),
  });

  assert.ok(!isBindingsFailure(view), "a reason the host has never heard of must not reject the view");
  assert.equal(view.ignoredBrokenBindings.count, 1);
  assert.equal(view.ignoredBrokenBindings.entries[0].reason, "some_future_reason_we_havent_seen");
});

test("ignored broken bindings: absent field on an older response is compatible", async () => {
  // The wire predates this field entirely; the view must still parse and the
  // optional field must read as undefined (not zero, not an empty array).
  const view = await fetchBindings({ ...BASE, fetchImpl: jsonResponse(200, VIEW) });

  assert.ok(!isBindingsFailure(view));
  assert.equal(view.ignoredBrokenBindings, undefined);
});

test("ignored broken bindings: a malformed group rejects the whole view", async () => {
  const bad = await fetchBindings({
    ...BASE,
    fetchImpl: jsonResponse(200, {
      ...VIEW,
      ignoredBrokenBindings: { count: 1, entries: "not-an-array" },
    }),
  });

  assert.ok(isBindingsFailure(bad));
  assert.equal(bad.kind, "bad-response");
});

test("ignored broken bindings: an entry missing safeId rejects the whole view", async () => {
  const bad = await fetchBindings({
    ...BASE,
    fetchImpl: jsonResponse(200, {
      ...VIEW,
      ignoredBrokenBindings: {
        count: 1,
        entries: [{ reason: "missing_profile" }],
      },
    }),
  });

  assert.ok(isBindingsFailure(bad));
  assert.equal(bad.kind, "bad-response");
});