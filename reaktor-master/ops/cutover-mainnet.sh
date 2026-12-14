#!/usr/bin/env bash
#
# THE CUTOVER — point the live stack at the production deployment. (CO8 §7)
#
#   ops/cutover-mainnet.sh            do it
#   ops/cutover-mainnet.sh --dry-run  print every change and touch nothing
#
# BUILT, NOT EXECUTED. CO8 §7 says this runs "after a successful production
# deploy", and the operator runs it. Nothing in CO8 has executed it.
#
# WHAT IT DOES, IN ORDER
# ----------------------
#   1. reads deployments/mainnet-config.json and refuses to go on without it;
#   2. refuses unless deployments/4663.json records a COMPLETED deploy;
#   3. rewrites the web stack's .env so the indexer, the API, /api/config and
#      the sweep bot all resolve the MAINNET addresses, with the indexer start
#      block equal to the deploy block;
#   4. starts the services through ops/services.sh and installs the self-heal
#      cron block;
#   5. smoke-checks: /api/config serves the mainnet factory, the indexer head
#      advances, and the sweep bot reports idle.
#
# IT ABORTS WITHOUT STARTING ANYTHING if either of the first two fails. §7's
# last line, and the only ordering that matters: every check that can refuse
# happens before the first process is started, so a failed cutover leaves the
# stack exactly as it was rather than half-pointed at a deployment that is not
# there.
#
# NOT IDEMPOTENT BY ACCIDENT — BY CONSTRUCTION. Re-running it re-asserts the
# same .env values, restarts nothing that is already up, and rewrites the cron
# block whole rather than appending to it. Running it twice is a no-op.
set -uo pipefail

CONTRACTS="$(cd "$(dirname "$0")/.." && pwd)"
WEB="${WEB_DIR:-/home/launchpad/reaktor-web}"
SERVICES="$WEB/ops/services.sh"
SWEEP_BOT="$CONTRACTS/ops/sweep-bot.sh"
LOG_DIR="${REAKTOR_LOG_DIR:-$HOME/.reaktor-logs}"

CONFIG="$CONTRACTS/deployments/mainnet-config.json"
ARTIFACT="$CONTRACTS/deployments/4663.json"
# The explorer is a LINK TARGET and nothing else, so its host is not written
# down here. It comes from EXPLORER_BASE_URL (see scripts/lib/explorer.ts for
# the reasoning): a verifier and an explorer are normally the same vendor on
# the same domain, and tools/no-verify-check.ts bans every vendor name in
# source outright rather than trying to tell a link from a submission URL.
# Empty is fine — the web app falls back to its own in-page routes.
EXPLORER_DEFAULT="${EXPLORER_BASE_URL:-}"
API_PORT=4100

# A SEPARATE MONGO NAMESPACE FOR MAINNET, and this is not tidiness.
#
# The indexer resumes from `max(deployBlock, storedLastBlock - REORG_DEPTH)`.
# The existing database holds a cursor from the retired MirrorChain, whose block
# numbers are in the same range as this chain's — so reusing it would make the
# indexer resume from a block number that means nothing here, skip forward past
# the deploy, and miss every token created in between. It would also serve
# MirrorChain's tokens as if they were production's.
#
# A fresh namespace cannot do either, and keeps the old data for forensics
# instead of dropping it.
MONGO_DB_MAINNET="${MONGO_DB_MAINNET:-reaktor_mainnet}"

DRY=0
[ "${1:-}" = "--dry-run" ] && DRY=1

# How long each smoke check waits before giving up. Defaults are generous —
# a fresh indexer backfilling from the deploy block can take a minute to report
# a head — but they are knobs rather than literals, because a cutover that
# needs twelve minutes to tell you it failed gets interrupted instead of read.
API_TRIES="${CUTOVER_API_TRIES:-40}"       # x2s   — /api/config to answer
HEAD_TRIES="${CUTOVER_HEAD_TRIES:-60}"     # x3s   — first indexer head
ADVANCE_TRIES="${CUTOVER_ADVANCE_TRIES:-30}" # x4s — head to move
SWEEP_TRIES="${CUTOVER_SWEEP_TRIES:-40}"   # x5s   — first sweep pass

PASS="  PASS "; FAIL="  FAIL "; INFO="       "
fails=0
ok()   { echo "${PASS} $1${2:+  $2}"; }
bad()  { fails=$((fails+1)); echo "${FAIL} $1${2:+  $2}"; }
note() { echo "${INFO} $1"; }
die()  { echo; echo "  CUTOVER ABORTED — $1"; echo "  Nothing was started and nothing was changed."; echo; exit 1; }

# REDACT THE WHOLE PATH, not a guessed segment.
#
# The CO7-era pattern was `/(rpc|ws)/[A-Za-z0-9_-]{8,}` — written for an
# endpoint shaped `https://host/rpc/<secret>`. The production `.env` is shaped
# `https://host/<secret>`: there is no `/rpc/` segment, so the pattern never
# matched and the credential printed IN FULL the first time this script echoed
# a change to RPC_URL. Observed during CO8 Phase 7 testing.
#
# Guessing which path segment is secret is the whole defect — and so is
# guessing the scheme: the first fix covered `https?://` only, and `WS_URL` is
# `wss://`, so it leaked again one line below the line it had just fixed. Both
# schemes are matched and everything after the host is replaced, so the rule
# cannot under-redact whatever shape the endpoint takes next.
redact() { sed -E 's#((https?|wss?)://[^/[:space:]]+)(/[^[:space:]]*)?#\1/<redacted>#g'; }

jqf() { # jqf <file> <python-expression over `d`>
  python3 -c "import json,sys;d=json.load(open(sys.argv[1]));print(eval(sys.argv[2]))" "$1" "$2" 2>/dev/null
}

echo
echo "  REAKTOR CUTOVER -> MAINNET$([ $DRY = 1 ] && echo '   (DRY RUN — nothing will change)')"
echo

# ---------------------------------------------------------------- 1. the config
echo "  1. the deploy"

[ -f "$CONFIG" ]   || die "deployments/mainnet-config.json is missing. Run the production deploy first (CO8 §4.3 step 8 writes it)."
[ -f "$ARTIFACT" ] || die "deployments/4663.json is missing. There is no production deployment to cut over to."
ok "mainnet-config.json present" "$(basename "$CONFIG")"

COMPLETED="$(jqf "$ARTIFACT" "d.get('completedAt') or ''")"
[ -n "$COMPLETED" ] || die "deployments/4663.json records no completedAt — the deploy did NOT complete. Resume it (the journal is resumable) before cutting over."
ok "the production deploy COMPLETED" "$COMPLETED"

DEPLOY_ENV_REC="$(jqf "$ARTIFACT" "d.get('deployEnv') or ''")"
[ "$DEPLOY_ENV_REC" = "mainnet" ] || die "deployments/4663.json records deployEnv=\"$DEPLOY_ENV_REC\", not \"mainnet\". Refusing to serve one stage's addresses as the other."
ok "the artifact records deployEnv=mainnet"

CHAIN="$(jqf "$CONFIG" "d.get('chainId')")"
FACTORY="$(jqf "$CONFIG" "d['addresses']['factoryProxy']")"
DEPLOY_BLOCK="$(jqf "$CONFIG" "d.get('deployBlock')")"
EXPLORER="$(jqf "$CONFIG" "d.get('explorerBaseUrl') or '$EXPLORER_DEFAULT'")"

[ "$CHAIN" = "4663" ]  || die "mainnet-config.json says chainId=$CHAIN, expected 4663."
case "$FACTORY" in 0x*) : ;; *) die "mainnet-config.json has no usable factoryProxy." ;; esac
case "$DEPLOY_BLOCK" in ''|*[!0-9]*) die "mainnet-config.json has no numeric deployBlock — the indexer would start from 0 and scan the whole chain." ;; esac

ok "chain 4663, factory $FACTORY"
ok "indexer start block = deploy block" "$DEPLOY_BLOCK"
note "explorer $EXPLORER"

# The addresses must actually be on chain. A config file is a claim.
RPC="$(grep -oP '(?<=^RPC_URL=).*' "$CONTRACTS/.env" 2>/dev/null | head -1)"
[ -n "$RPC" ] || die "RPC_URL is unset in $CONTRACTS/.env — cannot verify the deployment is real."
CODE="$(curl -s -m 15 -X POST -H 'Content-Type: application/json' \
  --data "{\"jsonrpc\":\"2.0\",\"method\":\"eth_getCode\",\"params\":[\"$FACTORY\",\"latest\"],\"id\":1}" \
  "$RPC" | grep -o '"result":"0x[0-9a-f]*"')"
if [ -z "$CODE" ] || [ "$CODE" = '"result":"0x"' ]; then
  die "the recorded factory $FACTORY has NO CODE on chain via $(printf '%s' "$RPC" | redact). The artifact does not describe this chain."
fi
ok "the factory has code on chain"

[ -x "$SERVICES" ]  || die "$SERVICES is missing or not executable — nothing to start the services with."
[ -x "$SWEEP_BOT" ] || die "$SWEEP_BOT is missing or not executable — the sweep bot cannot be started."
ok "ops/services.sh and ops/sweep-bot.sh present"

WEB_ENV="$WEB/.env"
[ -f "$WEB_ENV" ] || die "$WEB_ENV does not exist — the web stack has no configuration to repoint."
WS="$(grep -oP '(?<=^WS_URL=).*' "$CONTRACTS/.env" 2>/dev/null | head -1)"

# ------------------------------------------------- 2. repoint the web stack
echo
echo "  2. repointing the indexer, API, /api/config and the sweep bot"

# Every key the stack resolves addresses through. `src/shared/config.ts` reads
# the artifact itself, so pointing it is a matter of DEPLOY_ENV + CONTRACTS_DIR
# rather than copying addresses into a second place that can drift.
# A value is SECRET if its key is one of the credentialed URLs; those are
# redacted before they reach the terminal (ground rule 3). Everything else
# prints in full, because an operator who cannot see what changed cannot check
# it.
show() { # show <key> <text>
  case "$1" in
    RPC_URL|WS_URL) printf '%s' "$2" | redact ;;
    *)              printf '%s' "$2" ;;
  esac
}

set_key() { # set_key <file> <key> <value>
  local f="$1" k="$2" v="$3"
  local cur; cur="$(grep -oP "(?<=^${k}=).*" "$f" 2>/dev/null | head -1)"
  if [ "$cur" = "$v" ]; then
    note "$k already $(show "$k" "$v")"
    return
  fi
  note "$k: $(show "$k" "${cur:-<unset>} -> $v")"
  [ $DRY = 1 ] && return 0
  if grep -qP "^${k}=" "$f"; then
    python3 - "$f" "$k" "$v" <<'PY'
import sys
f,k,v=sys.argv[1],sys.argv[2],sys.argv[3]
out=[];done=False
for line in open(f).read().split("\n"):
    if line.startswith(k+"="):
        if done: continue
        out.append(f"{k}={v}"); done=True
    else:
        out.append(line)
open(f,"w").write("\n".join(out))
PY
  else
    printf '%s=%s\n' "$k" "$v" >> "$f"
  fi
  chmod 600 "$f"
}

if [ $DRY = 0 ]; then
  BACKUP="$WEB_ENV.pre-cutover.$(date +%Y%m%d%H%M%S)"
  cp -a "$WEB_ENV" "$BACKUP"        # cp -a keeps mode 600
  note "backed up $WEB_ENV"
  # A BACKUP OF .env IS AS SECRET AS .env, so it must not be committable. The
  # repo's `.env` rule is an exact match and did not cover `.env.pre-cutover.*`
  # — the first real cutover left a credentialed file untracked but stage-able.
  # Checked here rather than assumed, because the fix lives in another repo's
  # .gitignore and this script is what creates the file.
  if git -C "$WEB" rev-parse --git-dir >/dev/null 2>&1 \
     && ! git -C "$WEB" check-ignore -q "$BACKUP"; then
    bad "the .env backup is NOT gitignored" "$BACKUP — add '.env.*' to $WEB/.gitignore before committing anything"
  else
    ok "the .env backup is gitignored" "$(basename "$BACKUP")"
  fi
fi

set_key "$WEB_ENV" DEPLOY_ENV   "mainnet"
set_key "$WEB_ENV" CHAIN_ID     "4663"
set_key "$WEB_ENV" CONTRACTS_DIR "$CONTRACTS"
set_key "$WEB_ENV" RPC_URL      "$RPC"
[ -n "$WS" ] && set_key "$WEB_ENV" WS_URL "$WS"
set_key "$WEB_ENV" EXPLORER_BASE_URL "$EXPLORER"
set_key "$WEB_ENV" MONGO_DB    "$MONGO_DB_MAINNET"
# CO8 has no faucet in either stage (§3.2 carry-over): both are real mainnet.
set_key "$WEB_ENV" FAUCET_ENABLED "false"

# The contracts side needs the stage too — the sweep bot reads it from there.
set_key "$CONTRACTS/.env" DEPLOY_ENV "mainnet"

if [ $DRY = 1 ]; then
  echo
  echo "  DRY RUN — stopping here. No service was started and no file was written."
  echo
  exit 0
fi

# -------------------------------------------------------- 3. start the stack
echo
echo "  3. starting the services and restoring the self-heal cron"
DEPLOY_ENV=mainnet bash "$SERVICES" start 2>&1 | sed 's/^/     /'
DEPLOY_ENV=mainnet bash "$SERVICES" cron-install 2>&1 | sed 's/^/     /'

# -------------------------------------------------------------- 4. smoke test
echo
echo "  4. smoke checks"

# --- /api/config serves the MAINNET factory ------------------------------
CFG=""
for _ in $(seq 1 "$API_TRIES"); do
  CFG="$(curl -s -m 8 "http://127.0.0.1:$API_PORT/api/config" || true)"
  printf '%s' "$CFG" | grep -q '"factory"' && break
  sleep 2
done
SERVED="$(printf '%s' "$CFG" | python3 -c "import json,sys
try: print(json.load(sys.stdin)['addresses']['factory'])
except Exception: print('')" 2>/dev/null)"
if [ "$(printf '%s' "$SERVED" | tr 'A-Z' 'a-z')" = "$(printf '%s' "$FACTORY" | tr 'A-Z' 'a-z')" ]; then
  ok "/api/config serves the mainnet factory" "$SERVED"
else
  bad "/api/config factory mismatch" "served \"${SERVED:-<nothing>}\", expected $FACTORY"
fi
SERVED_CHAIN="$(printf '%s' "$CFG" | python3 -c "import json,sys
try: print(json.load(sys.stdin)['chainId'])
except Exception: print('')" 2>/dev/null)"
[ "$SERVED_CHAIN" = "4663" ] && ok "/api/config reports chain 4663" \
                             || bad "/api/config reports chain \"${SERVED_CHAIN:-<nothing>}\""

# --- the indexer head ADVANCES -------------------------------------------
#
# Not "is the indexer running" and not "is the head non-null": a stuck indexer
# satisfies both. Two readings, far enough apart to cross a block, and the
# second must be greater than the first.
head_block() {
  curl -s -m 8 "http://127.0.0.1:$API_PORT/api/health" \
    | python3 -c "import json,sys
try: print(json.load(sys.stdin).get('indexerLastBlock') or 0)
except Exception: print(0)" 2>/dev/null
}
H1=0
for _ in $(seq 1 "$HEAD_TRIES"); do
  H1="$(head_block)"; [ "${H1:-0}" -gt 0 ] && break; sleep 3
done
if [ "${H1:-0}" -le 0 ]; then
  bad "the indexer never reported a head" "it may still be backfilling from block $DEPLOY_BLOCK — check $LOG_DIR/indexer.log"
else
  note "indexer head $H1 (started from $DEPLOY_BLOCK)"
  H2="$H1"
  for _ in $(seq 1 "$ADVANCE_TRIES"); do
    sleep 4; H2="$(head_block)"
    [ "${H2:-0}" -gt "$H1" ] && break
  done
  [ "${H2:-0}" -gt "$H1" ] && ok "the indexer head is ADVANCING" "$H1 -> $H2" \
                           || bad "the indexer head did not advance in ~2 min" "stuck at $H1"
fi

# --- the sweep bot reports IDLE ------------------------------------------
#
# "idle" is the bot's own verdict from its last pass, not an inference from the
# process being up — see the SWEEP_RESULT contract in scripts/04-sweep.ts. A
# fresh mainnet has no tokens, so the first pass must find nothing to do.
STATE=""
for _ in $(seq 1 "$SWEEP_TRIES"); do
  STATE="$(DEPLOY_ENV=mainnet bash "$SWEEP_BOT" state 2>/dev/null || true)"
  printf '%s' "$STATE" | grep -q '"idle"' && break
  sleep 5
done
IDLE="$(printf '%s' "$STATE" | python3 -c "import json,sys
try: print('true' if json.load(sys.stdin).get('idle') else 'false')
except Exception: print('unknown')" 2>/dev/null)"
case "$IDLE" in
  true)  ok "the sweep bot reports idle" "$STATE" ;;
  false) bad "the sweep bot is NOT idle" "$STATE" ;;
  *)     bad "the sweep bot has not completed a pass yet" "${STATE:-<no state>} — see $LOG_DIR/sweep-bot.log" ;;
esac

# ------------------------------------------------------------------- verdict
echo
DEPLOY_ENV=mainnet bash "$SERVICES" status 2>&1 | sed 's/^/     /'
echo
if [ "$fails" -eq 0 ]; then
  echo "  === CUTOVER COMPLETE ==="
  echo "  factory  $EXPLORER/address/$FACTORY"
  echo "  config   http://127.0.0.1:$API_PORT/api/config"
  echo
  exit 0
fi
echo "  === CUTOVER STARTED THE STACK BUT $fails SMOKE CHECK(S) FAILED ==="
echo "  The services are UP and pointed at mainnet; something downstream is not"
echo "  healthy. Logs: $LOG_DIR/{api,indexer,sweep-bot}.log"
echo "  To back out: $SERVICES stop && $SERVICES cron-remove, then restore"
echo "  $WEB_ENV from the .pre-cutover backup this script made."
echo
exit 1
