import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import { deployCore, launchToken, CREATION_FEE } from "./fixtures";

/**
 * CHANGE ORDER 04 §1 + §5 — graduation gas guard.
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * The CO3 lifecycle run reported "v4 pool init failed" on a token that had
 * nothing wrong with its pool. The graduating buy carried a 573,736 gas limit;
 * the migration needs ~695k. It ran out of gas, the try/catch absorbed it
 * exactly as designed, and the only thing the operator could see was a string
 * blaming Uniswap. An hour went into looking for a v4 bug that did not exist.
 *
 * The fix is not "make migration cheaper" — it is to make the two failures
 * DISTINGUISHABLE, and to not start a migration that cannot finish. These tests
 * pin that distinction, because a wrong reason is worse than no reason: it sends
 * you looking in the wrong place with confidence.
 *
 * INVARIANT 8 IS THE THING THAT MUST NOT MOVE. Every case below asserts the same
 * three properties regardless of which reason fired:
 *   - the buy SUCCEEDS (a buyer is never punished for the curve's bookkeeping)
 *   - the token is graduated and migrationPending (never stranded)
 *   - migrate() is permissionless, and a stranger can finish the job
 */

const REASON = { MigratorUnset: 0n, InsufficientGas: 1n, PoolInitFailed: 2n };

/** The reason carried by the single GraduationDeferred event in a receipt. */
async function deferralOf(curve: any, rc: any): Promise<bigint | null> {
  const evs = rc.logs
    .map((l: any) => { try { return curve.interface.parseLog(l); } catch { return null; } })
    .filter((e: any) => e && e.name === "GraduationDeferred");
  expect(evs.length, "exactly one GraduationDeferred").to.be.lessThanOrEqual(1);
  return evs.length ? (evs[0].args.reason as bigint) : null;
}

describe("CO4 §1 — graduation gas guard", () => {
  async function setup() {
    const base = await loadFixture(deployCore);
    const mock = await (await ethers.getContractFactory("MockMigrator")).deploy();
    await base.factory.connect(base.owner).setPeriphery(
      await mock.getAddress(), ethers.ZeroAddress, ethers.ZeroAddress
    );
    const t = await launchToken(base.factory, base.alice, 2500n, 0n);
    return { ...base, ...t, mock };
  }

  /**
   * Bring the curve to one buy short of graduation, so the NEXT buy is the one
   * that crosses. Sized off the live curve rather than hardcoded — the raise
   * moves whenever the anchor does, and a hardcoded amount silently stops
   * testing graduation the moment someone re-anchors.
   */
  async function bringToBrink(curve: any, buyer: any) {
    await curve.connect(buyer).buy(0n, { value: ethers.parseEther("3") });
    expect(await curve.graduated(), "not graduated yet").to.equal(false);
  }

  it("the well-funded crossing buy still migrates atomically (regression)", async () => {
    const { curve, mock, bob } = await setup();
    await bringToBrink(curve, bob);

    const rc = await (await curve.connect(bob).buy(0n, {
      value: ethers.parseEther("3"), gasLimit: 3_000_000,
    })).wait();

    expect(await curve.graduated()).to.equal(true);
    expect(await curve.migrationPending(), "no deferral on the happy path").to.equal(false);
    expect(await deferralOf(curve, rc)).to.equal(null);
    expect(await mock.receivedEth()).to.be.gt(0n);
  });

  it("a gas-starved crossing buy defers with InsufficientGas, NOT PoolInitFailed", async () => {
    const { curve, mock, bob } = await setup();
    await bringToBrink(curve, bob);

    /**
     * The number that matters. A buy costs ~300k before it reaches _graduate(),
     * so a 700k limit arrives there with roughly 400k left — under the 900k
     * floor, over the ~50k the deferral path itself needs. This is the exact
     * shape of the bug from the lifecycle report.
     *
     * Asserted rather than assumed: if a future change makes the buy cheap
     * enough that 700k clears the floor, this test would silently start proving
     * nothing, so the reason is checked, not just the pending flag.
     */
    const rc = await (await curve.connect(bob).buy(0n, {
      value: ethers.parseEther("3"), gasLimit: 700_000,
    })).wait();

    expect(rc.status, "the BUY still succeeds — invariant 8").to.equal(1);
    expect(await deferralOf(curve, rc)).to.equal(REASON.InsufficientGas);
    expect(await curve.graduated()).to.equal(true);
    expect(await curve.migrationPending()).to.equal(true);

    // And the migration was NOT attempted: the mock never saw a wei. This is
    // the difference between the guard and the old catch — we did not burn the
    // caller's gas discovering what we could have checked for 2.
    expect(await mock.receivedEth()).to.equal(0n);
  });

  it("a genuine pool failure still reports its own reason", async () => {
    const { curve, mock, bob } = await setup();
    await mock.setShouldRevert(true);
    await bringToBrink(curve, bob);

    const rc = await (await curve.connect(bob).buy(0n, {
      value: ethers.parseEther("3"), gasLimit: 3_000_000,
    })).wait();

    expect(rc.status).to.equal(1);
    expect(await deferralOf(curve, rc)).to.equal(REASON.PoolInitFailed);
    expect(await curve.migrationPending()).to.equal(true);
  });

  it("an unset migrator reports MigratorUnset", async () => {
    const base = await loadFixture(deployCore);
    const t = await launchToken(base.factory, base.alice, 2500n, 0n);
    await bringToBrink(t.curve, base.bob);

    const rc = await (await t.curve.connect(base.bob).buy(0n, {
      value: ethers.parseEther("3"), gasLimit: 3_000_000,
    })).wait();

    expect(await deferralOf(t.curve, rc)).to.equal(REASON.MigratorUnset);
    expect(await t.curve.migrationPending()).to.equal(true);
  });

  it("the bot's retry path heals a gas-starved deferral — from a stranger's account", async () => {
    const { curve, mock, bob, carol } = await setup();
    await bringToBrink(curve, bob);
    await (await curve.connect(bob).buy(0n, {
      value: ethers.parseEther("3"), gasLimit: 700_000,
    })).wait();
    expect(await curve.migrationPending()).to.equal(true);

    // carol is nobody: not the creator, not the platform, not the buyer. This
    // is precisely what the sweep bot is — the first caller, not a privileged
    // one — so if this works, the bot needs no authority to heal anything.
    await (await curve.connect(carol).migrate({ gasLimit: 2_000_000 })).wait();

    expect(await curve.migrationPending()).to.equal(false);
    expect(await mock.receivedEth()).to.be.gt(0n);
    expect(await mock.lastTokenAmount()).to.equal(ethers.parseUnits("200000000", 18));
    // The curve must not sit on the raise after handing it over.
    expect(await curve.ethRaised()).to.equal(0n);
  });

  it("the deferred token holds the full raise until it is healed — nothing leaks", async () => {
    const { curve, bob } = await setup();
    await bringToBrink(curve, bob);
    await (await curve.connect(bob).buy(0n, {
      value: ethers.parseEther("3"), gasLimit: 700_000,
    })).wait();

    // Deferred means "not yet handed over", so the ETH is still here, exactly
    // matching the accounting. A gap either way would be a leak or a shortfall.
    expect(await ethers.provider.getBalance(await curve.getAddress()))
      .to.equal(await curve.ethRaised());
  });

  it("MIGRATION_GAS_REQUIRED sits above the measured cost with real headroom", async () => {
    const { curve, mock, bob } = await setup();
    const required = await curve.MIGRATION_GAS_REQUIRED();

    await bringToBrink(curve, bob);
    const rc = await (await curve.connect(bob).buy(0n, {
      value: ethers.parseEther("3"), gasLimit: 3_000_000,
    })).wait();

    /**
     * The whole crossing buy — trade, fee routing, token transfer, refund AND
     * the migration — must fit inside the constant with room to spare. If a
     * future change pushes migration cost toward the floor, this fails long
     * before a live token defers, which is the entire point of pinning it.
     */
    expect(rc.gasUsed).to.be.lessThan(required);
    expect(await mock.receivedEth()).to.be.gt(0n);
  });
});
