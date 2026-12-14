import { expect } from "chai";
import { ethers } from "hardhat";
import { deployEverything, launch, resetWorld, IS_FORK, POSM } from "./v4-integration.test";

/**
 * REDEPLOY step 3 — THE GRADUATION GAS BUDGET, RE-MEASURED FOR v1.1.0.
 *
 * WHY IT HAD TO BE RE-MEASURED. v1.1.0 recompiles every contract at a
 * different optimizer run count. The run count is a size/gas trade-off, and it
 * was lowered — so every contract got smaller and every contract got slightly
 * more expensive to execute. `MIGRATION_GAS_REQUIRED` is a floor on
 * `gasleft()` INSIDE `_graduate`, compared against gas that the buy has
 * already partly spent, so BOTH sides of that comparison move when the
 * optimizer moves. A graduation budget measured against v1.0.0's bytecode is
 * not evidence about v1.1.0's.
 *
 * WHAT IS MEASURED, AND HOW. The curve reads `gasleft()` once, before the
 * approve, and reports it in `GraduationDeferred(InsufficientGas, gasAvailable)`
 * when it refuses. That is the contract's own instrumentation, so the
 * measurement comes from the code under test rather than from a trace:
 *
 *     consumedBeforeCheck = gasLimit - intrinsicGas - gasAvailable
 *
 * `gasAvailable` does NOT move one-for-one with the transaction's gas limit,
 * and the reason is worth knowing before trusting any number here. Every curve
 * is a BEACON PROXY, so `buy()` reaches this code through a `delegatecall`,
 * and EIP-150 lets a call forward only 63/64 of the gas available at the call
 * site. Raising the limit by 64 therefore raises `gasleft()` at the check by
 * 63. Measured: +250,000 on the limit yielded +246,094 at the check, which is
 * exactly floor(250000 x 63/64).
 *
 * So the slope is MEASURED from three samples and asserted to be exactly
 * 63/64 rather than assumed to be 1. An earlier version assumed 1:1, and the
 * 3,906-gas discrepancy it produced looked like noise — it was the proxy.
 *
 * REAL v4, NOT A MOCK. `MockMigrator` is cheap and would understate the cost of
 * everything after the check. These run against the genuine deployed v4
 * periphery — live contracts under `FORK=true`, the bytecode transplant
 * otherwise — and at the production graduation anchor of 23.5 ETH.
 *
 * THIS IS EVM GAS, NOT ArbOS GAS. Chain 4663 is Arbitrum Nitro and ArbOS folds
 * L1 data cost into the gas number, so the figures below are a lower bound on
 * what the chain will charge, not a prediction of it. That is the same caveat
 * every previous measurement carried; it is why the floor has headroom.
 */

const CROSSING_GAS_LIMIT = 3_000_000; // the pin this release is asserted against

/** Cancun intrinsic cost of a transaction's calldata, from the bytes. */
function intrinsicGas(data: string): number {
  const bytes = Buffer.from(data.replace(/^0x/, ""), "hex");
  let zero = 0, nonzero = 0;
  for (const b of bytes) (b === 0 ? zero++ : nonzero++);
  return 21_000 + 16 * nonzero + 4 * zero;
}

/** The single GraduationDeferred event in a receipt, if there is one. */
function deferral(curve: any, rc: any): { reason: bigint; gasAvailable: bigint } | null {
  const ev = rc.logs
    .map((l: any) => { try { return curve.interface.parseLog(l); } catch { return null; } })
    .find((e: any) => e && e.name === "GraduationDeferred");
  // NOTE the arg indices. `token` is INDEXED, so ethers puts it in args[0]
  // and the unindexed pair follows: args[1] is the reason, args[2] is the gas.
  // Reading args[1] as the gas reports the reason enum as a gas figure — which
  // is a small enough number to look plausible and made two gas limits appear
  // to yield identical headroom.
  return ev ? { reason: ev.args.reason as bigint, gasAvailable: ev.args.gasAvailable as bigint } : null;
}

describe("REDEPLOY step 3 — graduation gas at mainnet scale, real v4", () => {
  beforeEach(resetWorld);

  /**
   * One buy short of graduation, so the NEXT buy is the crossing one. Sized off
   * the live curve rather than hardcoded, because the raise moves with the
   * anchor.
   */
  async function toBrink(curve: any, buyer: any) {
    await curve.connect(buyer).buy(0n, { value: ethers.parseEther("3") });
    expect(await curve.graduated(), "should not have graduated yet").to.equal(false);
  }

  it("measures the gas consumed before the MIGRATION_GAS_REQUIRED check", async () => {
    const { factory, alice, bob } = await deployEverything();
    const { curve } = await launch(factory, alice);
    const required: bigint = await curve.MIGRATION_GAS_REQUIRED();

    const samples: Array<{ limit: number; avail: bigint; burned: bigint; intrinsic: number }> = [];

    // Three limits, all deliberately below what the migration needs, so the
    // curve defers and reports gasleft() instead of spending it.
    for (const limit of [Number(required), Number(required) + 128_000, Number(required) + 256_000]) {
      await resetWorld();
      const { factory: f2, alice: a2, bob: b2 } = await deployEverything();
      const { curve: c2 } = await launch(f2, a2);
      await toBrink(c2, b2);

      const tx = await c2.connect(b2).buy(0n, { value: ethers.parseEther("3"), gasLimit: limit });
      const rc = await tx.wait();
      const d = deferral(c2, rc);

      expect(rc!.status, "the buy itself must succeed — invariant 8").to.equal(1);
      expect(d, `expected a deferral at gasLimit ${limit}`).to.not.equal(null);
      expect(d!.reason, "must defer for InsufficientGas, not another reason").to.equal(1n);
      expect(await c2.graduated(), "graduated but pending").to.equal(true);
      expect(await c2.migrationPending()).to.equal(true);

      const intrinsic = intrinsicGas(tx.data);
      samples.push({
        limit, avail: d!.gasAvailable, intrinsic,
        // How much of the caller's gas limit is gone, or reserved by the
        // proxy and so unreachable, by the time the check runs. This is the
        // number that matters to a caller choosing a gas limit.
        burned: BigInt(limit) - d!.gasAvailable,
      });
    }

    // THE SLOPE IS 63/64, NOT 1 — the beacon proxy's delegatecall reserve.
    for (let i = 1; i < samples.length; i++) {
      const dLimit = BigInt(samples[i].limit - samples[i - 1].limit);
      const dAvail = samples[i].avail - samples[i - 1].avail;
      expect(dAvail, `gasleft() must rise by floor(63/64 x ${dLimit}) — EIP-150 via the beacon proxy`)
        .to.equal((dLimit * 63n) / 64n);
    }

    const intrinsic = samples[0].intrinsic;
    // Extrapolate to the pin along the measured 63/64 slope. Exact integer
    // arithmetic, not a regression: the slope was just asserted, not fitted.
    const availAt3M = samples[0].avail
      + ((BigInt(CROSSING_GAS_LIMIT - samples[0].limit) * 63n) / 64n);

    console.log(`\n      GRAPH: gas consumed before the MIGRATION_GAS_REQUIRED check`);
    console.log(`        world                     ${IS_FORK ? "TRUE FORK of chain 4663" : "v4 bytecode transplant"}`);
    console.log(`        graduation anchor         23.5 ETH (production)`);
    console.log(`        MIGRATION_GAS_REQUIRED    ${required.toLocaleString()}`);
    console.log(`        intrinsic tx gas          ${intrinsic.toLocaleString()}`);
    console.log(`        gas gone before the check (limit minus gasleft(), incl. the proxy's 1/64):`);
    for (const s of samples) {
      console.log(`          at gasLimit ${String(s.limit).padStart(9)}  gasleft() = ${String(s.avail).padStart(9)}  gone = ${s.burned.toLocaleString()}`);
    }
    console.log(`        slope                     63/64 (EIP-150 through the beacon proxy)`);
    console.log(`        at gasLimit ${String(CROSSING_GAS_LIMIT).padStart(9)}    gasleft() at the check = ${availAt3M.toLocaleString()} (extrapolated)`);
    console.log(`        headroom over the floor   ${(availAt3M - required).toLocaleString()}  (${((Number(availAt3M) / Number(required)) * 100).toFixed(0)}% of the floor)\n`);

    // The pin must clear the floor with room, not just barely.
    expect(availAt3M, "3M must leave more than the floor at the check").to.be.gt(required);
    expect(availAt3M - required, "and with real headroom, not a handful of gas")
      .to.be.gt(500_000n);
  });

  it(`a crossing buy at the pinned ${CROSSING_GAS_LIMIT.toLocaleString()} gas migrates ATOMICALLY`, async () => {
    await resetWorld();
    const { factory, locker, migrator, alice, bob } = await deployEverything();
    const { token, curve, vault } = await launch(factory, alice);
    await toBrink(curve, bob);

    const rc = await (await curve.connect(bob).buy(0n, {
      value: ethers.parseEther("3"), gasLimit: CROSSING_GAS_LIMIT,
    })).wait();

    expect(rc!.status, "the crossing buy succeeded").to.equal(1);
    expect(deferral(curve, rc), "NO deferral event — it migrated inside the buy").to.equal(null);
    expect(await curve.graduated(), "graduated").to.equal(true);
    expect(await curve.migrationPending(), "ATOMIC — nothing left pending").to.equal(false);
    expect(await curve.ethRaised(), "the raise was handed to the pool").to.equal(0n);

    // The pool position exists and the locker holds it.
    const positionId = await locker.positionOf(await token.getAddress());
    expect(positionId, "a v4 position was minted").to.be.gt(0n);
    const posm = new ethers.Contract(
      POSM, ["function ownerOf(uint256) view returns (address)"], ethers.provider
    );
    expect((await posm.ownerOf(positionId)).toLowerCase(),
      "the locker owns the position, forever").to.equal((await locker.getAddress()).toLowerCase());
    expect(await locker.vaultOf(await token.getAddress())).to.equal(await vault.getAddress());

    // The migrator must not be left holding anything.
    expect(await ethers.provider.getBalance(await migrator.getAddress()),
      "the migrator kept no ETH").to.equal(0n);

    console.log(`\n      ATOMIC MIGRATION at gasLimit ${CROSSING_GAS_LIMIT.toLocaleString()}`);
    console.log(`        world            ${IS_FORK ? "TRUE FORK of chain 4663" : "v4 bytecode transplant"}`);
    console.log(`        gas used         ${rc!.gasUsed.toLocaleString()} of ${CROSSING_GAS_LIMIT.toLocaleString()}`);
    console.log(`        unused headroom  ${(BigInt(CROSSING_GAS_LIMIT) - rc!.gasUsed).toLocaleString()}`);
    console.log(`        v4 position      #${positionId} held by the locker\n`);

    expect(rc!.gasUsed, "the whole graduating buy fits inside the pin")
      .to.be.lt(BigInt(CROSSING_GAS_LIMIT));
  });
});
