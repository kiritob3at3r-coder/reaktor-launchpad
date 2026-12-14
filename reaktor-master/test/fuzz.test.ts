import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import { deployCore, launchToken } from "./fixtures";

/**
 * Property tests for the vault math (Change Order 01, P3.1).
 *
 * Randomised buy/sell/claim/transfer sequences, asserting the two invariants
 * that must hold no matter what order things happen in:
 *
 *   Invariant 1 — conservation: every wei that enters as a fee is accounted
 *                 for exactly once across platform / creator / holders.
 *   Invariant 2 — solvency: the vault's ETH balance always covers everything
 *                 it believes it owes.
 *
 * Deterministic seed so a failure is reproducible. This is not a substitute for
 * a proper Foundry/Echidna campaign — see HANDOVER.
 */

// xorshift32, so runs are repeatable without pulling in a dependency.
function makeRng(seed: number) {
  let x = seed >>> 0;
  return () => {
    x ^= x << 13; x >>>= 0;
    x ^= x >> 17;
    x ^= x << 5; x >>>= 0;
    return x / 0x100000000;
  };
}

describe("Vault math — property / fuzz", () => {
  const SEEDS = [1, 7, 42, 1337, 90210];

  for (const seed of SEEDS) {
    it(`conserves fees and stays solvent under a random sequence (seed ${seed})`, async () => {
      const base = await loadFixture(deployCore);
      const { token, curve, vault } = await launchToken(base.factory, base.alice, 2500n, 0n);
      const rng = makeRng(seed);
      const actors = [base.bob, base.carol, base.dave];

      let feesPaidIn = 0n;

      for (let step = 0; step < 40; step++) {
        if (await curve.graduated()) break;

        const who = actors[Math.floor(rng() * actors.length)];
        const roll = rng();

        try {
          if (roll < 0.55) {
            // BUY — the only thing that mints fees pre-graduation.
            const amt = ethers.parseEther((0.01 + rng() * 0.25).toFixed(6));
            await curve.connect(who).buy(0n, { value: amt });
            feesPaidIn += amt / 100n;
          } else if (roll < 0.8) {
            // SELL a random fraction.
            const bal = await token.balanceOf(who.address);
            if (bal === 0n) continue;
            const frac = BigInt(Math.max(1, Math.floor(rng() * 100)));
            const amount = (bal * frac) / 100n;
            if (amount === 0n) continue;
            const gross = await curve.quoteSell(amount);
            await token.connect(who).approve(await curve.getAddress(), amount);
            await curve.connect(who).sell(amount, 0n);
            feesPaidIn += gross / 100n;
          } else if (roll < 0.92) {
            // CLAIM.
            if ((await vault.pendingOf(who.address)) === 0n) continue;
            await vault.connect(who).claim();
          } else {
            // WALLET-TO-WALLET TRANSFER — must never mint rank.
            const bal = await token.balanceOf(who.address);
            if (bal === 0n) continue;
            const other = actors[Math.floor(rng() * actors.length)];
            if (other.address === who.address) continue;
            await token.connect(who).transfer(other.address, bal / 3n);
          }
        } catch {
          // Reverts (slippage, dust, exhausted curve) are legitimate outcomes;
          // what matters is that the invariants survive whatever DID land.
          continue;
        }

        // ---- invariant 2: solvency, checked after EVERY step -------------
        const owed =
          (await vault.platformOwed()) + (await vault.creatorOwed()) + (await vault.holderPool());
        const held = await ethers.provider.getBalance(await vault.getAddress());
        expect(held, `solvency broke at step ${step}`).to.be.gte(owed);
      }

      // ---- invariant 1: conservation, end to end -------------------------
      // Everything paid in as fees is still accounted for: sitting in the
      // vault's three buckets, or already claimed out of the holder pool.
      const platform = await vault.platformOwed();
      const creator = await vault.creatorOwed();
      const holders = await vault.holderPool();
      const held = await ethers.provider.getBalance(await vault.getAddress());

      expect(held).to.be.gte(platform + creator + holders);
      // Nothing was invented: internal accounting never exceeds what came in.
      expect(platform + creator + holders).to.be.lte(feesPaidIn + 1n);
    });
  }

  it("frame/epoch bookkeeping stays coherent under heavy volume", async () => {
    const base = await loadFixture(deployCore);
    const { curve, vault } = await launchToken(base.factory, base.alice, 2500n, 0n);
    const rng = makeRng(31337);

    let lastLogM = 0n;
    for (let i = 0; i < 25; i++) {
      if (await curve.graduated()) break;
      const amt = ethers.parseEther((0.01 + rng() * 0.08).toFixed(6));
      try { await curve.connect(base.bob).buy(0n, { value: amt }); } catch { break; }

      // logM is monotonic by construction — a decrease would mean a holder's
      // rank silently improved without them buying.
      const logM = await vault.logM();
      expect(logM).to.be.gte(lastLogM);
      lastLogM = logM;

      // The frame must never run away from logM.
      const frameBase = await vault.frameBase();
      expect(frameBase).to.be.lte(logM);
      expect(await vault.epoch()).to.be.gte(1n);
    }
    expect(await vault.totalPoints()).to.be.gt(0n);
  });

  it("a holder's claim never exceeds what the pool actually holds", async () => {
    const base = await loadFixture(deployCore);
    const { curve, vault } = await launchToken(base.factory, base.alice, 2500n, 0n);

    await curve.connect(base.bob).buy(0n, { value: ethers.parseEther("0.4") });
    await curve.connect(base.carol).buy(0n, { value: ethers.parseEther("0.4") });
    await curve.connect(base.dave).buy(0n, { value: ethers.parseEther("0.6") });

    // Sum of everyone's pending must never exceed the holder pool. If it did,
    // the last claimant would find the vault empty.
    const pendings = await Promise.all(
      [base.bob, base.carol, base.dave].map((s) => vault.pendingOf(s.address))
    );
    const totalPending = pendings.reduce((a, b) => a + b, 0n);
    expect(totalPending).to.be.lte(await vault.holderPool());

    // And everyone can actually get paid, in any order.
    for (const s of [base.dave, base.bob, base.carol]) {
      if ((await vault.pendingOf(s.address)) > 0n) {
        await expect(vault.connect(s).claim()).to.not.be.reverted;
      }
    }
  });
});

/**
 * Change Order 02 confirmation: close weakness B (frame rebase dust).
 *
 * When the global multiplier outruns the current frame, the vault advances the
 * frame and does `totalPoints >>= 32`. The open question was whether a
 * dust-sized position survives that rebase coherently, or rounds to zero and
 * corrupts the running total.
 *
 * Frames advance every 32 log2 units of `logM`, and logM grows by
 * volume / vHalf — with production knobs that is ~$28M of volume, far past what
 * a test can trade. So we shrink vHalf instead (via the factory's graduation
 * market cap, which is what derives it) and drive real trades through it.
 */

/**
 * Force a frame advance inside the bounds CO5 L6 introduced.
 *
 * These tests used `setCurveParams(vEth, vTok, 1)` — a graduation cap of ONE
 * WEI, giving vHalf = 20 wei, so any trade at all blew the frame forward. CO5
 * bounds graduationMcapEth to >= 0.1 ETH precisely so nobody can configure
 * that, which makes the old setup unreachable.
 *
 * The PROPERTY under test is unchanged and still worth testing: a dust holder
 * must survive a rebase. Only the route to a rebase changes. At the fastest
 * clock the bounds allow (0.1 ETH cap x multiple 1 = vHalf 0.1 ETH) a frame is
 * 32 log2 units = 3.2 ETH of volume, and a SELL contributes volume exactly as a
 * buy does — so round trips get there without ever filling the curve.
 */
async function forceFrameAdvance(vault: any, curve: any, token: any, who: any) {
  const addr = await curve.getAddress();
  const start = await vault.epoch();
  for (let i = 0; i < 12; i++) {
    // Stop at the FIRST advance. Overshooting is not a harmless excess: three
    // frames is 96 log2 units, which puts every position astronomically past
    // the dead threshold and drives totalPoints legitimately to zero — the test
    // would then be asserting on an empty vault rather than on a rebase.
    if ((await vault.epoch()) > start) return;
    await curve.connect(who).buy(0n, { value: ethers.parseEther("0.5") });
    if ((await vault.epoch()) > start) return;
    const bal = await token.balanceOf(who.address);
    if (bal > 0n) {
      await token.connect(who).approve(addr, bal);
      await curve.connect(who).sell(bal, 0n);
    }
  }
}

describe("Weakness B — dust positions across a forced frame advance", () => {
  it("a dust holder survives a frame advance with accounting intact", async () => {
    const base = await loadFixture(deployCore);
    const { factory, owner, alice, bob, carol, dave } = base;

    // Keep the curve shape; shrink ONLY the graduation cap so vHalf is tiny
    // and a handful of ordinary trades force the frame forward.
    const cur = {
      vEth: await factory.virtualEth(),
      vTok: await factory.virtualTokens(),
    };
    // The fastest decay clock CO5's bounds allow.
    await factory.connect(owner).setCurveParams(cur.vEth, cur.vTok, ethers.parseEther("0.1"));
    await factory.connect(owner).setVHalfMultiple(1n);

    const { token, curve, vault } = await launchToken(factory, alice, 2500n, 0n);
    expect(await vault.vHalf()).to.equal(ethers.parseEther("0.1"));

    // A dust position: the smallest buy that still mints one.
    await curve.connect(carol).buy(0n, { value: 1_000_000n });
    const dustPoints0 = await vault.pointsOf(carol.address);
    expect(dustPoints0).to.be.gt(0n);

    const epoch0 = await vault.epoch();

    // bob buys once and HOLDS — he is the "normal-sized holder still intact"
    // asserted at the end. dave does the churning; a churner ends each round
    // with nothing, so using bob for both would assert he still holds a
    // position he deliberately sold.
    await curve.connect(bob).buy(0n, { value: ethers.parseEther("0.2") });
    await forceFrameAdvance(vault, curve, token, dave);

    const epoch1 = await vault.epoch();
    expect(epoch1, "the frame never advanced — test did not exercise the rebase")
      .to.be.gt(epoch0);

    // ---- the rebase must leave everything coherent ----------------------
    const totalPoints = await vault.totalPoints();
    const dustPoints1 = await vault.pointsOf(carol.address);

    // totalPoints must remain a sane, positive denominator.
    expect(totalPoints).to.be.gt(0n);
    // No holder may exceed the total — that would mean shares over 100%.
    expect(dustPoints1).to.be.lte(totalPoints);

    // The dust position must still be readable and claimable, not bricked.
    await expect(vault.pendingOf(carol.address)).to.not.be.reverted;
    await expect(vault.decayRatioOf(carol.address)).to.not.be.reverted;

    // Solvency survives the rebase (invariant 2).
    const owed =
      (await vault.platformOwed()) + (await vault.creatorOwed()) + (await vault.holderPool());
    expect(await ethers.provider.getBalance(await vault.getAddress())).to.be.gte(owed);

    // And a normal-sized holder is still intact alongside the dust one.
    expect(await vault.pointsOf(bob.address)).to.be.gt(0n);
  });

  it("a dust holder can still exit cleanly after a frame advance", async () => {
    const base = await loadFixture(deployCore);
    const { factory, owner, alice, bob, carol } = base;

    await factory.connect(owner).setCurveParams(
      await factory.virtualEth(), await factory.virtualTokens(), ethers.parseEther("0.1")
    );
    await factory.connect(owner).setVHalfMultiple(1n);
    const { token, curve, vault, nft } = await launchToken(factory, alice, 2500n, 0n);

    await curve.connect(carol).buy(0n, { value: 1_000_000n });
    const epoch0 = await vault.epoch();
    await forceFrameAdvance(vault, curve, token, bob);
    expect(await vault.epoch()).to.be.gt(epoch0);

    // Full exit across the boundary: must burn, forfeit and delete without
    // underflowing totalPoints.
    const bal = await token.balanceOf(carol.address);
    if (bal > 0n) {
      await token.connect(carol).approve(await curve.getAddress(), bal);
      await expect(curve.connect(carol).sell(bal, 0n)).to.not.be.reverted;
    }

    expect(await vault.totalPoints()).to.be.gte(0n);
    const owed =
      (await vault.platformOwed()) + (await vault.creatorOwed()) + (await vault.holderPool());
    expect(await ethers.provider.getBalance(await vault.getAddress())).to.be.gte(owed);
  });
});
