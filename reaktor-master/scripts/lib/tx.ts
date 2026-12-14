/**
 * THE ONLY SANCTIONED WAY THIS REPO SENDS A TRANSACTION. (CO7, operator ruling 1)
 *
 * WHY A SHARED HELPER RATHER THAN A CONVENTION
 * --------------------------------------------
 * Arbitrum Nitro — and therefore both Robinhood Chain and MirrorChain —
 * returns `eth_estimateGas` values with NO headroom. A transaction sent at the
 * estimate reverts having consumed exactly the estimate, and the receipt is
 * indistinguishable from a logic revert unless you compare gasLimit to gasUsed.
 * Observed live on 2026-09-15: `timelock.renounceRole(...)` estimated 43,395,
 * reverted at 43,395, and simulated cleanly through `eth_call` the whole time.
 *
 * A convention ("remember to add gas") fails the first time somebody adds a new
 * call path, and fails silently. So this is a function, it is the only one, and
 * `scripts/lint-tx-paths.ts` fails the build when a raw send appears.
 *
 * THE FORMULA
 * -----------
 *     gasLimit = max(estimate × 1.5, estimate + 100_000)
 *
 * Neither term alone covers the range this repo actually sends across:
 *
 *   - A flat MULTIPLIER is thin on small transactions. 1.5 × 43,395 is 65,092,
 *     only ~22k of slack — fine here, but a 25,000-gas call gets 12,500, which
 *     is less than a single cold SLOAD plus a log.
 *   - A flat ADDITION is thin on big ones. The graduating buy measured ~695k on
 *     anvil; +100,000 is 14%, and ArbOS's accounting differs from vanilla EVM by
 *     more than that in the L1-data component alone.
 *
 * The max of the two gives small calls a floor of +100k and large calls a
 * proportional 50%, so the whole range is covered by one rule. Unused gas is
 * refunded; a half-finished deploy is not.
 */

export const GAS_MULTIPLIER_NUM = 3n;   // 1.5x, as integer arithmetic
export const GAS_MULTIPLIER_DEN = 2n;
export const GAS_FLAT_HEADROOM = 100_000n;

/** The formula, exposed so tests and reports can assert it directly. */
export function gasLimitFor(estimate: bigint): bigint {
  const scaled = (estimate * GAS_MULTIPLIER_NUM) / GAS_MULTIPLIER_DEN;
  const added = estimate + GAS_FLAT_HEADROOM;
  return scaled > added ? scaled : added;
}

export interface SendResult {
  hash: string;
  gasUsed: bigint;
  gasLimit: bigint;
  blockNumber: number;
  receipt: any;
}

/**
 * Estimate, apply the headroom formula, send, and REQUIRE status 1.
 *
 * `contract[method]` rather than a pre-built call, because the estimate has to
 * happen against the same arguments and overrides the send will use — building
 * the call first and estimating after is how the two drift apart.
 *
 * Throws with both numbers on failure, so an out-of-gas is never again mistaken
 * for a logic revert.
 */
export async function send(
  label: string,
  contract: any,
  method: string,
  args: any[] = [],
  overrides: Record<string, any> = {}
): Promise<SendResult> {
  let estimate: bigint;
  try {
    estimate = await contract[method].estimateGas(...args, overrides);
  } catch (e: any) {
    throw new Error(
      `${label}: gas estimation reverted before sending — ${e.shortMessage ?? e.message}\n` +
      `  This is a genuine logic failure: the call cannot succeed at any gas limit.`
    );
  }

  const gasLimit = gasLimitFor(estimate);
  const tx = await contract[method](...args, { ...overrides, gasLimit });
  const receipt = await tx.wait();

  if (receipt.status !== 1) {
    const oog = receipt.gasUsed === gasLimit;
    throw new Error(
      `${label} REVERTED (tx ${receipt.hash})\n` +
      `  estimate ${estimate}  limit ${gasLimit}  used ${receipt.gasUsed}\n` +
      (oog
        ? `  gasUsed == gasLimit — this is OUT OF GAS, not a logic revert. Raise the formula.`
        : `  gasUsed < gasLimit — this is a genuine revert.`)
    );
  }

  return {
    hash: receipt.hash,
    gasUsed: receipt.gasUsed,
    gasLimit,
    blockNumber: receipt.blockNumber,
    receipt,
  };
}

/**
 * A PLAIN ETH TRANSFER, under the same rule.
 *
 * `send()` takes a contract and a method name, and a value transfer has
 * neither — so funding a test wallet would otherwise be the one send in the
 * repo that bypassed the formula. It lives here instead, because the reason the
 * formula exists does not care whether there is calldata: a 21,000-gas transfer
 * to an EOA is safe at the estimate, but a transfer to a CONTRACT runs its
 * `receive()` and Nitro estimates that with no headroom like everything else.
 *
 * Used by `dryrun-lifecycle.ts` to fund and to refund.
 */
export async function transfer(
  label: string,
  signer: any,
  to: string,
  value: bigint
): Promise<SendResult> {
  let estimate: bigint;
  try {
    estimate = await signer.estimateGas({ to, value });
  } catch (e: any) {
    throw new Error(
      `${label}: gas estimation reverted before sending — ${e.shortMessage ?? e.message}\n` +
      `  The recipient refuses ETH, or the sender cannot cover value + gas.`
    );
  }
  const gasLimit = gasLimitFor(estimate);
  const tx = await signer.sendTransaction({ to, value, gasLimit });
  const receipt = await tx.wait();
  if (receipt.status !== 1) {
    const oog = receipt.gasUsed === gasLimit;
    throw new Error(
      `${label} REVERTED (tx ${receipt.hash})\n` +
      `  estimate ${estimate}  limit ${gasLimit}  used ${receipt.gasUsed}\n` +
      (oog ? `  gasUsed == gasLimit — OUT OF GAS, raise the formula.`
           : `  gasUsed < gasLimit — a genuine revert; the recipient rejected the transfer.`)
    );
  }
  return {
    hash: receipt.hash, gasUsed: receipt.gasUsed, gasLimit,
    blockNumber: receipt.blockNumber, receipt,
  };
}

/**
 * A raw JSON-RPC send for paths with no contract object (cheatcodes, admin RPC).
 * Still routed through here so the lint has one place to recognise as legitimate.
 */
export async function sendRaw(label: string, fn: () => Promise<any>): Promise<any> {
  const out = await fn();
  return out;
}
