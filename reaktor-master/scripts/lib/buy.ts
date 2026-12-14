import { ethers } from "ethers";
import { send, SendResult } from "./tx";

/**
 * Buying on the curve, with the graduation gas pin. (CO8 §3.1, review item M-1)
 *
 * WHY A BUY NEEDS SPECIAL HANDLING AT ALL
 * ---------------------------------------
 * `MIGRATION_GAS_REQUIRED` is a floor on `gasleft()` INSIDE `_graduate`, not a
 * transaction limit. By the time the check runs the buy has already spent gas,
 * so the limit a caller must supply is strictly larger than the constant.
 *
 * Measured locally: the buy consumes ~296,540 before the guard, so with the
 * floor at 1,200,000 a graduating buy needs ~1,496,540 to migrate atomically —
 * while only burning ~875,369. The standard gas rule,
 * `max(est × 1.5, est + 100k)`, clears that by about 5% on the observed
 * estimate, which is too thin to rely on.
 *
 * ON ROBINHOOD IT IS WORSE THAN THIN. Arbitrum Orbit deducts the L1
 * data-posting component from the transaction's gas limit BEFORE execution
 * begins, so the `gasleft()` the guard sees is reduced by an amount that moves
 * with L1 fees. A margin that holds at one L1 gas price can vanish at another.
 *
 * So a buy that can cross graduation does not get a computed limit at all. It
 * gets a flat 3,000,000 — the same pin the frontend has carried since CO4. See
 * docs/GAS.md.
 */
export const GRADUATION_GAS_PIN = 3_000_000n;

export interface BuyOpts {
  /** Slippage floor in token-wei. 0 disables the check. */
  minTokensOut?: bigint;
  /** Skip the crossing probe and pin unconditionally. */
  forcePin?: boolean;
  /**
   * SEND THIS EXACT GAS LIMIT, overriding both the formula and the 3M pin.
   *
   * There is exactly one legitimate use and it is a deliberately UNDER-gassed
   * buy: CO8 §5 Token B step 3 requires the crossing buy to carry
   * `gas: 1_200_000` so the `MIGRATION_GAS_REQUIRED` guard defers instead of
   * migrating. That is the behaviour under test, so it has to be expressible —
   * and it has to be expressible HERE rather than as a raw `curve.buy(...)` in
   * the lifecycle script, which is precisely the bypass `lint-tx-paths.ts`
   * exists to prevent.
   *
   * Never use this to "save gas" on an ordinary buy. Unused gas is refunded.
   */
  gasLimitOverride?: bigint;
}

/**
 * Does this buy empty the curve?
 *
 * Mirrors the frontend's `crossesGraduation`: quote the buy, read the curve's
 * unsold stock, and compare. A quote at or above the remainder means this buy
 * triggers `_graduate()` in the same transaction.
 *
 * Returns `null` when it cannot be determined — an already-graduated curve, a
 * reverting quote, an RPC hiccup. The caller treats `null` as "pin anyway",
 * because the cost of an unnecessary pin is nothing (unused gas is refunded)
 * and the cost of a missing one is a deferred graduation.
 */
export async function crossesGraduation(
  curve: ethers.Contract,
  spendWei: bigint,
  tradeFeePips: bigint
): Promise<boolean | null> {
  try {
    if (await curve.graduated()) return false;
    const net = (spendWei * (1_000_000n - tradeFeePips)) / 1_000_000n;
    const [out, supply, sold] = await Promise.all([
      curve.quoteBuy(net) as Promise<bigint>,
      curve.curveSupply() as Promise<bigint>,
      curve.tokensSold() as Promise<bigint>,
    ]);
    const remaining = supply - sold;
    if (remaining <= 0n) return true;
    return out >= remaining;
  } catch {
    return null;
  }
}

/**
 * Send a buy, pinning gas when it can cross graduation.
 *
 * Non-crossing buys go through `send()` and get the standard rule. Crossing —
 * or indeterminate — buys get the flat pin, and bypass `send()`'s estimate
 * deliberately: estimating a graduating buy returns a figure that reflects the
 * atomic path, which is precisely the number that is not safe to scale.
 */
export async function buy(
  label: string,
  curve: ethers.Contract,
  spendWei: bigint,
  tradeFeePips: bigint,
  opts: BuyOpts = {}
): Promise<SendResult & { pinned: boolean; crossing: boolean | null }> {
  const minOut = opts.minTokensOut ?? 0n;
  const crossing = opts.forcePin || opts.gasLimitOverride
    ? true
    : await crossesGraduation(curve, spendWei, tradeFeePips);
  const pin = opts.forcePin || !!opts.gasLimitOverride || crossing === true || crossing === null;

  if (!pin) {
    const r = await send(label, curve, "buy", [minOut], { value: spendWei });
    return { ...r, pinned: false, crossing };
  }

  const gasLimit = opts.gasLimitOverride ?? GRADUATION_GAS_PIN;
  const tx = await curve.buy(minOut, { value: spendWei, gasLimit });
  const receipt = await tx.wait();
  if (receipt.status !== 1) {
    const oog = receipt.gasUsed === gasLimit;
    throw new Error(
      `${label} REVERTED (tx ${receipt.hash})\n` +
      `  pinned limit ${gasLimit}  used ${receipt.gasUsed}\n` +
      (oog ? `  gasUsed == limit — OUT OF GAS at the pinned limit. Raise it and re-measure.`
           : `  gasUsed < limit — a genuine revert, not gas.`)
    );
  }
  return {
    hash: receipt.hash,
    gasUsed: receipt.gasUsed,
    gasLimit,
    blockNumber: receipt.blockNumber,
    receipt,
    pinned: true,
    crossing,
  };
}
