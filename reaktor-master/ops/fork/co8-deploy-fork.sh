#!/usr/bin/env bash
#
# THE CO8 §6.1 FORK CAMPAIGN — deploy-mainnet.ts, both modes, on a true fork.
#
#   ops/fork/co8-deploy-fork.sh
#
# Proves, against a persistent `hardhat node --fork $RPC_URL`:
#
#   1  dryrun deploys end to end and every §4.4 assertion passes
#   2  dryrun CANNOT write deployments/4663.json (§4.2(8))
#   3  a run KILLED after step 3 resumes correctly
#   4  a run KILLED after step 5 resumes correctly
#   5  mainnet mode REFUSES on its own gates (dirty tree, no v1.* tag)
#   6  mainnet mode, with those gates satisfied, deploys end to end at 23.5 ETH
#
# WHY A PERSISTENT NODE AND NOT `--network hardhat`
# -------------------------------------------------
# `hardhat run --network hardhat` builds a fresh in-process fork per process,
# so a run killed in one process leaves nothing for the next one to resume
# against — and resume is the property under test. A standalone node keeps the
# state across the kill, which is what a real interrupted deploy looks like.
#
# The child runs with `--network localhost` (the node) while `RPC_URL` stays the
# production endpoint, because that is the honest split: `deploy-mainnet.ts`
# reads the chain through the network and checks the HOST through `RPC_URL`.
# Both are true statements here — the state is chain 4663's and the configured
# endpoint is production's.
#
# CASE 6 RUNS IN A DISPOSABLE CLONE, and that is deliberate. Mainnet mode
# requires a clean tree and a `v1.*` tag, and CO8 §6.4 forbids creating that tag
# — the operator creates it at production time. So the clone gets the tag, runs,
# writes its own `deployments/4663.json`, and is deleted. NO v1.* TAG AND NO
# 4663.json EVER EXISTS IN THE REAL REPO, which case 2 and the final check
# assert rather than assume.
#
# THE REAL REPO'S deployments/ AND .openzeppelin/ ARE SNAPSHOTTED AND RESTORED.
#
# A fork-produced artifact is a fake record, neither `deployments/*.json` nor
# `.openzeppelin/*.json` is gitignored, and the next thing this phase does is
# commit.
#
# `.openzeppelin/` was added after the production deploy, where its absence
# from this list was one gate away from mattering. The OpenZeppelin upgrades
# plugin names its manifest after the CHAIN ID, and the fork reports 4663 — the
# production chain — so a mainnet-mode fork run started from the real repo
# would write FORK implementation addresses into the production upgrade ledger.
# That is exactly the pollution that aborted the first production deploy, with
# MirrorChain in the role the fork would have played. Case 5 was stopped only by
# the clean-tree gate; had the tree been clean it would have deployed on the
# fork from the real repo and left that manifest behind.
#
# In practice the plugin did not persist a manifest for the forked localhost
# network, so no run has polluted it yet. That is incidental behaviour, not a
# guarantee, and this snapshot does not depend on it.
set -uo pipefail

REPO="$(cd "$(dirname "$0")/../.." && pwd)"
WORK="${FORK_WORK:-${TMPDIR:-/tmp}/co8-fork-$$}"
NODE_LOG="$WORK/hardhat-node.log"
PORT="${FORK_PORT:-8545}"
RPC_LOCAL="http://127.0.0.1:$PORT"

export PATH="${HOME}/.local/opt/node/bin:${PATH}"
export FORK_WORK="$WORK"

mkdir -p "$WORK"

pass=0; fail=0
PASS() { pass=$((pass+1)); echo "  PASS  $1${2:+  $2}"; }
FAILED() { fail=$((fail+1)); echo "  FAIL  $1${2:+  $2}"; }
note() { echo "        $1"; }
head2() { echo; echo "  ===== $1"; echo; }

NODE_PID=""
CLONE=""
SNAPSHOT="$WORK/deployments-snapshot"
OZ_SNAPSHOT="$WORK/openzeppelin-snapshot"
OZ_EXISTED=0

cleanup() {
  echo
  echo "  cleaning up"
  [ -n "$NODE_PID" ] && { kill -TERM "-$NODE_PID" 2>/dev/null || kill -TERM "$NODE_PID" 2>/dev/null; sleep 1; kill -KILL "-$NODE_PID" 2>/dev/null; }
  if [ -d "$SNAPSHOT" ]; then
    rm -f "$REPO"/deployments/*.json
    cp -a "$SNAPSHOT"/. "$REPO/deployments/" 2>/dev/null || true
    note "restored $REPO/deployments from the pre-campaign snapshot"
  fi
  # Restored to EXACTLY its pre-campaign shape, including "it did not exist".
  # Leaving an empty directory behind is harmless but it is not the same state,
  # and `[ -d .openzeppelin ]` reads as "a manifest is present" to anyone
  # checking afterwards.
  rm -rf "$REPO/.openzeppelin"
  if [ "$OZ_EXISTED" = "1" ]; then
    mkdir -p "$REPO/.openzeppelin"
    cp -a "$OZ_SNAPSHOT"/. "$REPO/.openzeppelin/" 2>/dev/null || true
    note "restored $REPO/.openzeppelin from the pre-campaign snapshot"
  else
    note "$REPO/.openzeppelin did not exist before the campaign; removed"
  fi
  if [ -n "$CLONE" ] && [ -d "$CLONE" ]; then rm -rf "$CLONE"; note "removed the disposable clone"; fi
  note "logs kept under $WORK"
}
trap cleanup EXIT

# ------------------------------------------------------------ the fork node
head2 "bringing up a persistent fork of chain 4663"

RPC_URL_VAL="$(grep -oP '(?<=^RPC_URL=).*' "$REPO/.env" | head -1)"
[ -n "$RPC_URL_VAL" ] || { echo "RPC_URL is unset in $REPO/.env"; exit 1; }

BLK_HEX="$(curl -s -m 25 -X POST -H 'Content-Type: application/json' \
  --data '{"jsonrpc":"2.0","method":"eth_blockNumber","params":[],"id":1}' "$RPC_URL_VAL" \
  | grep -o '0x[0-9a-f]*')"
[ -n "$BLK_HEX" ] || { echo "could not read the chain head"; exit 1; }
PIN=$(( BLK_HEX - 50 ))
note "pinning the fork at block $PIN (pinned so the on-disk fork cache is usable)"

mkdir -p "$SNAPSHOT"; cp -a "$REPO"/deployments/. "$SNAPSHOT"/ 2>/dev/null || true
note "snapshotted $REPO/deployments"
# The production artifact's fingerprint, so "a dryrun run cannot write 4663.json"
# can be asserted as UNCHANGED rather than as ABSENT. Absence stopped being the
# right test the moment a real production deploy existed.
TAGS_BEFORE="$(git -C "$REPO" tag -l 'v1.*' | sort | tr '\n' ' ')"
V1_COMMIT_BEFORE="$(git -C "$REPO" rev-list -n1 v1.0.0 2>/dev/null || true)"
note "v1.* tags before: ${TAGS_BEFORE:-(none)}"

MAIN_BEFORE="absent"
[ -f "$REPO/deployments/4663.json" ] && MAIN_BEFORE="$(sha256sum "$REPO/deployments/4663.json" | cut -d" " -f1)"
note "production 4663.json fingerprint: ${MAIN_BEFORE:0:16}${MAIN_BEFORE:+…}"

if [ -d "$REPO/.openzeppelin" ]; then
  OZ_EXISTED=1
  mkdir -p "$OZ_SNAPSHOT"; cp -a "$REPO"/.openzeppelin/. "$OZ_SNAPSHOT"/ 2>/dev/null || true
  note "snapshotted $REPO/.openzeppelin"
else
  note "$REPO/.openzeppelin absent — it will be removed again on exit"
fi

cd "$REPO" || exit 1
setsid env FORK=true FORK_BLOCK="$PIN" \
  npx hardhat node --port "$PORT" >"$NODE_LOG" 2>&1 &
NODE_PID=$!
for _ in $(seq 1 90); do
  curl -s -m 3 -X POST -H 'Content-Type: application/json' \
    --data '{"jsonrpc":"2.0","method":"eth_chainId","params":[],"id":1}' "$RPC_LOCAL" \
    | grep -q '"result"' && break
  sleep 2
done
CID="$(curl -s -m 5 -X POST -H 'Content-Type: application/json' \
  --data '{"jsonrpc":"2.0","method":"eth_chainId","params":[],"id":1}' "$RPC_LOCAL" \
  | grep -o '0x[0-9a-f]*')"
if [ -z "$CID" ]; then
  echo "  the fork node did not come up — tail of $NODE_LOG:"; tail -20 "$NODE_LOG"; exit 1
fi
[ "$((CID))" = "4663" ] && PASS "the fork node reports chain 4663" || FAILED "the fork node reports chain $((CID))"

# ----------------------------------------------------------- the fork actors
head2 "manufacturing a funded deployer and a Safe-like contract"
FORK=true FORK_BLOCK="$PIN" npx hardhat run ops/fork/00-setup-fork.ts --network localhost 2>&1 | sed 's/^/     /'
ACTORS="$WORK/fork-actors.json"
[ -f "$ACTORS" ] || { echo "setup did not produce fork-actors.json"; exit 1; }

jget() { python3 -c "import json,sys;print(json.load(open(sys.argv[1]))[sys.argv[2]])" "$ACTORS" "$1"; }
DKEY="$(jget deployerKey)"; DADDR="$(jget deployerAddress)"
SAFE="$(jget ownerSafe)"; WALLET="$(jget platformWallet)"; REFUND="$(jget refund)"
PASS "fork actors ready" "deployer $DADDR · safe $SAFE"

# A child run. `RPC_URL` stays production so the host check is honest; the chain
# comes from `--network localhost`.
run_deploy() { # run_deploy <env> <logfile> [repo]
  local stage="$1" log="$2" repo="${3:-$REPO}"
  ( cd "$repo" && \
    DEPLOY_ENV="$stage" \
    DRYRUN_DEPLOYER_KEY="$DKEY"  MAINNET_DEPLOYER_KEY="$DKEY" \
    DRYRUN_OWNER_SAFE="$SAFE"    OWNER_SAFE_ADDRESS="$SAFE" \
    DRYRUN_PLATFORM_WALLET="$WALLET" MAINNET_PLATFORM_WALLET="$WALLET" \
    DRYRUN_REFUND_ADDRESS="$REFUND" \
    FORK=true FORK_BLOCK="$PIN" \
    npx hardhat run scripts/deploy-mainnet.ts --network localhost ) >"$log" 2>&1
  echo $?
}

# A child run that is KILLED the moment a marker appears on its output. The
# marker is a line the orchestrator prints after the step completes, so the kill
# genuinely lands between two steps rather than inside one.
run_deploy_until() { # run_deploy_until <env> <logfile> <marker>
  local stage="$1" log="$2" marker="$3"
  : >"$log"
  ( cd "$REPO" && \
    DEPLOY_ENV="$stage" \
    DRYRUN_DEPLOYER_KEY="$DKEY" DRYRUN_OWNER_SAFE="$SAFE" \
    DRYRUN_PLATFORM_WALLET="$WALLET" DRYRUN_REFUND_ADDRESS="$REFUND" \
    FORK=true FORK_BLOCK="$PIN" \
    setsid npx hardhat run scripts/deploy-mainnet.ts --network localhost ) >"$log" 2>&1 &
  local pid=$!
  #
  # POLLED EVERY 50ms, NOT EVERY SECOND, AND THAT CHANGE WAS FORCED.
  #
  # At a 1-second poll this watcher started losing the race: the first run
  # would reach the marker AND run to completion inside a single sleep, so the
  # kill never landed and the case degraded into "resume a finished deploy" —
  # which passes every assertion after it while testing none of them.
  #
  # The deploy got faster because v1.1.0 REMOVED THE VERIFICATION STEP. That
  # step shelled out to a submitter and waited on network round-trips, and it
  # sat between the last journal write and the final exit. It was, accidentally,
  # the thing that made this race winnable.
  #
  # The deadline is wall-clock rather than a tick count, so the poll interval
  # and the timeout can be tuned independently.
  local deadline=$(( $(date +%s) + 900 ))
  while kill -0 "$pid" 2>/dev/null; do
    if grep -qF "$marker" "$log"; then
      # SIGKILL, not TERM: a graceful stop would let the process finish the
      # write it was in the middle of, which is not what a crash looks like.
      kill -KILL "-$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null
      echo "killed"
      return 0
    fi
    sleep 0.05
    [ "$(date +%s)" -gt "$deadline" ] && break
  done
  # One last look: the marker may have appeared in the same instant the process
  # exited. Distinguishing "we were too slow" from "it never got there" matters
  # when reading the failure.
  if grep -qF "$marker" "$log"; then
    echo "exited-on-its-own-after-the-marker"
  else
    echo "exited-on-its-own"
  fi
}

art() { python3 -c "
import json,sys
try: d=json.load(open(sys.argv[1]))
except Exception: print(''); raise SystemExit
k=sys.argv[2]
v=d
for part in k.split('.'):
    v = v.get(part) if isinstance(v,dict) else None
    if v is None: break
print('' if v is None else v)" "$1" "$2"; }

DRY_ART="$REPO/deployments/dryrun-4663.json"
MAIN_ART="$REPO/deployments/4663.json"
main_now() { [ -f "$MAIN_ART" ] && sha256sum "$MAIN_ART" | cut -d" " -f1 || echo "absent"; }


# =========================================================== 1. dryrun, full
head2 "CASE 1 — dryrun deploys end to end"
rm -f "$REPO"/deployments/dryrun-4663.json "$REPO"/deployments/dryrun-config.json "$REPO"/deployments/dryrun-safe-actions.json
RC="$(run_deploy dryrun "$WORK/case1-dryrun.log")"
grep -E "^  (PASS|FAIL|       )" "$WORK/case1-dryrun.log" | tail -45 | sed 's/^/     /'
[ "$RC" = "0" ] && PASS "the dryrun deploy exited 0" || FAILED "the dryrun deploy exited $RC" "see $WORK/case1-dryrun.log"
[ -n "$(art "$DRY_ART" completedAt)" ] && PASS "dryrun-4663.json records completedAt" "$(art "$DRY_ART" completedAt)" \
                                       || FAILED "dryrun-4663.json has no completedAt"
ANCHOR="$(art "$DRY_ART" config.graduationMcapEth)"
[ "$ANCHOR" = "100000000000000000" ] && PASS "the dryrun anchor is 0.1 ETH" "$ANCHOR wei" \
                                     || FAILED "the dryrun anchor is $ANCHOR wei, expected 100000000000000000"
for f in dryrun-config.json dryrun-safe-actions.json; do
  [ -f "$REPO/deployments/$f" ] && PASS "wrote $f" || FAILED "missing $f"
done
grep -q "DRYRUN DEPLOY COMPLETE" "$WORK/case1-dryrun.log" && PASS "all §4.4 assertions passed" \
  || FAILED "the assertion table did not come out clean" "grep ' FAIL ' $WORK/case1-dryrun.log"
BLOCK="$(art "$DRY_ART" deployBlock)"
[ -n "$BLOCK" ] && PASS "the artifact carries a deployBlock for the indexer" "$BLOCK" || FAILED "no deployBlock"

# ================================================ 2. dryrun cannot write 4663
head2 "CASE 2 — dryrun cannot write deployments/4663.json"
#
# ASSERTED AS *UNCHANGED*, NOT AS ABSENT.
#
# This used to check `[ ! -f "$MAIN_ART" ]`, which was correct for exactly as
# long as no production deploy existed. Now one does, and "the file is missing"
# would fail for the best possible reason while telling us nothing about the
# property under test. What matters is that a dryrun run cannot TOUCH that
# slot — so the file is fingerprinted before the campaign and compared after.
MAIN_AFTER="$(main_now)"
if [ "$MAIN_AFTER" = "$MAIN_BEFORE" ]; then
  PASS "4663.json is byte-identical after a full dryrun deploy" \
       "$([ "$MAIN_BEFORE" = absent ] && echo 'still absent' || echo "${MAIN_BEFORE:0:16}…")"
else
  FAILED "4663.json CHANGED during a dryrun run" "${MAIN_BEFORE:0:16}… -> ${MAIN_AFTER:0:16}…"
fi
grep -q "dryrun CANNOT write 4663.json" "$WORK/case1-dryrun.log" \
  && PASS "the in-code refusal was exercised during preflight" \
  || FAILED "the §4.2(8) assertion did not run"
# And the gate itself, directly.
( cd "$REPO" && npx ts-node --compiler-options '{"module":"commonjs","target":"es2022","esModuleInterop":true,"skipLibCheck":true}' -e '
const { assertCanWrite, deploymentPath } = require("./scripts/lib/deployments");
const url = process.env.RPC_URL;
let refused = false;
try { assertCanWrite("dryrun", url, deploymentPath("mainnet")); } catch { refused = true; }
if (!refused) { console.error("assertCanWrite ALLOWED dryrun -> 4663.json"); process.exit(1); }
let refused2 = false;
try { assertCanWrite("mainnet", url, deploymentPath("dryrun")); } catch { refused2 = true; }
if (!refused2) { console.error("assertCanWrite ALLOWED mainnet -> dryrun-4663.json"); process.exit(1); }
console.log("both directions refused");
' ) >"$WORK/case2-gate.log" 2>&1 \
  && PASS "assertCanWrite refuses both directions" "$(tail -1 "$WORK/case2-gate.log")" \
  || FAILED "assertCanWrite did not refuse" "see $WORK/case2-gate.log"

# ============================================= 3. resume after a kill at step 3
head2 "CASE 3 — killed after step 3, then resumed"
rm -f "$REPO"/deployments/dryrun-*.json
OUT="$(run_deploy_until dryrun "$WORK/case3-killed.log" "step 3 fee wallet")"
note "first run: $OUT"
[ "$OUT" = "killed" ] && PASS "the run was killed after step 3" || FAILED "could not kill after step 3" "$OUT"
J3="$(python3 -c "
import json;d=json.load(open('$DRY_ART'));print(','.join(e['step'] for e in d['journal']))" 2>/dev/null)"
note "journal at the kill: $J3"
case "$J3" in *feeWallet*) PASS "the journal recorded through feeWallet" ;; *) FAILED "the journal stopped short: $J3" ;; esac
[ -z "$(art "$DRY_ART" completedAt)" ] && PASS "the killed run left NO completedAt" || FAILED "the killed run recorded completedAt"

RC="$(run_deploy dryrun "$WORK/case3-resume.log")"
[ "$RC" = "0" ] && PASS "the resumed run exited 0" || FAILED "the resumed run exited $RC" "see $WORK/case3-resume.log"
grep -q "resuming —" "$WORK/case3-resume.log" && PASS "it announced a resume" \
  || FAILED "it did not announce a resume"
grep -q "step 1 singletons: already deployed, confirmed on-chain" "$WORK/case3-resume.log" \
  && PASS "step 1 was skipped ONLY after confirming code on chain" \
  || FAILED "step 1 was not confirmed on chain before skipping"
grep -q "step 2 periphery: already wired, reads back consistent" "$WORK/case3-resume.log" \
  && PASS "step 2 was skipped after reading peripheryConsistent() back" \
  || FAILED "step 2 re-ran or was skipped blindly"
[ -n "$(art "$DRY_ART" completedAt)" ] && PASS "the resumed run completed the deploy" || FAILED "still no completedAt"
grep -q "DRYRUN DEPLOY COMPLETE" "$WORK/case3-resume.log" && PASS "assertions clean after the resume" \
  || FAILED "assertions failed after the resume"

# ============================================= 4. resume after a kill at step 5
head2 "CASE 4 — killed after step 5, then resumed"
rm -f "$REPO"/deployments/dryrun-*.json
OUT="$(run_deploy_until dryrun "$WORK/case4-killed.log" "deployer gave up DEFAULT_ADMIN_ROLE")"
note "first run: $OUT"
[ "$OUT" = "killed" ] && PASS "the run was killed after step 5" || FAILED "could not kill after step 5" "$OUT"
J5="$(python3 -c "
import json;d=json.load(open('$DRY_ART'));print(','.join(e['step'] for e in d['journal']))" 2>/dev/null)"
note "journal at the kill: $J5"
case "$J5" in *ownership*) PASS "the journal recorded through ownership" ;; *) FAILED "the journal stopped short: $J5" ;; esac

RC="$(run_deploy dryrun "$WORK/case4-resume.log")"
[ "$RC" = "0" ] && PASS "the resumed run exited 0" || FAILED "the resumed run exited $RC" "see $WORK/case4-resume.log"
grep -q "step 4 ownership: already with the timelock, reads back" "$WORK/case4-resume.log" \
  && PASS "step 4 was skipped after reading factory.owner() back" \
  || FAILED "step 4 was not confirmed before skipping"
grep -qE "step 5 renounce: already done|STEP 5 — deployer renounces" "$WORK/case4-resume.log" \
  && PASS "step 5 was either confirmed done or re-run deliberately" \
  || FAILED "step 5 handling is unclear"
[ -n "$(art "$DRY_ART" completedAt)" ] && PASS "the resumed run completed the deploy" || FAILED "still no completedAt"
grep -q "DRYRUN DEPLOY COMPLETE" "$WORK/case4-resume.log" && PASS "assertions clean after the resume" \
  || FAILED "assertions failed after the resume"

# ================================================ 5. mainnet refuses its gates
head2 "CASE 5 — mainnet mode refuses to deploy from the real repo"
#
# WHAT IS ASSERTED IS THE REFUSAL, NOT WHICH GATE PRODUCES IT.
#
# The original version required the clean-tree gate AND the v1.* tag gate to
# fire, which was true only while no release tag existed. v1.0.0 now does, and
# a production deploy now does too, so the gate that actually catches this run
# depends on the state of the tree at the moment it runs — and pinning a
# specific one makes the test fail for reasons that have nothing to do with the
# property. There are three mainnet-only gates (§4.2(6) clean tree, §4.2(6)
# v1.* tag, §4.2(7) no completed deployment) and ANY of them refusing is the
# system working. What must never vary: it aborts in preflight, and the
# production artifact is untouched.
MAIN_BEFORE_C5="$(main_now)"
RC="$(run_deploy mainnet "$WORK/case5-mainnet-refused.log")"
grep -E "^  (PASS|FAIL)" "$WORK/case5-mainnet-refused.log" | tail -20 | sed 's/^/     /'

[ "$RC" != "0" ] && PASS "mainnet mode refused to run from the real repo" "exit $RC" \
                 || FAILED "mainnet mode RAN from the real repo — a gate is missing"

# Name whichever gates fired, and require at least one mainnet-only gate.
GATES=""
grep -q "FAIL  git working tree is clean"  "$WORK/case5-mainnet-refused.log" && GATES="$GATES clean-tree"
grep -q "FAIL  HEAD carries a v1"          "$WORK/case5-mainnet-refused.log" && GATES="$GATES v1-tag"
grep -q "FAIL  4663.json does not already" "$WORK/case5-mainnet-refused.log" && GATES="$GATES already-deployed"
if [ -n "$GATES" ]; then
  PASS "a mainnet-only gate refused it" "fired:$GATES"
else
  FAILED "no mainnet-only gate fired" "it was refused by something else — read the log"
fi

grep -q "PREFLIGHT FAILED" "$WORK/case5-mainnet-refused.log" \
  && PASS "it aborted in preflight, before deploying anything" || FAILED "it got past preflight"
grep -q "STEP 1 — singletons" "$WORK/case5-mainnet-refused.log" \
  && FAILED "it reached STEP 1 — contracts were deployed" \
  || PASS "it never reached STEP 1"
[ "$(main_now)" = "$MAIN_BEFORE_C5" ] && PASS "the production 4663.json is untouched" \
                                      || FAILED "the production 4663.json CHANGED"
grep -q "mainnet anchor is EXACTLY 23.5 ETH" "$WORK/case5-mainnet-refused.log" \
  && PASS "the 23.5 ETH anchor gate was evaluated" || FAILED "the anchor gate did not run"

# ====================================== 6. mainnet, full, in a disposable clone
head2 "CASE 6 — mainnet mode end to end, in a disposable clone"
CLONE="$WORK/clone"
#
# COPIED FROM THE WORKING TREE, NOT CLONED FROM GIT HISTORY.
#
# `git clone --local` was the first attempt and it failed with "Script
# scripts/deploy-mainnet.ts doesn't exist": the orchestrator was still
# UNTRACKED at the point this campaign runs, so a history clone did not contain
# the thing under test. The campaign must exercise the tree as it stands, which
# is also what the commit at the end of this phase will contain.
#
# The heavy directories are symlinked rather than copied, and linked AFTER the
# baseline commit with an exclude entry each — mainnet mode requires a clean
# `git status`, and three untracked symlinks would fail that gate for a reason
# that has nothing to do with what is being tested.
#
# `.openzeppelin` is EXCLUDED rather than copied or linked. The clone runs a
# full mainnet-mode deploy and must write its own upgrade ledger from nothing;
# handing it production's would mean the one case that exercises
# `upgrades.deployProxy` doing so against a manifest it did not create, which
# is precisely the configuration that aborted the first production deploy.
mkdir -p "$CLONE" || { FAILED "could not create the clone directory"; CLONE=""; }
if [ -n "$CLONE" ]; then
  tar -C "$REPO" \
      --exclude=./node_modules --exclude=./artifacts --exclude=./cache \
      --exclude=./public_html --exclude=./.git --exclude=./.env \
      --exclude='./deployments/*.json' \
      --exclude=./.openzeppelin \
      -cf - . 2>/dev/null | tar -C "$CLONE" -xf - 2>/dev/null
  install -m 600 "$REPO/.env" "$CLONE/.env"
  [ -f "$CLONE/scripts/deploy-mainnet.ts" ] \
    && PASS "the clone carries the working tree's orchestrator" \
    || FAILED "the clone is missing scripts/deploy-mainnet.ts"

  # `-c user.*` ON EVERY COMMAND THAT WRITES AN OBJECT, not just the commit.
  # `git tag -a` writes a tag object and needs a committer identity of its own;
  # without it the tag silently did not exist and `git describe` answered "No
  # names found", which the preflight then reported as a missing v1.* tag.
  GITC=(git -c user.email=fork@test -c user.name=fork -c commit.gpgsign=false -c tag.gpgsign=false)
  ( cd "$CLONE" && git init -q >/dev/null 2>&1 && git add -A >/dev/null 2>&1 && \
    "${GITC[@]}" commit -qm "fork campaign baseline" >/dev/null 2>&1 )
  # THE TAG EXISTS ONLY HERE. The clone is deleted on exit; the real repo is
  # never tagged, which the final check below asserts.
  ( cd "$CLONE" && "${GITC[@]}" tag -a v1.0.0-forktest -m "CO8 §6.1 fork campaign only" >/dev/null 2>&1 )

  printf 'node_modules\nartifacts\ncache\n' >> "$CLONE/.git/info/exclude"
  ln -s "$REPO/node_modules" "$CLONE/node_modules"
  ln -s "$REPO/artifacts"    "$CLONE/artifacts"
  ln -s "$REPO/cache"        "$CLONE/cache"

  TAGGED="$( cd "$CLONE" && git describe --tags --exact-match HEAD 2>/dev/null )"
  DIRT="$( cd "$CLONE" && git status --porcelain | wc -l )"
  note "clone HEAD tagged ${TAGGED:-<none>}, $DIRT dirty path(s)"
  [ "$TAGGED" = "v1.0.0-forktest" ] && PASS "the clone's HEAD carries a v1.* tag" \
                                    || FAILED "the clone was not tagged" "${TAGGED:-<none>}"
  [ "$DIRT" = "0" ] && PASS "the clone's working tree is clean" \
                    || FAILED "the clone's tree is dirty" "$DIRT path(s)"

  RC="$(run_deploy mainnet "$WORK/case6-mainnet.log" "$CLONE")"
  grep -E "^  (PASS|FAIL|       )" "$WORK/case6-mainnet.log" | tail -45 | sed 's/^/     /'
  [ "$RC" = "0" ] && PASS "the mainnet deploy exited 0" || FAILED "the mainnet deploy exited $RC" "see $WORK/case6-mainnet.log"
  CMAIN="$CLONE/deployments/4663.json"
  [ -n "$(art "$CMAIN" completedAt)" ] && PASS "the clone's 4663.json records completedAt" "$(art "$CMAIN" completedAt)" \
                                       || FAILED "no completedAt in the clone's 4663.json"
  MANCHOR="$(art "$CMAIN" config.graduationMcapEth)"
  [ "$MANCHOR" = "23500000000000000000" ] && PASS "the mainnet anchor is EXACTLY 23.5 ETH" "$MANCHOR wei" \
                                          || FAILED "the mainnet anchor is $MANCHOR wei"
  [ -n "$(art "$CMAIN" git.tag)" ] && PASS "the artifact records the commit and tag (§4.2(6))" "$(art "$CMAIN" git.tag) @ $(art "$CMAIN" git.commit)" \
                                   || FAILED "the artifact records no git tag"
  grep -q "MAINNET DEPLOY COMPLETE" "$WORK/case6-mainnet.log" && PASS "all §4.4 assertions passed at mainnet scale" \
    || FAILED "the mainnet assertion table did not come out clean"
  [ -f "$CLONE/deployments/mainnet-config.json" ] && PASS "wrote mainnet-config.json (what the cutover reads)" \
    || FAILED "missing mainnet-config.json"
  [ -f "$CLONE/deployments/mainnet-safe-actions.json" ] && PASS "wrote mainnet-safe-actions.json" \
    || FAILED "missing mainnet-safe-actions.json"
  # The rehearsal proposal is dryrun-only (§4.5).
  python3 - "$CLONE/deployments/mainnet-safe-actions.json" <<'PY' && PASS "the mainnet Safe file carries NO dryrun rehearsal" || FAILED "a rehearsal leaked into the mainnet Safe file"
import json,sys
d=json.load(open(sys.argv[1]))
raise SystemExit(0 if "rehearsal" not in d else 1)
PY
fi

# ------------------------------------------------------------------- verdict
head2 "the real repo is untouched by any of this"
#
# "No v1.* tag exists" was the right assertion before the operator created one.
# It is now guaranteed false, so what is checked instead is that the campaign
# neither MOVED nor ADDED one — the clone's `v1.0.0-forktest` must stay in the
# clone, and `v1.0.0` must still point where it pointed.
[ "$(main_now)" = "$MAIN_BEFORE" ] \
  && PASS "deployments/4663.json is byte-identical to the pre-campaign state" \
       "$([ "$MAIN_BEFORE" = absent ] && echo 'still absent' || echo "${MAIN_BEFORE:0:16}…")" \
  || FAILED "deployments/4663.json CHANGED" "${MAIN_BEFORE:0:16}… -> $(main_now | cut -c1-16)…"

TAGS_NOW="$(git -C "$REPO" tag -l 'v1.*' | sort | tr '\n' ' ')"
[ "$TAGS_NOW" = "$TAGS_BEFORE" ] \
  && PASS "the v1.* tag set is unchanged" "${TAGS_NOW:-(none)}" \
  || FAILED "the v1.* tag set changed" "[$TAGS_BEFORE] -> [$TAGS_NOW]"
if git -C "$REPO" tag -l | grep -q "^v1.0.0-forktest$"; then
  FAILED "the clone's throwaway tag leaked into the real repo" "v1.0.0-forktest"
else
  PASS "the clone's v1.0.0-forktest tag did not leak into the real repo"
fi
[ "$(git -C "$REPO" rev-list -n1 v1.0.0 2>/dev/null)" = "$V1_COMMIT_BEFORE" ] \
  && PASS "v1.0.0 still points at the same commit" "$(printf '%.7s' "${V1_COMMIT_BEFORE:-none}")" \
  || FAILED "v1.0.0 MOVED" "was ${V1_COMMIT_BEFORE:-none}, now $(git -C "$REPO" rev-list -n1 v1.0.0 2>/dev/null || echo none)"

echo
echo "  ===== CO8 §6.1 FORK CAMPAIGN: $pass passed, $fail failed"
echo "  logs: $WORK"
echo
[ "$fail" -eq 0 ] || exit 1
