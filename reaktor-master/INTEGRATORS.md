# Integrating with Reaktor

For anyone reading Reaktor's events or calling its contracts. Written because
two things in this system will mislead you if you assume the obvious.

---

## 1. `Bought.ethIn` is the amount CHARGED, not `msg.value`

```solidity
event Bought(address indexed buyer, uint256 ethIn, uint256 fee, uint256 tokensOut);
```

On exactly one trade per token — the buy that fills the curve and triggers
graduation — the spend is **capped** to what the curve had left, and the
remainder is **refunded to the buyer in the same transaction**. On that trade:

```
ethIn  <  msg.value
```

**Summing `ethIn` gives you what a wallet actually spent.** That is correct, and
it is what you want. Summing transaction `value` does not: it counts ETH that
came straight back.

Reaktorscan derives its ETH flow display from these events for this reason. A
graduating buy shows three movements — net into the curve, fee to the vault,
and the refund — and only the first two are spend.

If you need the gross amount sent, read the transaction's `value` directly and
be explicit that it includes a refund. Do not mix the two sources in one sum.

`fee` is taken **out of** `ethIn`, not added to it. So:

```
net into the curve = ethIn - fee
```

---

## 2. The trading fee is per token, and it is in the factory

There is no global fee. Each token's rate is fixed at creation, between 0 and
150 bps, and **there is no setter anywhere in the system**.

```solidity
factory.tradeFeePipsFor(token)   // pips: 1e6 denominator. 10_000 pips = 1%
curve.tradeFeeBps()              // the same value in bps, for humans
factory.feeConfigFor(token)      // (vault, feePips) in one call
```

**Rates are in pips (1e6). The SPLIT of a collected fee is in bps (1e4).**
These are different denominators on purpose — the 0.75 bps platform floor a
0%-fee token pays is not representable in bps at all. Never multiply a pip value
by a bps value; convert to a fraction first.

A 0%-fee token still pays a **0.75 bps floor on curve trades only**, routed
100% to the platform. After graduation it trades at a true 0%.

---

## 3. Token states — check `migrationPending` BEFORE `graduated`

A token in the middle state has **both flags true**:

| state | `graduated` | `migrationPending` | tradeable |
|---|---|---|---|
| on the curve | false | false | yes, via `curve.buy` / `curve.sell` |
| graduating | **true** | **true** | **no** — curve is empty, pool not seeded |
| live pool | true | false | yes, via Uniswap v4 |

Testing `graduated` first reports a token with no liquidity as a live pool, and
sends a swap at a pool that does not exist yet. This is a real bug that shipped
in Reaktor's own UI before it was caught.

The middle state is normally skipped entirely — migration is atomic inside the
graduating buy — and when it does occur it self-heals within one sweep.

---

## 4. Slippage

`buy(minTokensOut)` and `sell(tokenAmount, minEthOut)`. Zero disables the check.

**On the graduating buy the bound is PRICE-based, not amount-based.** Because
that buy is capped and refunded, the contract holds you to the price you implied
rather than the amount you named:

```
spend / tokensOut  <=  msg.value / minTokensOut
```

On every other buy `spend == msg.value` and this reduces to plain
`tokensOut >= minTokensOut`. You do not need to special-case anything: size
`minTokensOut` against your full `msg.value` as normal and a fairly-priced
capped fill will not revert.

Distinct errors: `SlippageBuy(tokensOut, minRequired)` and
`SlippageSell(ethOut, minRequired)`.

---

## 5. Positions are minted only by buys from a liquidity venue

Tokens received by ordinary transfer carry **no** position, no dividends and no
NFT. A position is minted only when tokens leave the curve or the v4
PoolManager. This is deliberate — it is what stops rank being moved between
wallets — and it means a wallet's token balance tells you nothing about its
dividend entitlement.

```solidity
vault.pendingOf(holder)      // claimable wei, right now
vault.pointsOf(holder)       // rank weight in the current frame
vault.decayRatioOf(holder)   // WAD-scaled, floored at 0.05e18
```

`pendingOf` returns **0 for a dead position** (one that has decayed past the 1%
threshold), because that position forfeits on its next touch. It is not a bug.

---

## 6. Gas: the graduating buy is not a normal buy

It also seeds and locks the Uniswap v4 pool — roughly **695k gas** on top of the
~300k the trade itself costs. Wallet estimation of an ordinary buy lands far
short.

If your buy might fill the curve, send an explicit gas limit of **3,000,000**.
The contract will refuse to start a migration it cannot finish and defers
cleanly instead (`GraduationDeferred` with reason `InsufficientGas`), so nothing
strands — but a deferral is still a worse outcome than carrying enough gas.

`curve.migrate()` is permissionless. Anyone can complete a deferred graduation.

---

## 7. Reading supply

```solidity
token.totalSupply()        // LIVE. Use this.
token.TOTAL_SUPPLY()       // the 1e27 nominal constant
```

Migration burns the LP-reserve dust, so a graduated token's live supply is
slightly below the constant. Use `totalSupply()` for FDV.

---

## 8. Events worth indexing

| contract | event | why |
|---|---|---|
| factory | `TokenCreated` | the only way to discover a token |
| curve | `Bought` / `Sold` | trades. See §1 about `ethIn` |
| curve | `Graduated` | liquidity is live |
| curve | `GraduationDeferred(token, reason, gasAvailable)` | the middle state, with a reason |
| vault | `FeeRouted(fee, volume, toPlatform, toCreator, toHolders)` | the split, already computed |
| vault | `Claimed` | a holder took their dividends |
| vault | `CreatorFeeLowered` | the creator permanently gave up share |
| hook | `SwapFeeSkimmed` | post-graduation fees |

`FeeRouted.volume` drives rank dilution and is emitted **even when the fee is
zero**, because dilution is a function of volume, not revenue.
