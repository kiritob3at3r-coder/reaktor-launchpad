# test/integration — against a fork of mainnet

**Isolation is by FRESH DEPLOYMENT on a fork, never by state reset.**

## Why there is no snapshot/revert here

CO7 §8 originally specified `evm_snapshot` / `evm_revert` through the admin RPC.
That plan is deleted, for two independent reasons — either alone would be
enough.

**1. Policy.** CO8 removed the MirrorChain tier entirely. Integration tests run against a
Hardhat fork of production, where we have no privileged position on the real chain: no cheatcodes, no admin RPC, no snapshot, no
`setBalance`, no time manipulation, no impersonation. A test that isolates
itself with a cheatcode is rehearsing a capability that will not exist where it
matters.

**2. It did not work.** Measured 2026-09-15: `evm_revert` returned `true` while
leaving `anvil_setStorageAt` writes in place — a granted role survived a
"successful" revert. A cleanup mechanism that reports success without having
cleaned up is worse than none, because the assertion that should catch the
leftover passes.

## The model

- **Fresh contracts per run.** Every integration run deploys its own factory,
  timelock, beacons, locker, migrator and hook. Runs cannot collide because
  they share no state.
- **Fresh wallets per run.** Generated, then funded from the public faucet.
  Never a well-known key: those carry inherited mainnet EIP-7702 delegations
  and the faucet rejects them.
- **No teardown.** A fork is discarded when the test process exits, so there is
  nothing to clean up; a test that must clean up is a test that can fail to.
- **Salts and names include a run tag**, because anything recorded by hash —
  a timelock operation, a CREATE2 address — refuses a duplicate on the second
  run.

## The 48-hour consequence

Anything requiring the timelock waits the **real 48 hours**, scheduled and
executed as a mainnet operation would be. That is not something an integration
run can contain, so timelock behaviour is covered two ways instead:

- the **unit suite**, in hardhat's in-process EVM, where `evm_increaseTime` is
  legitimate and where these tests already live; and
- the **CO7 §5 rehearsal**, performed once against the deployed timelock on
  2026-09-15 and recorded in `CO7-REPORT.md`. It stands as evidence and is not
  to be repeated with admin tools.
