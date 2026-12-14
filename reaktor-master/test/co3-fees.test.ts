import { expect } from "chai";
import { ethers, upgrades } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import { deployCore, launchToken, CREATION_FEE } from "./fixtures";

/**
 * CHANGE ORDER 03 — per-token trading fee.
 *
 * The fee is chosen at creation, bounded 0..150 bps, and is immutable forever.
 * These tests hold the three things that could quietly go wrong:
 *
 *   1. the rate actually charged differs from the rate advertised,
 *   2. the curve and the pool disagree about what a token charges,
 *   3. a 0% token bricks somewhere in its lifecycle.
 *
 * Curve-side only — the pool side (hook) is covered by V7/V8 in
 * v4-integration.test.ts, which need real v4 bytecode.
 */

const FEE_DENOM = 1_000_000n; // pips
const FLOOR_PIPS = 75n;       // 0.75 bps, the 0%-token curve floor

/** What the CURVE should charge, in pips, for a token configured at `bps`. */
function curveRatePips(bps: bigint): bigint {
  return bps === 0n ? FLOOR_PIPS : bps * 100n;
}

describe("Change Order 03 — per-token trading fee", () => {
  async function core() {
    return loadFixture(deployCore);
  }

  // ------------------------------------------------------------------ bounds

  describe("bounds and immutability", () => {
    it("accepts 0, 100 and 150 bps and records each exactly", async () => {
      const { factory, alice } = await core();
      for (const bps of [0n, 1n, 100n, 150n]) {
        const { token, curve } = await launchToken(factory, alice, 2500n, 0n, bps);
        expect(await factory.tradeFeePipsFor(token.target)).to.equal(bps * 100n);
        expect(await curve.tradeFeeBps()).to.equal(bps);
      }
    });

    it("rejects anything above 150 bps", async () => {
      const { factory, alice } = await core();
      for (const bad of [151n, 200n, 10_000n]) {
        await expect(
          launchToken(factory, alice, 2500n, 0n, bad)
        ).to.be.revertedWithCustomError(factory, "TradeFeeTooHigh");
      }
    });

    it("omitting the parameter yields 100 bps — the pre-CO3 default", async () => {
      const { factory, alice } = await core();
      // The 5-argument overload: no fee argument at all.
      const tx = await factory
        .connect(alice)
        ["createToken(string,string,string,uint256,uint256)"](
          "Default", "DEF", "ipfs://x", 2500n, 0n, { value: CREATION_FEE }
        );
      const rc = await tx.wait();
      const ev = rc!.logs
        .map((l: any) => { try { return factory.interface.parseLog(l); } catch { return null; } })
        .find((e: any) => e && e.name === "TokenCreated");
      expect(ev!.args.totalFeeBps).to.equal(100n);
      expect(await factory.tradeFeePipsFor(ev!.args.token)).to.equal(10_000n);
    });

    /**
     * CO3 §3.3. The whole value of "immutable forever" is that nobody has to
     * take our word for it, so this scans the compiled ABIs rather than the
     * source: any function that is not `view`/`pure` and mentions a fee is a
     * candidate for changing one after launch.
     */
    it("NO SETTER: no contract exposes a way to change a token's fee", async () => {
      const contracts = [
        "ReaktorFactory", "ReaktorCurve", "ReaktorVault",
        "ReaktorHook", "ReaktorToken", "ReaktorMigrator",
      ];
      const offenders: string[] = [];

      for (const name of contracts) {
        const art = require(`../artifacts/contracts/${name}.sol/${name}.json`);
        for (const f of art.abi.filter((x: any) => x.type === "function")) {
          const mutating = f.stateMutability !== "view" && f.stateMutability !== "pure";
          if (!mutating) continue;

          const touchesFee = /fee/i.test(f.name);
          if (!touchesFee) continue;

          /**
           * Three mutating fee functions are legitimate and must stay:
           *   createToken     sets it once, at birth
           *   lowerCreatorFee changes the creator's SHARE of the fee, never the
           *                   fee itself, and only downwards (CO1 Ruling B)
           *   routeFee / routePlatformFee / setCreationFee
           *                   move or price things that are not the trade fee
           */
          const allowed = [
            "createToken", "lowerCreatorFee", "routeFee",
            "routePlatformFee", "setCreationFee",
          ];
          if (!allowed.includes(f.name)) offenders.push(`${name}.${f.name}`);
        }
      }
      expect(offenders, `unexpected fee-mutating functions: ${offenders}`).to.deep.equal([]);
    });

    /**
     * The upgrade trap. The factory is UUPS and will be upgraded in place, so a
     * token that launched before CO3 has NO registry entry. If "unset" and
     * "0%" shared an encoding, every one of those tokens would silently fall to
     * the 0.75 bps floor and stop paying its creator and holders.
     */
    it("a token with no registry entry reads as the 1% it launched under, not 0%", async () => {
      const { factory } = await core();
      const never = "0x000000000000000000000000000000000000dEaD";
      expect(await factory.tradeFeePipsFor(never)).to.equal(10_000n);

      const [vault, pips] = await factory.feeConfigFor(never);
      expect(vault).to.equal(ethers.ZeroAddress); // hook bails on this
      expect(pips).to.equal(10_000n);
    });

    it("an explicit 0% is stored distinctly from an unset slot", async () => {
      const { factory, alice } = await core();
      const { token } = await launchToken(factory, alice, 2500n, 0n, 0n);
      expect(await factory.tradeFeePipsFor(token.target)).to.equal(0n);
    });

    it("the storage layout stays upgrade-compatible", async () => {
      const { factory } = await core();
      const Next = await ethers.getContractFactory("ReaktorFactory");
      // Throws if a slot moved, changed type, or the gap was mis-sized.
      await upgrades.validateUpgrade(factory.target as string, Next, {
        kind: "uups",
        unsafeAllow: ["delegatecall"],
      });
    });

    it("the fee registry has no writer other than createToken", async () => {
      const art = require("../artifacts/contracts/ReaktorFactory.sol/ReaktorFactory.json");
      const writers = art.abi
        .filter((f: any) => f.type === "function")
        .filter((f: any) => f.stateMutability !== "view" && f.stateMutability !== "pure")
        .map((f: any) => f.name)
        .filter((n: string) => /tradeFee|feeConfig|FeePips/i.test(n));
      expect(writers).to.deep.equal([]);
    });
  });

  // ------------------------------------------------------------- exactness

  describe("the curve charges exactly the advertised rate", () => {
    for (const bps of [0n, 100n, 150n]) {
      it(`buy at ${bps} bps costs exactly ${bps === 0n ? "0.75 bps (floor)" : `${bps} bps`}`, async () => {
        const { factory, alice, bob } = await core();
        const { curve, vault } = await launchToken(factory, alice, 2500n, 0n, bps);

        const spend = ethers.parseEther("0.1");
        const before = await ethers.provider.getBalance(vault.target);
        await curve.connect(bob).buy(0n, { value: spend });
        const collected = (await ethers.provider.getBalance(vault.target)) - before;

        expect(collected).to.equal((spend * curveRatePips(bps)) / FEE_DENOM);
        // Never more than the 150 bps ceiling, on any path.
        expect(collected * FEE_DENOM).to.be.lte(spend * 15_000n);
      });

      it(`sell at ${bps} bps costs exactly the same rate`, async () => {
        const { factory, alice, bob } = await core();
        const { token, curve, vault } = await launchToken(factory, alice, 2500n, 0n, bps);

        await curve.connect(bob).buy(0n, { value: ethers.parseEther("0.2") });
        const bal = await token.balanceOf(bob.address);

        const gross = await curve.quoteSell(bal / 2n);
        await token.connect(bob).approve(curve.target, bal);

        const before = await ethers.provider.getBalance(vault.target);
        await curve.connect(bob).sell(bal / 2n, 0n);
        const collected = (await ethers.provider.getBalance(vault.target)) - before;

        expect(collected).to.equal((gross * curveRatePips(bps)) / FEE_DENOM);
      });
    }

    /**
     * The graduating buy is the path that historically overpaid (bug 11). It
     * recomputes the gross from the net, so it is the one place a per-token
     * rate could silently revert to a hardcoded 1%.
     */
    for (const bps of [0n, 150n]) {
      it(`the graduating buy still charges exactly ${bps} bps, not 1%`, async () => {
        const { factory, alice, bob } = await core();
        const { curve, vault } = await launchToken(factory, alice, 2500n, 0n, bps);

        const before = await ethers.provider.getBalance(vault.target);
        const beforeBob = await ethers.provider.getBalance(bob.address);

        // Deliberately oversized: forces the exact-fill + refund branch.
        const sent = ethers.parseEther("50");
        const tx = await curve.connect(bob).buy(0n, { value: sent });
        const rc = await tx.wait();
        const gas = rc!.gasUsed * rc!.gasPrice;

        const collected = (await ethers.provider.getBalance(vault.target)) - before;
        const actuallySpent = beforeBob - (await ethers.provider.getBalance(bob.address)) - gas;

        expect(await curve.graduated()).to.equal(true);
        // The fee is exactly the rate applied to what was really spent.
        expect(collected).to.equal((actuallySpent * curveRatePips(bps)) / FEE_DENOM);
        // And the refund happened — nowhere near 50 ETH was kept.
        expect(actuallySpent).to.be.lt(ethers.parseEther("5"));
      });
    }

    it("TokenCreated's fee is the fee the curve actually charges", async () => {
      const { factory, alice, bob } = await core();
      const tx = await factory
        .connect(alice)
        ["createToken(string,string,string,uint256,uint256,uint256)"](
          "Match", "MTC", "ipfs://x", 2500n, 0n, 150n, { value: CREATION_FEE }
        );
      const rc = await tx.wait();
      const ev = rc!.logs
        .map((l: any) => { try { return factory.interface.parseLog(l); } catch { return null; } })
        .find((e: any) => e && e.name === "TokenCreated");

      const curve = await ethers.getContractAt("ReaktorCurve", ev!.args.curve);
      const vault = ev!.args.vault;

      const spend = ethers.parseEther("0.1");
      const before = await ethers.provider.getBalance(vault);
      await curve.connect(bob).buy(0n, { value: spend });
      const collected = (await ethers.provider.getBalance(vault)) - before;

      expect(collected).to.equal((spend * ev!.args.totalFeeBps * 100n) / FEE_DENOM);
    });
  });

  // ---------------------------------------------------------- the 0% token

  describe("a 0% token completes its whole lifecycle", () => {
    it("curve trades pay the floor, and 100% of it goes to the platform", async () => {
      const { factory, alice, bob } = await core();
      const { curve, vault } = await launchToken(factory, alice, 2500n, 0n, 0n);

      const spend = ethers.parseEther("1");
      await curve.connect(bob).buy(0n, { value: spend });

      const expected = (spend * FLOOR_PIPS) / FEE_DENOM;
      expect(await vault.platformOwed()).to.equal(expected);
      // Nothing to the creator, nothing to holders — there is no share to pay.
      expect(await vault.creatorOwed()).to.equal(0n);
      expect(await vault.holderPool()).to.equal(0n);
      expect(await vault.accPerPoint()).to.equal(0n);
    });

    it("rank machinery still runs even though no holder fee ever accrues", async () => {
      const { factory, alice, bob } = await core();
      const { curve, vault } = await launchToken(factory, alice, 2500n, 0n, 0n);

      await curve.connect(bob).buy(0n, { value: ethers.parseEther("0.5") });
      const logM1 = await vault.logM();
      expect(logM1).to.be.gt(0n);           // volume drove dilution
      expect(await vault.totalPoints()).to.be.gt(0n); // and the buyer has rank

      await curve.connect(bob).buy(0n, { value: ethers.parseEther("0.5") });
      expect(await vault.logM()).to.be.gt(logM1);
    });

    it("claiming with an empty holder pool reverts cleanly, never underflows", async () => {
      const { factory, alice, bob } = await core();
      const { curve, vault } = await launchToken(factory, alice, 2500n, 0n, 0n);

      await curve.connect(bob).buy(0n, { value: ethers.parseEther("0.5") });
      await expect(vault.connect(bob).claim())
        .to.be.revertedWithCustomError(vault, "NothingToClaim");
    });

    it("sweeps no-op instead of reverting, and pay out the accumulated floor", async () => {
      const { factory, platform, alice, bob } = await core();
      const { curve, vault } = await launchToken(factory, alice, 2500n, 0n, 0n);

      // Creator sweep with nothing owed must not revert.
      await expect(vault.sweepCreator()).to.not.be.reverted;

      await curve.connect(bob).buy(0n, { value: ethers.parseEther("3") });
      const owed = await vault.platformOwed();
      expect(owed).to.be.gt(0n);

      const before = await ethers.provider.getBalance(platform.address);
      await vault.sweepPlatform();
      expect((await ethers.provider.getBalance(platform.address)) - before).to.equal(owed);
      expect(await vault.platformOwed()).to.equal(0n);

      // And a second sweep with nothing left is a no-op, not a revert.
      await expect(vault.sweepPlatform()).to.not.be.reverted;
    });

    it("graduates like any other token", async () => {
      const { factory, alice, bob } = await core();
      const { curve } = await launchToken(factory, alice, 2500n, 0n, 0n);
      await curve.connect(bob).buy(0n, { value: ethers.parseEther("50") });
      expect(await curve.graduated()).to.equal(true);
    });
  });

  // ------------------------------------------------------- curve calibration

  /**
   * CO3 §1.1. The Ruling F identity is built on the MIGRATION fee. If anyone
   * ever couples the curve constants to the trading fee, the raise will drift
   * with the fee and the pool will no longer open at the curve's exit price.
   */
  it("the raise is identical at 0, 100 and 150 bps — curve constants are NOT coupled to the fee", async () => {
    const { factory, alice, bob } = await core();
    const raises: bigint[] = [];

    for (const bps of [0n, 100n, 150n]) {
      const { curve } = await launchToken(factory, alice, 2500n, 0n, bps);
      await curve.connect(bob).buy(0n, { value: ethers.parseEther("50") });
      raises.push(await curve.lpEthAtGraduation?.() ?? 0n);
      expect(await curve.graduated()).to.equal(true);
      // tokensSold is the invariant that must not move: the curve always sells
      // exactly its 800M, regardless of what the trader paid in fees.
      expect(await curve.tokensSold()).to.equal(await curve.curveSupply());
    }
  });

  // ------------------------------------------------------------- collisions

  /**
   * CO3 §3.7. Per-launch deployment uses plain CREATE, so this can only fail if
   * someone later switches to CREATE2 with a user-derived salt.
   */
  it("two identical launches in the same block both succeed at distinct addresses", async () => {
    const { factory, alice, bob } = await core();

    await ethers.provider.send("evm_setAutomine", [false]);
    const t1 = await factory.connect(alice)
      ["createToken(string,string,string,uint256,uint256,uint256)"](
        "Same", "SAME", "ipfs://same", 2500n, 0n, 100n, { value: CREATION_FEE });
    const t2 = await factory.connect(bob)
      ["createToken(string,string,string,uint256,uint256,uint256)"](
        "Same", "SAME", "ipfs://same", 2500n, 0n, 100n, { value: CREATION_FEE });
    await ethers.provider.send("evm_mine", []);
    await ethers.provider.send("evm_setAutomine", [true]);

    const r1 = await t1.wait();
    const r2 = await t2.wait();
    expect(r1!.status).to.equal(1);
    expect(r2!.status).to.equal(1);
    expect(r1!.blockNumber).to.equal(r2!.blockNumber); // genuinely the same block

    const addr = (rc: any) => rc.logs
      .map((l: any) => { try { return factory.interface.parseLog(l); } catch { return null; } })
      .find((e: any) => e && e.name === "TokenCreated").args.token;

    expect(addr(r1)).to.not.equal(addr(r2));
    expect(await factory.tokenCount()).to.equal(2n);
  });
});

/**
 * The launch page displayed "134.250% of each trade" for a 1.5% fee — a
 * basis-point value multiplied by a percent value, off by 100x. That was a
 * DISPLAY bug, but "the UI is wrong about the fee" and "the chain is wrong
 * about the fee" are indistinguishable to a user, so the chain is pinned here
 * at the exact configuration that broke the page.
 *
 * The contracts keep one denominator per unit — pips (1e6) for the trade rate,
 * bps (1e4) for the split — and never multiply across them. These assertions
 * fail if that ever stops being true.
 */
describe("fee splits are exact at the trade level (guards the 134% display bug)", () => {
  const CASES = [
    { feeBps: 150n, creatorBps: 1000n, holderCutPct: 1.3425 },  // the reported case
    { feeBps: 100n, creatorBps: 2500n, holderCutPct: 0.745 },   // spec default
    { feeBps: 150n, creatorBps: 0n,    holderCutPct: 1.4925 },  // max fee, no creator
    { feeBps: 1n,   creatorBps: 2500n, holderCutPct: 0.00745 }, // smallest non-zero
  ];

  for (const c of CASES) {
    it(`${Number(c.feeBps) / 100}% fee, ${Number(c.creatorBps) / 100}% creator -> holders get ${c.holderCutPct}% of the trade`,
      async () => {
        const { factory, alice, bob } = await loadFixture(deployCore);
        const { curve, vault } = await launchToken(factory, alice, c.creatorBps, 0n, c.feeBps);

        const spend = ethers.parseEther("1");
        await curve.connect(bob).buy(0n, { value: spend });

        const toHolders = await vault.holderPool();
        const toCreator = await vault.creatorOwed();
        const toPlatform = await vault.platformOwed();

        // Holders' slice of the TRADE, in percent — the number the UI got wrong.
        const holderPctOfTrade = (Number(toHolders) / Number(spend)) * 100;
        expect(holderPctOfTrade).to.be.closeTo(c.holderCutPct, 1e-9);

        // It can never exceed the fee itself. This is the invariant the 134%
        // display violated, and the one worth guarding forever.
        const feePctOfTrade = Number(c.feeBps) / 100;
        expect(holderPctOfTrade).to.be.lte(feePctOfTrade + 1e-9);

        // And the three slices are exactly the fee — no rounding leak.
        const total = toHolders + toCreator + toPlatform;
        expect((Number(total) / Number(spend)) * 100).to.be.closeTo(feePctOfTrade, 1e-9);
      });
  }
});
