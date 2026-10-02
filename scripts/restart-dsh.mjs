#!/usr/bin/env node
/**
 * Delayed, self-detaching restart of a running `dsh` server — cross-platform.
 *
 * Replaces the previous bash-only helper, which could not run on Windows at
 * all and needed pgrep/ps/lsof/setsid. This implementation uses only the Node
 * standard library plus platform shells that already exist on every target:
 *
 *   - process enumeration: PowerShell `Get-CimInstance Win32_Process` on
 *     win32, `ps -eo pid=,args=` on POSIX;
 *   - killing: `taskkill /T [/F]` on win32, SIGTERM→SIGKILL on POSIX;
 *   - detachment: `spawn(..., { detached: true, stdio: "ignore" })` +
 *     `child.unref()`, which lands the worker in its own process group on
 *     POSIX and in a fresh console-free process on Windows.
 *
 * WHY THIS EXISTS (unchanged): a newly installed plugin does not take effect
 * in a running dsh, and the HMR watcher only stat-polls bundles already in the
 * boot graph. The agent running inside dsh cannot restart its own host; this
 * script breaks the cycle by detaching, sleeping, and only then cycling.
 *
 * USAGE
 *   node scripts/restart-dsh.mjs [--delay <s>] [--mode <m>] [--dry-run] [--status] [-h|--help]
 *
 * EXIT CODES
 *   0  worker scheduled (or dry-run/status completed)
 *   1  bad usage
 *   2  no running dsh found to restart
 */
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const isWin = process.platform === "win32";
const SCRIPT = fileURLToPath(import.meta.url);
const LOG_FILE = join(tmpdir(), "dsh-restart.log");
const SERVER_MODES = new Set(["web", "tui", "serve", "desktop"]);

function usage() {
  return `restart-dsh.mjs — delayed, detached restart of a running dsh server

  --delay <seconds>   wait this long before restarting (default 5, min 1)
  --mode <mode>       dsh mode to restart, e.g. web (default: autodetected)
  --status            report what would be restarted, then exit
  --dry-run           schedule nothing; print the plan and exit
  -h, --help          this message

The restart happens in a detached background worker, so the caller — including
an agent session hosted by the very dsh being restarted — can exit safely.`;
}

function parseArgs(argv) {
  let delay = 5;
  let mode = "";
  let dryRun = false;
  let status = false;
  let worker = false;
  let workerPid = 0;
  let workerDsh = "";
  let workerCwd = "";
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--delay") {
      delay = Number(argv[++i]);
    } else if (a === "--mode") {
      mode = argv[++i] ?? "";
    } else if (a === "--dry-run") {
      dryRun = true;
    } else if (a === "--status") {
      status = true;
    } else if (a === "--__worker") {
      worker = true;
    } else if (a === "--pid") {
      workerPid = Number(argv[++i]);
    } else if (a === "--dsh") {
      workerDsh = argv[++i] ?? "";
    } else if (a === "--cwd") {
      workerCwd = argv[++i] ?? "";
    } else if (a === "-h" || a === "--help") {
      console.log(usage());
      process.exit(0);
    } else {
      console.error(`restart-dsh: unknown option '${a}'`);
      console.error(usage());
      process.exit(1);
    }
  }
  if (!Number.isInteger(delay) || delay < 1) {
    console.error("restart-dsh: --delay must be a whole number of seconds >= 1");
    process.exit(1);
  }
  return { delay, mode, dryRun, status, worker, workerPid, workerDsh, workerCwd };
}

/**
 * Enumerate running processes as `[{ pid, command }]`.
 *
 * Windows uses PowerShell+CIM because `wmic` is deprecated; POSIX uses `ps`.
 * Both shells are already present on the targets — no new dependency.
 */
function listProcesses() {
  if (isWin) {
    const ps = spawnSync(
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Get-CimInstance Win32_Process | "
          + "Where-Object { $_.CommandLine -and $_.CommandLine -match 'dsh' } | "
          + "Select-Object ProcessId, CommandLine | ConvertTo-Json -Compress",
      ],
      { encoding: "utf8" },
    );
    if (ps.status !== 0) return [];
    const out = ps.stdout.trim();
    if (!out) return [];
    try {
      const parsed = JSON.parse(out);
      const arr = Array.isArray(parsed) ? parsed : [parsed];
      return arr
        .filter((r) => r && r.ProcessId !== undefined)
        .map((r) => ({ pid: Number(r.ProcessId), command: String(r.CommandLine ?? "") }));
    } catch {
      return [];
    }
  }
  const ps = spawnSync("ps", ["-eo", "pid=,args="], { encoding: "utf8" });
  if (ps.status !== 0) return [];
  return ps.stdout
    .split("\n")
    .map((line) => {
      const m = line.match(/^\s*(\d+)\s+(.*)$/);
      if (!m) return null;
      return { pid: Number(m[1]), command: m[2] ?? "" };
    })
    .filter(Boolean);
}

/**
 * Find the long-running dsh server: command line looks like `<bin>/dsh <mode>`.
 *
 * Excludes this script, editors holding its filename, one-shot `dsh plugin …`
 * subcommands, and the current process. Returns the first match for `wantMode`
 * (or any server mode when `wantMode` is blank).
 */
function findServer(wantMode) {
  const selfPid = process.pid;
  for (const { pid, command } of listProcesses()) {
    if (pid === selfPid) continue;
    if (/restart-dsh/.test(command)) continue;
    // Match a `dsh` binary token followed immediately by a mode token.
    const m = command.match(/(?:^|[\\/]\s?)dsh(?:\.(?:cmd|exe|ps1|bat))?\s+([a-z][a-z-]*)/);
    if (!m) continue;
    const mode = m[1];
    if (!SERVER_MODES.has(mode)) continue; // one-shot subcommand, not a server
    if (wantMode && mode !== wantMode) continue;
    return { pid, mode, command };
  }
  return null;
}

/** Locate the dsh executable on PATH. */
function findDshBin() {
  if (isWin) {
    const where = spawnSync("where", ["dsh"], { encoding: "utf8" });
    if (where.status === 0 && where.stdout) {
      // Prefer .cmd / .exe if several are listed.
      const lines = where.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      const pick = lines.find((l) => /\.(cmd|exe)$/i.test(l)) ?? lines[0];
      if (pick) return pick;
    }
    return "";
  }
  const which = spawnSync("sh", ["-c", "command -v dsh"], { encoding: "utf8" });
  if (which.status === 0 && which.stdout.trim()) return which.stdout.trim();
  return "";
}

function logToFile(line) {
  const stamp = new Date().toISOString().slice(11, 19);
  try {
    appendFileSync(LOG_FILE, `${stamp} ${line}\n`, "utf8");
  } catch {
    /* log is diagnostic only */
  }
}

/**
 * Worker body: wait, terminate the old server, then spawn the new one.
 * Runs inside a detached child; the parent has already exited.
 */
function runWorker({ delay, workerPid, workerDsh, workerCwd }) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  void (async () => {
    logToFile(`restart scheduled: pid ${workerPid} (${workerDsh}), delay ${delay}s`);
    await sleep(delay * 1000);

    // Graceful first.
    const alive = () => {
      try {
        process.kill(workerPid, 0);
        return true;
      } catch {
        return false;
      }
    };
    if (alive()) {
      logToFile(`sending terminate to ${workerPid}`);
      if (isWin) {
        spawnSync("taskkill", ["/PID", String(workerPid), "/T"]);
      } else {
        try {
          process.kill(workerPid, "SIGTERM");
        } catch { /* already gone */ }
      }
    } else {
      logToFile(`pid ${workerPid} already gone`);
    }

    for (let i = 0; i < 20 && alive(); i += 1) await sleep(500);
    if (alive()) {
      logToFile("still alive, force killing");
      if (isWin) {
        spawnSync("taskkill", ["/PID", String(workerPid), "/T", "/F"]);
      } else {
        try {
          process.kill(workerPid, "SIGKILL");
        } catch { /* already gone */ }
      }
      await sleep(1000);
    }

    await sleep(1000); // let the listener release
    const cwd = workerCwd && existsSync(workerCwd) ? workerCwd : process.cwd();
    logToFile(`starting: ${workerDsh} (cwd: ${cwd})`);

    const child = spawn(workerDsh, [workerModeHint(workerDsh)], {
      cwd,
      detached: true,
      stdio: "ignore",
      shell: isWin, // resolve .cmd/.bat shims on Windows
    });
    child.unref();

    // Confirm it came back.
    for (let i = 0; i < 40; i += 1) {
      await sleep(500);
      if (findServer("")) {
        logToFile("dsh is back up");
        return;
      }
    }
    logToFile("WARNING: dsh did not come back within 20s — start it manually");
    process.exit(1);
  })();
}

function workerModeHint(bin) {
  // The worker received only the binary; the mode was matched in the parent.
  // On restart we relaunch in the same mode, which we re-derive cheaply here
  // from the environment the parent passed through process.env if present.
  return process.env.STARRY_DSH_RESTART_MODE || "web";
}

// ------------------------------------------------------------------ main ---
const args = parseArgs(process.argv.slice(2));

if (args.worker) {
  runWorker(args);
} else {
  const server = findServer(args.mode);
  if (server === null) {
    console.error(`restart-dsh: no running dsh${args.mode ? ` (${args.mode})` : ""} server found.`);
    console.error("restart-dsh: nothing to restart — start one with `dsh <mode>`.");
    process.exit(2);
  }
  const dshBin = findDshBin();
  if (!dshBin) {
    console.error("restart-dsh: `dsh` is not on PATH; cannot restart it.");
    process.exit(2);
  }

  if (args.status) {
    console.log(`dsh server   : pid ${server.pid} (mode: ${server.mode})`);
    console.log(`dsh binary   : ${dshBin}`);
    console.log(`restart log  : ${LOG_FILE}`);
    process.exit(0);
  }
  if (args.dryRun) {
    console.log(`restart-dsh: would restart pid ${server.pid} (dsh ${server.mode}) in ${args.delay}s`);
    console.log(`restart-dsh: log ${LOG_FILE}`);
    process.exit(0);
  }

  // Detach: spawn ourselves as the worker, fully detached, and exit.
  const worker = spawn(
    process.execPath,
    [
      SCRIPT,
      "--__worker",
      "--delay", String(args.delay),
      "--pid", String(server.pid),
      "--dsh", dshBin,
      "--cwd", process.cwd(),
    ],
    {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, STARRY_DSH_RESTART_MODE: server.mode },
    },
  );
  worker.unref();

  console.log("restart-dsh: scheduled.");
  console.log(`  server   : pid ${server.pid} (dsh ${server.mode})`);
  console.log(`  restart  : in ${args.delay}s`);
  console.log(`  log      : ${LOG_FILE}`);
  console.log("");
  console.log("The worker runs detached, so this shell — and the dsh session hosting it —");
  console.log("can exit now. Reload the browser once dsh is back up.");
}
