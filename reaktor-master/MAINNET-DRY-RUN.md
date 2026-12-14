# Mainnet dry run — required steps before the production deploy

Robinhood Chain (4663), the real one. Every item here exists because a
rehearsal on MirrorChain either **found a problem** or **could not cover the
step at all**.

Nothing in this list is optional, and two of them cannot be done anywhere but
on the real chain.

---

## 1. Re-measure migration gas, and confirm the constant covers it

**Why this is first:** `MIGRATION_GAS_REQUIRED` has now been wrong twice, in
the dangerous direction, for the same reason both times — it was measured
somewhere that meters gas differently from where it runs.

| measured on | full graduation |
|---|---|
| anvil (vanilla EVM) | 695,441 |
| MirrorChain (ArbOS) | 875,369 – 909,569 |
| **Robinhood mainnet** | **not yet measured** |

The constant was 900,000, which one MirrorChain run **exceeded**. It is now
`1_200_000` (CO7 ruling G-1) and both branches of the guard are proven on the
mirror — a short-gas graduating buy defers cleanly and stays permissionlessly
retryable, a normal one migrates atomically.

MirrorChain is a fork of Robinhood and runs the same ArbOS, so the numbers
should carry. **Should is not measured.** During the dry run:

```bash
DEPLOY_ENV=mainnet npx ts-node -r dotenv/config scripts/32-mirror-lifecycle.ts
DEPLOY_ENV=mainnet npx ts-node -r dotenv/config scripts/34-mirror-gas-guard.ts
```

Confirm `MIGRATION_GAS_REQUIRED` still exceeds the worst observed graduation by
a comfortable margin. If it does not, raise it and redeploy **before**
production — it is a compiled-in constant, so after launch it is a beacon
upgrade behind a 48-hour timelock.

## 2. Rehearse source verification against the real Blockscout

**This could not be rehearsed on MirrorChain at all** (CO7 ruling G-2). The
mirror's Etherscan-compatible `verifysourcecode`:

- reads parameters from the **query string only** — a 582 KB standard-json-input
  (934 KB url-encoded) cannot fit in a URL, against a typical 8–64 KB cap; and
- **has no solc 0.8.26** — an accepted submission returned
  `Fail - Compiler version not found: v0.8.26`.

Either blocker alone is fatal, so the mirror is not a stand-in for this step.

Separately, the production Blockscout API sits behind a Cloudflare challenge:
the UI returns 200 while `/api` returns **403 even with a browser User-Agent**.
`hardhat verify` will fail against it as things stand.

**Lead-time item — start before the dry run, not during it.** Obtain an API key
or a WAF allowlist from the chain team. Unverified contracts on a launchpad is a
trust problem on day one.

Then, on the dry run, verify every contract and confirm each renders:

```
ReaktorFactory (implementation)   ReaktorTimelock   ReaktorLocker
ReaktorMigrator                   ReaktorHook       ReaktorCurve / ReaktorVault / ReaktorToken (implementations)
```

## 3. Ownership and governance — check the end state, not the script

The mainnet deploy path had **three blocking bugs** that only surfaced on its
first real execution (CO7 §5, B-2/B-3/B-4). All are fixed, but the lesson is
that this path had never run outside anvil. Verify on chain after deploying:

```
timelock getMinDelay()                    == 172800   (48h)
DEFAULT_ADMIN_ROLE member count           == 1
  and the sole member                     == the timelock itself
deployer hasRole(DEFAULT_ADMIN_ROLE)      == false
deployer hasRole(PROPOSER_ROLE)           == false
PLATFORM_OWNER_ADDRESS is proposer        == true
PLATFORM_OWNER_ADDRESS is executor        == true
factory.owner()                           == the timelock
factory.peripheryConsistent()             == true
```

## 4. Decide the owner/wallet split

`PLATFORM_OWNER_ADDRESS == PLATFORM_WALLET_ADDRESS` today — the governance owner
and the fee recipient are the same EOA. Valid, and it is what deployed to the
mirror. Before mainnet, decide deliberately: the owner drives every timelock
proposal, the wallet accumulates fees, and there is a real argument for a
multisig owner distinct from the payout address.

## 5. Confirm the economic constants banner reads correctly

The deploy prints every effective constant and **refuses to run when an .env
override differs from the script default** unless `CONFIRM_OVERRIDES=1`. This
exists because a stale `CREATION_FEE_WEI` silently shipped 0.00025 ETH — the
pre-repeg figure — into a deployment nobody inspected until afterwards.

Read the banner. Do not pass `CONFIRM_OVERRIDES=1` reflexively.

```
creation fee        530000000000000        wei (0.00053 ETH)
graduation anchor   23500000000000000000   wei FDV
virtual ETH         1603876603876603877
virtual tokens      1070270270270270270270270270
```

## 6. The deployment namespace guard

`deployments/4663.json` is reserved and must stay absent until this deploy
writes it. The write gate refuses the mainnet slot unless the RPC host is
exactly `robin.nexus-aio.com`, and refuses a mainnet record in the mirror slot.
Both directions are proven, including a lookalike host
(`robin.nexus-aio.com.evil.io`) that a suffix check would have allowed.

## 7. Gas policy applies to the dry run too

Every transaction goes through `scripts/lib/tx.ts`:

```
gasLimit = max(estimate × 1.5, estimate + 100_000)
```

Nitro's `eth_estimateGas` returns **no headroom** — a transaction sent at the
estimate reverts having consumed exactly the estimate, and the receipt is
indistinguishable from a logic revert unless `gasUsed` is compared to
`gasLimit`. `make test` fails the build if a transaction path bypasses the
helper.

## 8. A funded deployer that is not a well-known key

Generate fresh (`scripts/00-generate-deployer.ts`). Well-known accounts carry
inherited mainnet EIP-7702 delegations; on the mirror the faucet rejects them
outright, and on mainnet their keys are simply public.
