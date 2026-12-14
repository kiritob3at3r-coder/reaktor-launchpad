#!/usr/bin/env bash
#
# THE SWEEP BOT, as a process. (CO8 §5.1/§5.8 and §7.2/§7.4)
#
#   ops/sweep-bot.sh start     start the loop if it is not running
#   ops/sweep-bot.sh stop      stop it
#   ops/sweep-bot.sh status    running / stopped, plus the last pass verdict
#   ops/sweep-bot.sh once      one pass in the foreground
#   ops/sweep-bot.sh state     print the last SWEEP_RESULT line and nothing else
#
# WHY THIS EXISTS
# ---------------
# `scripts/04-sweep.ts` is a ONE-SHOT. `SWEEP_INTERVAL_SECONDS` has been in
# `.env` since the first build but nothing ever read it, so "the sweep bot" was
# a one-shot script and a crontab entry that CO7 §1 removed — which means the
# order's "stop the sweep bot first" (§5 Token B step 1), "start the sweep bot,
# confirm it heals the deferral" (§5 Token B step 8) and "the sweep bot reports
# idle" (§7.4) had nothing to act on. This is the missing process, and nothing
# more than that: a loop around the existing pass.
#
# THE BOT-RISK RULE STILL HOLDS IN FULL (spec §10). `migrate()` and both sweeps
# are permissionless; this holds no privilege the chain recognises and is only
# ever the first caller. If it is dead, fees accrue safely in each vault and a
# deferral waits instead of healing. Nothing is lost either way.
#
# STAGE-AWARE AND REFUSES TO GUESS. `DEPLOY_ENV` has no default anywhere in this
# repo for the reason given in lib/deployments.ts: both stages report chain id
# 4663, so a forgotten env var would otherwise sweep the wrong world while
# reporting the other.
set -uo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
LOG_DIR="${REAKTOR_LOG_DIR:-$HOME/.reaktor-logs}"
LOG="$LOG_DIR/sweep-bot.log"
STATE="$LOG_DIR/sweep-bot.state"

export PATH="${HOME}/.local/opt/node/bin:${PATH}"

# The argv token the loop runs under.
MARKER="__sweep_bot_loop"
PIDFILE="$LOG_DIR/sweep-bot.pid"

mkdir -p "$LOG_DIR"

interval() {
  local v
  v="$(grep -oP '(?<=^SWEEP_INTERVAL_SECONDS=)[0-9]+' "$REPO/.env" 2>/dev/null | head -1)"
  echo "${v:-3600}"
}

stage() {
  # Prefer the environment; fall back to .env. Never default.
  local v="${DEPLOY_ENV:-}"
  [ -n "$v" ] || v="$(grep -oP '(?<=^DEPLOY_ENV=).*' "$REPO/.env" 2>/dev/null | head -1)"
  echo "${v:-}"
}

# A PID FILE *VALIDATED AGAINST /proc*, not a pattern search.
#
# `pgrep -f __sweep_bot_loop` was the first version and it reported "running"
# the first time it was ever called — because the marker was sitting in the
# calling shell's own `-c` argument, and `pgrep -f` matches whole command lines
# including ones that merely mention the string. A supervisor that can be
# fooled into "already running" by the word appearing anywhere is a supervisor
# that silently never starts.
#
# A bare PID file has the opposite failure: it survives a `kill -9` and then
# lies about a PID that may since have been reused. So: the PID file says WHICH
# process, and /proc says whether that PID is still THIS process.
loop_pid() {
  [ -f "$PIDFILE" ] || return 1
  local pid; pid="$(cat "$PIDFILE" 2>/dev/null)"
  case "$pid" in ''|*[!0-9]*) return 1 ;; esac
  [ -r "/proc/$pid/cmdline" ] || return 1
  tr '\0' ' ' < "/proc/$pid/cmdline" | grep -q -- "$MARKER" || return 1
  printf '%s\n' "$pid"
}

running() { loop_pid >/dev/null; }

one_pass() {
  local env="$1"
  cd "$REPO" || return 1
  # The pass prints a SWEEP_RESULT line; keep the last one as the state.
  local out rc
  out="$(DEPLOY_ENV="$env" npx hardhat run scripts/04-sweep.ts --network robinhood 2>&1)"
  rc=$?
  printf '%s\n' "$out"
  local line
  line="$(printf '%s\n' "$out" | grep -o 'SWEEP_RESULT .*' | tail -1)"
  if [ -n "$line" ]; then
    printf '%s\n' "${line#SWEEP_RESULT }" > "$STATE"
  else
    printf '{"idle":false,"error":"the pass produced no SWEEP_RESULT line","exit":%d,"at":"%s"}\n' \
      "$rc" "$(date -Is)" > "$STATE"
  fi
  return $rc
}

case "${1:-status}" in
  start)
    env="$(stage)"
    if [ -z "$env" ]; then
      echo "  sweep-bot  DEPLOY_ENV is unset — refusing to start (dryrun or mainnet)"; exit 1
    fi
    if running; then echo "  sweep-bot  already running ($env)"; exit 0; fi
    int="$(interval)"
    echo "  sweep-bot  starting — $env, every ${int}s, log $LOG"
    rm -f "$PIDFILE"
    # setsid detaches fully, so the loop outlives the shell that started it —
    # including an SSH session or an agent run ending.
    ( setsid "$0" "$MARKER" "$env" "$int" >>"$LOG" 2>&1 & )
    for _ in $(seq 1 30); do running && break; sleep 0.5; done
    running && echo "  sweep-bot  started (pid $(loop_pid))" \
            || { echo "  sweep-bot  FAILED to start (see $LOG)"; exit 1; }
    ;;

  "$MARKER")
    # The loop body. Never invoked by hand.
    env="${2:?}"; int="${3:-3600}"
    echo "$$" > "$PIDFILE"
    trap 'rm -f "$PIDFILE"' EXIT
    echo "=== sweep bot up $(date -Is) — pid $$, $env, interval ${int}s ==="
    while true; do
      echo "--- pass $(date -Is)"
      one_pass "$env" || echo "    pass exited non-zero — see above; continuing"
      sleep "$int"
    done
    ;;

  stop)
    pid="$(loop_pid)" || { echo "  sweep-bot  already stopped"; rm -f "$PIDFILE"; exit 0; }
    # The loop is a session leader (setsid) and spawns `npx` children, so kill
    # the PROCESS GROUP: killing the loop alone leaves a sweep pass mid-flight.
    kill -TERM "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null
    for _ in $(seq 1 30); do running || break; sleep 0.5; done
    if running; then
      kill -KILL "-$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null
      sleep 1
    fi
    if running; then echo "  sweep-bot  FAILED to stop (pid $pid)"; exit 1; fi
    rm -f "$PIDFILE"
    echo "  sweep-bot  stopped"
    ;;

  once)
    env="$(stage)"
    [ -n "$env" ] || { echo "  sweep-bot  DEPLOY_ENV is unset"; exit 1; }
    one_pass "$env"
    ;;

  state)
    [ -f "$STATE" ] && cat "$STATE" || { echo '{"idle":false,"error":"no pass has run yet"}'; exit 1; }
    ;;

  status)
    running && echo "  sweep-bot  running (pid $(loop_pid))" || echo "  sweep-bot  DOWN"
    if [ -f "$STATE" ]; then echo "  last pass  $(cat "$STATE")"; else echo "  last pass  (none)"; fi
    ;;

  logs) tail -n 60 -F "$LOG" ;;

  *) echo "usage: $0 {start|stop|status|once|state|logs}"; exit 1 ;;
esac
