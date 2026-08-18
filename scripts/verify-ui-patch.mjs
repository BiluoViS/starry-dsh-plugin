#!/usr/bin/env node
/**
 * Acceptance check for the workspace UI patch (the 绑定角色 session-menu entry).
 *
 * Why this exists: the patch is applied by an AI following README instructions,
 * and every way it can go wrong is INVISIBLE FROM THE TERMINAL — a missing click
 * handler, a callback that never reaches the root component, a dialog that opens
 * but does not persist. Those only show up in the browser, so "it said it was
 * done" is not evidence. This script is the evidence.
 *
 * Usage:
 *   node scripts/verify-ui-patch.mjs [--url http://127.0.0.1:3080] [--keep]
 *
 * Exit code 0 = every check passed. Non-zero = the patch is incomplete; the
 * failing check names which step to revisit.
 *
 * Requires a running `dsh web` and a Chrome/Chromium binary. puppeteer-core is
 * resolved from the ambient install (this package takes no dev dependency on
 * it); when it is unavailable the script says so and exits non-zero rather than
 * silently passing.
 */
import { existsSync } from "node:fs";

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = argv.indexOf(name);
  return i === -1 ? fallback : argv[i + 1];
};
const URL_BASE = flag("--url", "http://127.0.0.1:3080");
const KEEP = argv.includes("--keep");

/** Chrome locations to try, in order of likelihood on a dev machine. */
const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].filter((p) => typeof p === "string" && p.length > 0);

const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok, detail });
  const mark = ok ? "PASS" : "FAIL";
  console.log(`[${mark}] ${name}${detail !== undefined ? ` — ${detail}` : ""}`);
};

let puppeteer;
try {
  puppeteer = (await import("puppeteer-core")).default;
} catch {
  console.error("verify-ui-patch: puppeteer-core is not available.");
  console.error("Install it somewhere importable (e.g. `npm i -g puppeteer-core`)");
  console.error("or run this script from a directory where it resolves.");
  process.exit(2);
}

const executablePath = CHROME_CANDIDATES.find((p) => existsSync(p));
if (executablePath === undefined) {
  console.error("verify-ui-patch: no Chrome/Chromium found.");
  console.error(`Tried: ${CHROME_CANDIDATES.join(", ")}`);
  console.error("Set CHROME_PATH to your browser binary.");
  process.exit(2);
}

const browser = await puppeteer.launch({
  executablePath,
  headless: true,
  args: ["--no-sandbox"],
});
const page = await browser.newPage();
const consoleErrors = [];
page.on("pageerror", (e) => consoleErrors.push(String(e.message)));
page.on("console", (m) => {
  if (m.type() === "error") consoleErrors.push(m.text());
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The bind dialog, located by its title rather than a build-hashed class. */
const DIALOG = '[role="dialog"]';
const MENU_LABEL = "绑定角色";

/**
 * Open a session row's actions menu.
 *
 * The row class is a build-time hash (`YDXeBa_sessionRow` today), so rows are
 * matched by a class SUBSTRING and the trigger by its localized aria-label
 * (`会话“…”的操作` / `Session actions for …`) — both survive a rebuild that
 * reshuffles the hash prefix.
 */
async function openRowMenu(page) {
  return page.evaluate(() => {
    const row = document.querySelector('[class*="sessionRow"]');
    if (row === null) return { opened: false, reason: "no session row found" };
    const trigger = [...row.querySelectorAll("button")].find((b) => {
      const label = b.getAttribute("aria-label") ?? "";
      return /的操作|Session actions/.test(label);
    });
    if (trigger === undefined) {
      return { opened: false, reason: "row has no actions trigger" };
    }
    trigger.click();
    return { opened: true };
  });
}

/** Menu entry labels currently on screen. */
async function readMenuEntries(page) {
  return page.evaluate(() => {
    const items = [
      ...document.querySelectorAll('[role="menuitem"], [role="menu"] button, [class*="menuItem"]'),
    ];
    return items.map((e) => (e.textContent ?? "").trim()).filter((t) => t.length > 0);
  });
}

try {
  await page.goto(URL_BASE, { waitUntil: "networkidle2", timeout: 60000 });
  await sleep(4500);

  // The sidebar holds the session list; it may start collapsed.
  await page.evaluate(() => {
    document.querySelector('button[aria-label="打开侧边栏"]')?.click();
  });
  await sleep(1500);

  // A session is needed to right-click. Create one when the list is empty.
  const hadSession = await page.evaluate(
    () => document.querySelector('[class*="sessionRow"]') !== null,
  );
  if (!hadSession) {
    await page.evaluate(() => {
      document.querySelector('button[aria-label="新建会话"]')?.click();
    });
    await sleep(2500);
  }

  // ---- check 1: the menu entry exists, and sits after 重命名 -------------
  const menu = await openRowMenu(page);
  check("session actions menu opens", menu.opened === true, menu.reason);
  await sleep(1200);

  const entries = await readMenuEntries(page);

  const bindIndex = entries.findIndex((t) => t.includes("绑定角色"));
  const renameIndex = entries.findIndex((t) => t.includes("重命名"));
  check(
    "session menu contains 「绑定角色」",
    bindIndex !== -1,
    bindIndex === -1 ? `menu items seen: ${JSON.stringify(entries)}` : undefined,
  );
  check(
    "「绑定角色」sits after 「重命名」",
    bindIndex !== -1 && renameIndex !== -1 && bindIndex > renameIndex,
    `重命名@${renameIndex}, 绑定角色@${bindIndex}`,
  );

  // ---- check 2: clicking it opens the dialog ----------------------------
  if (bindIndex !== -1) {
    await page.evaluate((label) => {
      [...document.querySelectorAll('[role="menuitem"], [role="menu"] button, [class*="menuItem"]')]
        .find((e) => (e.textContent ?? "").includes(label))?.click();
    }, MENU_LABEL);
    await sleep(1500);
  }

  const dialog = await page.evaluate((sel) => {
    const d = document.querySelector(sel);
    if (d === null) return { open: false };
    const text = d.textContent ?? "";
    const inputs = d.querySelectorAll("input");
    const addBtn = [...d.querySelectorAll("button")].some((b) => /添加世界书/.test(b.textContent ?? ""));
    const confirmBtn = [...d.querySelectorAll("button")].some((b) => /^绑定$/.test((b.textContent ?? "").trim()));
    return {
      open: true,
      titled: text.includes("绑定角色"),
      inputCount: inputs.length,
      addBtn,
      confirmBtn,
    };
  }, DIALOG);

  check("clicking 「绑定角色」opens a dialog", dialog.open === true);
  check("dialog is titled 绑定角色", dialog.titled === true);
  check(
    "dialog has a card field plus at least one worldbook row",
    dialog.open === true && dialog.inputCount >= 2,
    `inputs: ${dialog.inputCount ?? 0}`,
  );
  check("dialog has an 添加世界书 button", dialog.addBtn === true);
  check("dialog has a 绑定 confirm button", dialog.confirmBtn === true);

  // ---- check 3: ＋ adds a row, ✕ removes one ----------------------------
  if (dialog.open === true) {
    const before = await page.evaluate((sel) => document.querySelectorAll(`${sel} input`).length, DIALOG);
    await page.evaluate((sel) => {
      [...document.querySelectorAll(`${sel} button`)]
        .find((b) => /添加世界书/.test(b.textContent ?? ""))?.click();
    }, DIALOG);
    await sleep(600);
    const afterAdd = await page.evaluate((sel) => document.querySelectorAll(`${sel} input`).length, DIALOG);
    check("＋ 添加世界书 adds a row", afterAdd === before + 1, `${before} → ${afterAdd}`);

    await page.evaluate((sel) => {
      const dels = [...document.querySelectorAll(`${sel} button`)]
        .filter((b) => /移除/.test(b.getAttribute("aria-label") ?? ""));
      dels[dels.length - 1]?.click();
    }, DIALOG);
    await sleep(600);
    const afterDel = await page.evaluate((sel) => document.querySelectorAll(`${sel} input`).length, DIALOG);
    check("✕ removes a row", afterDel === before, `${afterAdd} → ${afterDel}`);
  }

  // ---- check 4: the binding actually persists ---------------------------
  // This is the check that catches "the dialog looks right but is wired to
  // nothing": type a marker, confirm, reopen, and require the value back.
  const MARKER_CARD = `verify-card-${Date.now()}`;
  const MARKER_BOOK = `verify-wb-${Date.now()}`;
  let persisted = { card: null, book: null };

  if (dialog.open === true) {
    const inputs = await page.$$(`${DIALOG} input`);
    if (inputs.length >= 2) {
      // Settle first: the dialog autofocuses its first field, and a keystroke
      // racing that focus loses its leading character (observed: "verify-…"
      // arriving as "erify-…").
      await sleep(600);
      // Set the value through React's own descriptor and fire `input`, which is
      // what React listens for. Keyboard emulation proved unreliable here — the
      // autofocus race clipped the first character and select-all left residue
      // from a previous run — and this check exists to test the PATCH, not the
      // harness's ability to type.
      const typeExact = async (handle, text) => {
        await handle.evaluate((el, value) => {
          const desc = Object.getOwnPropertyDescriptor(
            window.HTMLInputElement.prototype,
            "value",
          );
          desc.set.call(el, "");
          el.dispatchEvent(new Event("input", { bubbles: true }));
          desc.set.call(el, value);
          el.dispatchEvent(new Event("input", { bubbles: true }));
        }, text);
        await sleep(200);
        return handle.evaluate((el) => el.value);
      };
      const cardTyped = await typeExact(inputs[0], MARKER_CARD);
      const bookTyped = await typeExact(inputs[1], MARKER_BOOK);
      check(
        "typing lands exactly (test harness sanity)",
        cardTyped === MARKER_CARD && bookTyped === MARKER_BOOK,
        `card="${cardTyped}", worldbook="${bookTyped}"`,
      );
      await sleep(400);
      await page.evaluate((sel) => {
        [...document.querySelectorAll(`${sel} button`)]
          .find((b) => /^绑定$/.test((b.textContent ?? "").trim()))?.click();
      }, DIALOG);
      await sleep(2500);

      const closed = await page.evaluate((sel) => document.querySelector(sel) === null, DIALOG);
      check("confirming closes the dialog", closed === true);

      // Reopen through the same path and read the values back.
      await openRowMenu(page);
      await sleep(1200);
      await page.evaluate((label) => {
        [...document.querySelectorAll('[role="menuitem"], [role="menu"] button, [class*="menuItem"]')]
          .find((e) => (e.textContent ?? "").includes(label))?.click();
      }, MENU_LABEL);
      await sleep(1500);
      persisted = await page.evaluate((sel) => {
        const ins = [...document.querySelectorAll(`${sel} input`)];
        return { card: ins[0]?.value ?? null, book: ins[1]?.value ?? null };
      }, DIALOG);
    }
  }

  check(
    "the binding survives closing and reopening the dialog",
    persisted.card === MARKER_CARD && persisted.book === MARKER_BOOK,
    `card=${persisted.card}, worldbook=${persisted.book}`,
  );

  // ---- check 5: no console errors ---------------------------------------
  // Filter noise unrelated to the patch (favicon, aborted fetches on reload).
  const relevant = consoleErrors.filter((e) => !/favicon|AbortError|net::ERR_ABORTED/i.test(e));
  check(
    "no console errors",
    relevant.length === 0,
    relevant.length > 0 ? relevant.slice(0, 3).join(" | ") : undefined,
  );
} catch (error) {
  check("script ran to completion", false, String(error && error.message));
} finally {
  if (!KEEP) await browser.close();
}

const failed = results.filter((r) => !r.ok);
console.log("");
console.log(`${results.length - failed.length}/${results.length} checks passed.`);
if (failed.length > 0) {
  console.log("");
  console.log("Incomplete. Revisit:");
  for (const f of failed) console.log(`  - ${f.name}`);
  process.exit(1);
}
console.log("The workspace UI patch is complete.");
