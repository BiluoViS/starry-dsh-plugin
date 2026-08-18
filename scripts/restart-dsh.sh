#!/usr/bin/env bash
# Delayed, self-detaching restart of a running `dsh` server.
#
# WHY THIS EXISTS
# ---------------
# A newly installed plugin does not take effect in a running dsh: the host half
# is never applied and the browser never receives it in its boot graph (verified
# empirically — `dsh plugin add` updates the resolved config tree, but the live
# process does not re-read it). The bundled HMR watcher does not help: it
# stat-polls the bundles of rows ALREADY in the graph, so a package that was not
# in the graph at boot is outside what it watches.
#
# That leaves a restart. But an agent installing the plugin cannot restart dsh
# itself: dsh is the very process hosting the agent session, so killing it also
# kills whoever would bring it back. This script breaks that circular dependency
# by fully detaching from the caller, sleeping, and only then cycling the server.
#
# HOW THE DETACH WORKS
# --------------------
# The script re-executes itself through `setsid` (or a double fork on systems
# without it) so the worker lands in a new session with no controlling terminal.
# When the agent's shell — and dsh with it — goes away, the worker survives
# because it is no longer in that process group and never receives its SIGHUP.
#
# TARGETING
# ---------
# The server is identified by its COMMAND LINE (`dsh <mode>`), not by whoever
# holds the port. A browser tab connected to 127.0.0.1:3080 also shows up in
# `lsof -ti:3080`, so killing port holders would kill Chrome helpers instead of
# the server. Restart also reuses the server's own working directory, since dsh
# resolves the workspace relative to where it was started.
#
# USAGE
#   ./scripts/restart-dsh.sh [--delay 5] [--mode web] [--dry-run] [--status]
#
# EXIT CODES
#   0  worker scheduled (or dry-run/status completed)
#   1  bad usage
#   2  no running dsh found to restart
set -euo pipefail

DELAY=5
MODE=""
DRY_RUN=0
STATUS=0
LOG_FILE="${TMPDIR:-/tmp}/dsh-restart.log"

usage() {
  cat <<'USAGE'
restart-dsh.sh — delayed, detached restart of a running dsh server

  --delay <seconds>   wait this long before restarting (default 5, min 1)
  --mode <mode>       dsh mode to restart, e.g. web (default: autodetected)
  --status            report what would be restarted, then exit
  --dry-run           schedule nothing; print the plan and exit
  -h, --help          this message

The restart happens in a detached background worker, so the caller — including
an agent session hosted by the very dsh being restarted — can exit safely.
USAGE
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --delay)   DELAY="${2:-}"; shift 2 ;;
    --mode)    MODE="${2:-}"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    --status)  STATUS=1; shift ;;
    -h|--help) usage; exit 0 ;;
    # Internal: the re-executed, already-detached worker.
    --__worker) shift; WORKER=1; break ;;
    *) echo "restart-dsh: unknown option '$1'" >&2; usage >&2; exit 1 ;;
  esac
done

if ! [[ "$DELAY" =~ ^[0-9]+$ ]] || [[ "$DELAY" -lt 1 ]]; then
  echo "restart-dsh: --delay must be a whole number of seconds >= 1" >&2
  exit 1
fi

# ---------------------------------------------------------------- discovery ---

# Print "pid<TAB>mode<TAB>cwd" for the running dsh server, or nothing.
#
# `pgrep -f dsh` is deliberately broad — macOS's pgrep mangles bracket
# expressions, so the precise shape is enforced here instead, by requiring the
# command line to look like `<something>/dsh <mode>`. That also rejects this
# script, editors holding the filename, and unrelated processes whose arguments
# merely contain "dsh".
find_server() {
  local want="$1" pid cmd mode cwd
  while read -r pid; do
    [[ -z "$pid" ]] && continue
    [[ "$pid" == "$$" ]] && continue
    cmd="$(ps -o command= -p "$pid" 2>/dev/null || true)"
    [[ -z "$cmd" ]] && continue
    case "$cmd" in
      *restart-dsh*) continue ;;
    esac
    # The mode is the token right after the dsh binary path; no match means this
    # is not a dsh server invocation (e.g. `dsh plugin ...` is, but a bare editor
    # buffer is not).
    mode="$(printf '%s\n' "$cmd" | sed -n 's|.*/dsh[[:space:]]\{1,\}\([a-z][a-z-]*\).*|\1|p')"
    [[ -z "$mode" ]] && continue
    # Only long-running server modes are restartable; `dsh plugin add` and other
    # one-shot subcommands must never be treated as the server.
    case "$mode" in
      web|tui|serve|desktop) ;;
      *) continue ;;
    esac
    if [[ -n "$want" && "$mode" != "$want" ]]; then continue; fi
    # Working directory matters: dsh resolves its workspace from it.
    if command -v lsof >/dev/null 2>&1; then
      cwd="$(lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -1)"
    else
      cwd=""
    fi
    [[ -z "$cwd" ]] && cwd="$HOME"
    printf '%s\t%s\t%s\n' "$pid" "$mode" "$cwd"
    return 0
  done < <(pgrep -f "dsh" 2>/dev/null || true)
  return 0
}

SERVER="$(find_server "$MODE")"

if [[ -z "$SERVER" ]]; then
  echo "restart-dsh: no running dsh${MODE:+ ($MODE)} server found." >&2
  echo "restart-dsh: nothing to restart — start one with \`dsh ${MODE:-web}\`." >&2
  exit 2
fi

SERVER_PID="$(printf '%s' "$SERVER" | cut -f1)"
SERVER_MODE="$(printf '%s' "$SERVER" | cut -f2)"
SERVER_CWD="$(printf '%s' "$SERVER" | cut -f3)"
DSH_BIN="$(command -v dsh || true)"

if [[ -z "$DSH_BIN" ]]; then
  echo "restart-dsh: \`dsh\` is not on PATH; cannot restart it." >&2
  echo "restart-dsh: add its bin directory to PATH and retry." >&2
  exit 2
fi

if [[ "$STATUS" -eq 1 ]]; then
  echo "dsh server   : pid $SERVER_PID (mode: $SERVER_MODE)"
  echo "working dir  : $SERVER_CWD"
  echo "dsh binary   : $DSH_BIN"
  echo "restart log  : $LOG_FILE"
  exit 0
fi

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "restart-dsh: would restart pid $SERVER_PID (dsh $SERVER_MODE) in ${DELAY}s"
  echo "restart-dsh: cwd $SERVER_CWD, log $LOG_FILE"
  exit 0
fi

# ------------------------------------------------------------------- worker ---

if [[ "${WORKER:-0}" -eq 1 ]]; then
  # Detached: no controlling terminal, own session. Safe to outlive the caller.
  exec >>"$LOG_FILE" 2>&1
  echo "--- $(date '+%Y-%m-%d %H:%M:%S') restart scheduled: pid $SERVER_PID (dsh $SERVER_MODE), delay ${DELAY}s"
  sleep "$DELAY"

  # Graceful first: let dsh flush sessions and close its listener.
  if kill -0 "$SERVER_PID" 2>/dev/null; then
    echo "$(date '+%H:%M:%S') sending SIGTERM to $SERVER_PID"
    kill -TERM "$SERVER_PID" 2>/dev/null || true
  else
    echo "$(date '+%H:%M:%S') pid $SERVER_PID already gone"
  fi

  # Wait out a clean shutdown before escalating; 10s is well past dsh's own
  # teardown, and escalating too early risks a half-written session log.
  for _ in $(seq 1 20); do
    kill -0 "$SERVER_PID" 2>/dev/null || break
    sleep 0.5
  done
  if kill -0 "$SERVER_PID" 2>/dev/null; then
    echo "$(date '+%H:%M:%S') still alive, sending SIGKILL"
    kill -KILL "$SERVER_PID" 2>/dev/null || true
    sleep 1
  fi

  # The listener may linger a moment after the process dies.
  sleep 1
  cd "$SERVER_CWD" || cd "$HOME"
  echo "$(date '+%H:%M:%S') starting: $DSH_BIN $SERVER_MODE (cwd: $PWD)"
  # The new server gets its own session too. The worker exits moments later, and
  # a plain background child would be left in the worker's (dying) process group
  # — the same trap the dispatch path avoids.
  if command -v setsid >/dev/null 2>&1; then
    setsid "$DSH_BIN" "$SERVER_MODE" >>"$LOG_FILE" 2>&1 &
  elif command -v python3 >/dev/null 2>&1; then
    python3 - "$DSH_BIN" "$SERVER_MODE" "$LOG_FILE" <<'PY'
import os, sys
dsh, mode, log = sys.argv[1], sys.argv[2], sys.argv[3]
if os.fork() != 0:
    os._exit(0)
os.setsid()
if os.fork() != 0:
    os._exit(0)
fd = os.open(log, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o644)
devnull = os.open(os.devnull, os.O_RDONLY)
os.dup2(devnull, 0); os.dup2(fd, 1); os.dup2(fd, 2)
os.execv(dsh, [dsh, mode])
PY
  else
    nohup "$DSH_BIN" "$SERVER_MODE" >>"$LOG_FILE" 2>&1 &
  fi
  disown 2>/dev/null || true

  # Confirm it came back, so the log is conclusive rather than "we tried".
  # Plain-substring match on purpose: macOS `pgrep -f` uses ERE and mangles
  # bracket expressions like `[[:space:]]\{1,\}` (they silently match nothing),
  # which previously produced a false "did not come back" warning for a restart
  # that had actually succeeded.
  for _ in $(seq 1 40); do
    sleep 0.5
    if pgrep -f "dsh $SERVER_MODE" >/dev/null 2>&1; then
      echo "$(date '+%H:%M:%S') dsh $SERVER_MODE is back up"
      exit 0
    fi
  done
  echo "$(date '+%H:%M:%S') WARNING: dsh did not come back within 20s — start it manually"
  exit 1
fi

# ------------------------------------------------------------------ dispatch ---

SELF="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"

# Re-exec the worker in its OWN SESSION.
#
# This is the crux of the script, and the naive forms do not work: a plain
# `cmd &` + `disown`, or even a nested `( cmd & ) &`, only breaks the parent
# link (PPID becomes 1) while leaving the child in the CALLER'S PROCESS GROUP.
# Verified empirically: such a "detached" worker still died to
# `kill -TERM -<caller_pgid>`, which is exactly the teardown an exiting agent
# session performs. Escaping requires setsid(2).
#
# macOS ships no setsid(1), so the mechanisms are tried in order of fidelity:
#   1. setsid(1)              — Linux and BSDs that have it
#   2. python3 double-fork    — setsid(2) via os.setsid; verified on this macOS
#   3. perl double-fork       — same, for boxes without python3
#   4. nohup                  — last resort: survives SIGHUP but NOT a group
#                               kill, so it is strictly weaker and says so
detach_worker() {
  if command -v setsid >/dev/null 2>&1; then
    setsid "$SELF" --delay "$DELAY" --mode "$SERVER_MODE" --__worker \
      </dev/null >/dev/null 2>&1 &
    return 0
  fi

  if command -v python3 >/dev/null 2>&1; then
    python3 - "$SELF" "$DELAY" "$SERVER_MODE" <<'PY' && return 0
import os, sys
self_path, delay, mode = sys.argv[1], sys.argv[2], sys.argv[3]
# Fork, setsid, fork again: the grandchild leads no process group and can never
# reacquire a controlling terminal, so no group-directed signal reaches it.
if os.fork() != 0:
    os._exit(0)
os.setsid()
if os.fork() != 0:
    os._exit(0)
devnull = os.open(os.devnull, os.O_RDWR)
os.dup2(devnull, 0); os.dup2(devnull, 1); os.dup2(devnull, 2)
os.execv("/bin/bash", ["bash", self_path, "--delay", delay,
                       "--mode", mode, "--__worker"])
PY
  fi

  if command -v perl >/dev/null 2>&1; then
    perl -e '
      use POSIX qw(setsid);
      my ($self, $delay, $mode) = @ARGV;
      exit 0 if fork();
      setsid();
      exit 0 if fork();
      open(STDIN,  "<", "/dev/null");
      open(STDOUT, ">", "/dev/null");
      open(STDERR, ">", "/dev/null");
      exec("/bin/bash", $self, "--delay", $delay, "--mode", $mode, "--__worker");
    ' "$SELF" "$DELAY" "$SERVER_MODE" && return 0
  fi

  # Weakest fallback: immune to SIGHUP, but a process-group kill still reaches
  # it. Reported honestly so the caller knows the guarantee is reduced.
  nohup "$SELF" --delay "$DELAY" --mode "$SERVER_MODE" --__worker \
    </dev/null >/dev/null 2>&1 &
  disown 2>/dev/null || true
  DETACH_WEAK=1
  return 0
}

DETACH_WEAK=0
detach_worker

cat <<EOF
restart-dsh: scheduled.

  server   : pid $SERVER_PID (dsh $SERVER_MODE)
  restart  : in ${DELAY}s
  log      : $LOG_FILE

The worker runs in its own session, so this shell — and the dsh session running
it — can exit now. Reload the browser once dsh is back up.
EOF

if [[ "$DETACH_WEAK" -eq 1 ]]; then
  cat >&2 <<'EOF'

restart-dsh: WARNING — no setsid/python3/perl found, fell back to nohup.
The worker survives a hangup but not a process-group kill, so a hard teardown
of this shell may cancel the restart. If dsh does not come back, restart it
manually.
EOF
fi

