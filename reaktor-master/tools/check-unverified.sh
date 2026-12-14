#!/usr/bin/env bash
#
# CONFIRM EVERY DEPLOYED CONTRACT IS UNVERIFIED.  (REDEPLOY step 16)
#
#   tools/check-unverified.sh [deployments/4663.json]
#
# v1.1.0 ships with its source unpublished by decision. This asserts the
# OUTCOME rather than trusting the absence of a submitter: it asks the verifier
# what it holds for each address and requires "nothing".
#
# READ-ONLY, AND STRUCTURALLY SO. Every request below is an explicit `-X GET`
# with no request body. There is no code path here that can submit source,
# metadata, build-info or standard-json, and `--max-filesize` plus the absence
# of any `-d`/`-F`/`--data*` flag is deliberate rather than incidental.
#
# `match: null` is the verifier's way of saying it has no verified source for
# an address. A 404 means it has no record of the address at all, which is the
# same answer arrived at differently; both are reported, and neither is a
# failure. Anything NON-NULL would be a failure, and a loud one.
set -uo pipefail

ART="${1:-deployments/4663.json}"
CHAIN=4663
BASE="https://sourcify.dev/server/v2/contract"

[ -f "$ART" ] || { echo "no artifact at $ART"; exit 1; }

mapfile -t ROWS < <(python3 -c "
import json,sys
d=json.load(open('$ART'))
KEYS=['tokenImplementation','positionNFTImplementation','curveImplementation',
      'vaultImplementation','timelock','curveBeacon','vaultBeacon','factoryProxy',
      'factoryImplementation','create2Deployer','hook','locker','migrator']
for k in KEYS:
    a=d['reaktor'].get(k)
    if a: print(f'{k}\t{a}')
")

echo
echo "  UNVERIFIED CHECK — chain $CHAIN, ${#ROWS[@]} contract(s)"
echo "  GET $BASE/$CHAIN/<address>   (read-only; nothing is submitted)"
echo
printf '  %-26s %-44s %-10s %s\n' "contract" "address" "http" "match"
printf '  %-26s %-44s %-10s %s\n' "--------------------------" \
  "--------------------------------------------" "----" "-----"

fail=0
for row in "${ROWS[@]}"; do
  key="${row%%$'\t'*}"; addr="${row##*$'\t'}"
  body="$(curl -sS -X GET -m 25 --max-filesize 2000000 \
           -H 'Accept: application/json' \
           -w '\n%{http_code}' "$BASE/$CHAIN/$addr" 2>/dev/null)"
  code="$(printf '%s' "$body" | tail -n1)"
  json="$(printf '%s' "$body" | sed '$d')"

  verdict="$(printf '%s' "$json" | python3 -c "
import json,sys
try: d=json.load(sys.stdin)
except Exception: print('unparseable'); raise SystemExit
if not isinstance(d,dict): print('unparseable'); raise SystemExit
# v2 reports \`match\`; older shapes split it into creation/runtime.
m=d.get('match', '__absent__')
if m == '__absent__':
    cm,rm=d.get('creationMatch'),d.get('runtimeMatch')
    if cm is None and rm is None: print('null')
    else: print(f'creation={cm} runtime={rm}')
elif m is None: print('null')
else: print(str(m))
" 2>/dev/null)"

  mark=""
  if [ "$code" = "404" ]; then
    verdict="null (404 — no record)"
  elif [ "$verdict" != "null" ]; then
    mark="   <-- NOT NULL: VERIFIED SOURCE EXISTS"
    fail=$((fail+1))
  fi
  printf '  %-26s %-44s %-10s %s%s\n' "$key" "$addr" "$code" "$verdict" "$mark"
done

echo
if [ "$fail" -eq 0 ]; then
  echo "  ALL ${#ROWS[@]} CONTRACTS UNVERIFIED — match: null for every address."
  echo "  This is the intended state of v1.1.0."
else
  echo "  $fail CONTRACT(S) HAVE VERIFIED SOURCE. That should not be possible;"
  echo "  investigate before anything else."
fi
echo
exit "$fail"
