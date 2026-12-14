# Post-deploy checklist

**Carried into `docs/MAINNET-DEPLOY.md` §4 — that runbook is the one to follow
during a deploy, and it reproduces everything below so it stands alone.** This
file remains as the standalone checklist.

Run after `deploy-mainnet.ts` reports all assertions green.

## 1. Assertion table — all eight must read as expected

Printed by the orchestrator (CO8 §4.4). Confirm by eye; do not take the exit
code alone:

- [ ] factory owner is the timelock, min delay 48h
- [ ] the Safe holds proposer + admin
- [ ] the deployer holds **no** role on any contract
- [ ] both beacon implementations match the deployed implementations
- [ ] `factory.platformWallet()` is the configured fee wallet
- [ ] the graduation anchor reads back as **exactly 23.5 ETH**
- [ ] the hook is consistent between factory and `migrator.hook()`
- [ ] the locker has no withdraw path

## 2. Source verification — THERE IS NONE

**v1.1.0 ships with its contract source unpublished, by operator decision.**
Nothing below depends on verification, and nothing in the repo can perform it:
the plugin is uninstalled and unimported, the verifier config blocks are
removed rather than disabled, the `verify` task is overridden to throw before
it touches the network, the submitter is archived to `graveyard/superseded/`,
and `tools/no-verify-check.ts` fails if any of that comes back.

Do not submit source, metadata, build-info or standard-json to any verifier,
by any means, for any contract — proxies and libraries included.

- [ ] `make no-verify-check` exits 0
- [ ] nothing in this deploy's output mentions a verifier

### No proxy-linking step follows from this

Proxy↔implementation linking is an explorer feature that only means anything
once source is published. So the UUPS factory proxy, every curve and vault
beacon proxy, and every EIP-1167 token clone will read as unverified bytecode
in any explorer. **That is the intended appearance of this release.** It is not
a gap, and it is not a recurring operational task any more.

## 3. Live checks

- [ ] `factory.tokenCount()` reads 0 on a fresh deployment
- [ ] a launch quote works: `factory.creationFeeWei()` returns 0.00053 ETH
- [ ] the deployer's remaining balance is recorded

## 4. Cutover

- [ ] `ops/cutover-mainnet.sh` (Phase 7) — only after everything above
