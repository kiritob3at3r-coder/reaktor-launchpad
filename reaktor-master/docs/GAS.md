# Gas on Robinhood Chain

Two rules. One applies to every transaction; the other overrides it for exactly
one case.

```
every transaction        gasLimit = max(estimate × 1.5, estimate + 100_000)
a buy that can graduate  gasLimit = 3_000_000   (flat pin, no estimate)
```

Both are implemented, not conventions: `scripts/lib/tx.ts` is the only
sanctioned send path and `scripts/lint-tx-paths.ts` fails the build if a
transaction bypasses it. The pin lives in `scripts/lib/buy.ts`.

---

## Why the general rule exists

Arbitrum Nitro — and therefore both Robinhood Chain and the retired MirrorChain
— returns `eth_estimateGas` values with **no headroom**. A transaction sent at
the estimate reverts having consumed exactly the estimate.

Measured 2026-09-15: `timelock.renounceRole(...)` estimated **43,395** and
reverted having used **43,395**. The same call simulated cleanly through
`eth_call` the whole time, which is what makes this easy to misdiagnose — the
contract is fine, the estimate is not.

The receipt is indistinguishable from a logic revert unless you compare
`gasUsed` to `gasLimit`. `send()` does that comparison and says which it was.

Neither term of the formula covers the range alone:

| estimate | ×1.5 | +100k | limit used | headroom |
|---|---|---|---|---|
| 21,000 | 31,500 | 121,000 | **121,000** | +100,000 |
| 43,395 | 65,092 | 143,395 | **143,395** | +100,000 |
| 200,000 | 300,000 | 300,000 | **300,000** | crossover |
| 695,441 | 1,043,161 | 795,441 | **1,043,161** | +347,720 |
| 3,000,000 | 4,500,000 | 3,100,000 | **4,500,000** | +1,500,000 |

A flat multiplier is thin on small calls; a flat addition is thin on large
ones. The max of both gives small calls a +100k floor and large calls a
proportional 50%.

---

## Why a graduating buy is different

### `MIGRATION_GAS_REQUIRED` is not a transaction limit

`contracts/ReaktorCurve.sol:258` — `MIGRATION_GAS_REQUIRED = 1_200_000`. The
guard is:

```solidity
uint256 gasAvailable = gasleft();            // inside _graduate()
if (gasAvailable < MIGRATION_GAS_REQUIRED) {
    _defer(DeferralReason.InsufficientGas, gasAvailable);
    return;
}
```

It is a floor on `gasleft()` **inside** `_graduate`, reached only after the buy
has already done its own work. So the limit a caller must supply is strictly
larger than the constant.

### The measured numbers

From `gas-guard-mirror-63999279.json` and `lifecycle-mirror-63999626.json`:

```
buy consumed before the guard      ~296,540    (900,000 limit -> gasAvailable 603,460)
MIGRATION_GAS_REQUIRED              1,200,000
tx limit needed to migrate atomically  ~1,496,540
gas the atomic path actually burns       875,369
migration portion alone (standalone retry) 733,989
```

**A graduating buy must carry ~1,496,540 to consume ~875,369.** The general
rule, on the observed estimate of ~1,050,442, yields 1,575,663 — clearing the
threshold by **79,123, about 5%**. That is not enough margin to depend on: had
the estimator returned ~950,000, the limit would be 1,425,000 and the migration
would have deferred.

### On Robinhood the margin is not even stable

Robinhood Chain is Arbitrum Orbit. **The L1 data-posting component is taken out
of the transaction's gas limit before execution begins**, so the `gasleft()`
the guard observes is reduced by an amount that varies with L1 gas prices. A
margin that holds at one L1 fee level can disappear at another, with no change
on our side.

This is why the threshold above is labelled *measured locally* and why Phase 5
reports it as **not measured on the real chain**: the production RPC does not
expose `debug_traceTransaction`, so `gasleft()` at the guard cannot be read
directly there.

### Therefore: the pin

A buy that can cross graduation gets a flat **3,000,000** and no estimate at
all. Estimating a graduating buy returns a figure describing the atomic path —
precisely the number that is unsafe to scale.

3M against an ~875k actual is roughly 3.4×. Unused gas is refunded; a deferred
graduation is not free. The frontend has carried this pin since CO4
(`frontend/src/pages/Token.tsx`, `crossesGraduation ? { gas: 3_000_000n } : {}`),
and `scripts/lib/buy.ts` now matches it.

### Crossing detection

`crossesGraduation()` mirrors the frontend: quote the buy, read
`curveSupply() - tokensSold()`, and compare. It returns `null` when it cannot
tell — a reverting quote, an RPC hiccup — and **`null` pins anyway**. An
unnecessary pin costs nothing; a missing one costs a deferral.

---

## Deferral is safe, and that is the point

If the guard does fire, the **buy still succeeds**. The curve flips
`migrationPending`, and `migrate()` is callable by anyone — the sweep bot does
it on its next pass. Proven both ways on 2026-09-16:

```
limit 900,000  -> buy OK (285,160 used), migration DEFERRED, gasAvailable 603,460
retry          -> migration completed, 733,989 used
limit 1,575,663 -> migration ATOMIC, 875,369 used
```

The guard exists so the contract never starts work it cannot finish. Before
CO7's ruling G-1 the constant was 900,000 while the work needed up to 909,569 —
it permitted exactly the half-finished migration it was meant to prevent.

---

## Before production

Re-measure on real Robinhood during the dry run and confirm
`MIGRATION_GAS_REQUIRED` still covers the migration with margin. The pre-guard
cost is ArbOS-dependent and has changed every time the chain did:

```
anvil (vanilla EVM)   695,441
MirrorChain (ArbOS)   875,369 – 909,569
Robinhood mainnet     not yet measured
```

See `MAINNET-DRY-RUN.md` §1.
