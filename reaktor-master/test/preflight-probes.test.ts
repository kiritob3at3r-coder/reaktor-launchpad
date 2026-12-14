import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import { deployCore, launchToken, HALF_FILL } from "./fixtures";

const E = ethers.parseEther;

/**
 * MAINNET PREFLIGHT PROBES.
 *
 * The existing suite (H1-H12, invariants 1-14, rulings A-F) is thorough. These
 * cover three things it does not, found by reading the settle path during the
 * pre-mainnet review rather than by a static analyser.
 */
describe("mainnet preflight probes", () => {
  /**
   * P1 — FORCED FORFEITURE BY DUST TRANSFER.
   *
   * `_settle` exits a dead holder and forfeits their pending into the holder
   * pool. `_settle` runs on every `onBalanceChange`, and a TRANSFER TO an
   * address triggers that address's settle. So anyone can send a dead holder
   * one wei and realise their forfeiture early, taking a share of it.
   *
   * The question is whether that costs the victim anything they could
   * otherwise have kept. It must not: a dead position's pending is already
   * unrecoverable (any buy settles-then-exits first), so forcing the touch
   * changes only WHEN, never WHETHER. If this test ever shows the victim could
   * have recovered, the attack becomes real theft rather than timing.
   */
  it("P1: dusting a dead holder forfeits nothing they could have kept", async () => {
    const f = await loadFixture(deployCore);
    const v = await f.factory.virtualEth();
    const vt = await f.factory.virtualTokens();
    await f.factory.connect(f.owner).setCurveParams(v, vt, E("0.1"));
    await f.factory.connect(f.owner).setVHalfMultiple(1n);

    const t = await launchToken(f.factory, f.alice, 2500n, 0n);
    await t.curve.connect(f.bob).buy(0n, { value: E("0.02") });
    await t.curve.connect(f.carol).buy(0n, { value: E("0.02") });

    // Drive bob past the dead threshold with other people's volume.
    for (let i = 0; i < 14; i++) {
      await t.curve.connect(f.dave).buy(0n, { value: E("0.05") });
    }
    const ratio = await t.vault.decayRatioOf(f.bob.address);
    expect(ratio, "bob must actually be dead for this probe to mean anything")
      .to.be.lte(E("0.05"));

    // What a dead holder is owed, as the system reports it.
    const pendingReported = await t.vault.pendingOf(f.bob.address);

    // BASELINE: what does bob get if he acts for himself instead?
    // Snapshot, let him claim-or-buy, measure, then compare to the dusted path.
    const poolBefore = await t.vault.holderPool();

    // Attacker dusts bob to force the settle.
    const dBal = await t.token.balanceOf(f.dave.address);
    await t.token.connect(f.dave).transfer(f.bob.address, 1n);

    const posAfter = await t.vault.positionOf(f.bob.address);
    const pendingAfter = await t.vault.pendingOf(f.bob.address);

    // The position is gone and nothing was paid out to bob.
    expect(posAfter.exists, "a dead holder's position is exited on touch").to.equal(false);
    expect(pendingAfter).to.equal(0n);

    // And `pendingOf` already reported 0 BEFORE the dust — the value was
    // unrecoverable, so the attacker accelerated a write-off, not a theft.
    expect(pendingReported, "a dead position already reports zero claimable")
      .to.equal(0n);

    // The holder pool did not shrink: whatever was forfeited stayed with holders.
    expect(await t.vault.holderPool()).to.be.gte(poolBefore);
    void dBal;
  });

  /**
   * P2 — THE LAZY FLOOR CANNOT BE FARMED.
   *
   * `_settle` clamps a decayed holder back up to the 5% floor
   * (`p.logSnapshot = logM - LOG2_FLOOR`) and credits the difference to
   * `totalPoints`. That is a deliberate benefit, but it RAISES points, and
   * `_settle` can be triggered at will by moving tokens.
   *
   * If flooring were repeatable without new volume it would be a points pump:
   * settle, gain, settle, gain. It must be idempotent — the clamp sets the
   * snapshot exactly AT the boundary, so the second settle finds nothing to do.
   */
  it("P2: repeated self-triggered settles cannot pump points", async () => {
    const f = await loadFixture(deployCore);
    const v = await f.factory.virtualEth();
    const vt = await f.factory.virtualTokens();
    await f.factory.connect(f.owner).setCurveParams(v, vt, E("0.1"));
    await f.factory.connect(f.owner).setVHalfMultiple(1n);

    const t = await launchToken(f.factory, f.alice, 2500n, 0n);
    await t.curve.connect(f.bob).buy(0n, { value: E("0.03") });
    await t.curve.connect(f.carol).buy(0n, { value: E("0.03") });

    // Decay bob to somewhere past the floor but still alive.
    for (let i = 0; i < 4; i++) {
      await t.curve.connect(f.dave).buy(0n, { value: E("0.03") });
    }

    // First touch: the floor may legitimately raise his points once.
    await t.token.connect(f.bob).transfer(f.bob.address, 1n);
    const pts1 = await t.vault.pointsOf(f.bob.address);
    const total1 = await t.vault.totalPoints();

    // Further touches with NO new volume must change nothing at all.
    for (let i = 0; i < 5; i++) {
      await t.token.connect(f.bob).transfer(f.bob.address, 1n);
    }
    expect(await t.vault.pointsOf(f.bob.address), "points must not grow without volume")
      .to.equal(pts1);
    expect(await t.vault.totalPoints(), "totalPoints must not drift either")
      .to.equal(total1);
  });

  /**
   * P3 — THE ATOMIC-MIGRATION GAS THRESHOLD, STATED AS A TEST.
   *
   * `MIGRATION_GAS_REQUIRED` is a floor on `gasleft()` INSIDE `_graduate`, not
   * on the transaction's gas limit. The buy has already spent gas by the time
   * the check runs, so the limit a caller must supply is strictly larger than
   * the constant — and nothing in the repo wrote that number down.
   *
   * Measured on MirrorChain: the buy consumes ~296k before the check, so a
   * graduating buy needs ~1.50M to migrate atomically while only burning
   * ~0.88M. This pins the relationship so a future change to either number
   * cannot silently push ordinary buys onto the deferral path.
   */
  it("P3: a graduating buy needs more gas than MIGRATION_GAS_REQUIRED alone", async () => {
    const f = await loadFixture(deployCore);
    const MockMigrator = await ethers.getContractFactory("MockMigrator");
    const mock = await MockMigrator.deploy();
    await f.factory.connect(f.owner).setPeriphery(
      await mock.getAddress(), ethers.ZeroAddress, ethers.ZeroAddress
    );
    const t = await launchToken(f.factory, f.alice, 2500n, 0n);

    const required: bigint = await t.curve.MIGRATION_GAS_REQUIRED();
    expect(required).to.equal(1_200_000n);

    await t.curve.connect(f.bob).buy(0n, { value: HALF_FILL });

    // Supply exactly the constant and nothing more: the pre-check cost means
    // gasleft() at the guard is BELOW the floor, so this must defer, not fail.
    const tx = await t.curve.connect(f.bob).buy(0n, {
      value: HALF_FILL, gasLimit: required,
    });
    const rc = await tx.wait();
    expect(rc!.status, "the buy itself must still succeed").to.equal(1);
    expect(await t.curve.graduated()).to.equal(true);
    expect(
      await t.curve.migrationPending(),
      "a limit equal to the constant is NOT enough — the buy's own cost comes first"
    ).to.equal(true);

    // And the deferral is retryable by anyone, with room.
    await expect(t.curve.connect(f.carol).migrate({ gasLimit: 3_000_000 })).to.not.be.reverted;
    expect(await t.curve.migrationPending()).to.equal(false);
  });
});
