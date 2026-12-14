import { expect } from "chai";
import { ethers, network } from "hardhat";
import { loadFixture, takeSnapshot } from "@nomicfoundation/hardhat-network-helpers";
import { deployCore, launchToken } from "./fixtures";

/**
 * CHANGE ORDER 04 §6 — slippage protection.
 *
 * THE CONTEXT, SO THE TESTS ARE READ CORRECTLY
 * --------------------------------------------
 * Chain 4663 orders transactions first-come-first-served through a single
 * sequencer with no public mempool, so there is no sandwiching to defend against
 * TODAY. What these bounds actually protect against right now is the ordinary
 * same-block race: two buyers hit the same quote, one lands first, the second
 * pays a price they never agreed to. The protection is also what makes the
 * contract safe to deploy on a chain WITH a public mempool later, which is a
 * cheaper thing to have now than to retrofit after people hold the token.
 *
 * THE HARD CASE — the buy that crosses graduation
 * -----------------------------------------------
 * That buy is capped to the tokens the curve has left and the excess ETH is
 * refunded. A caller who sized minTokensOut against their full msg.value would
 * therefore be reverted BY THEIR OWN PROTECTION on a trade priced exactly as
 * they asked. That failure mode is worse than having no guard at all, because
 * the workaround everyone learns is "set tolerance to zero".
 *
 * So the check is price-based: what the caller asserts is a maximum price,
 * msg.value / minTokensOut, and a capped fill is held to that same price on the
 * ETH it actually spent. The two tests that matter most in this file are the
 * pair at the bottom: a capped-but-fair graduation must NEVER revert, and a
 * capped-and-genuinely-worse one must.
 */

describe("CO4 §6 — slippage", () => {
  async function setup() {
    const base = await loadFixture(deployCore);
    const mock = await (await ethers.getContractFactory("MockMigrator")).deploy();
    await base.factory.connect(base.owner).setPeriphery(
      await mock.getAddress(), ethers.ZeroAddress, ethers.ZeroAddress
    );
    const t = await launchToken(base.factory, base.alice, 2500n, 0n);
    return { ...base, ...t, mock };
  }

  /** What `buy` will actually hand over for `value`, fee included. */
  async function expectedOut(curve: any, value: bigint): Promise<bigint> {
    const pips = await curve.tradeFeePips();
    const rate = pips === 0n ? 75n : pips;
    const fee = (value * rate) / 1_000_000n;
    return curve.quoteBuy(value - fee);
  }

  // ------------------------------------------------------------- ordinary buy

  it("a buy below its floor reverts with SlippageBuy, and the numbers are in the error", async () => {
    const { curve, bob } = await setup();
    const value = ethers.parseEther("1");
    const out = await expectedOut(curve, value);

    await expect(curve.connect(bob).buy(out + 1n, { value }))
      .to.be.revertedWithCustomError(curve, "SlippageBuy")
      .withArgs(out, out + 1n);
  });

  it("a buy exactly at its floor succeeds — the bound is inclusive", async () => {
    const { curve, bob } = await setup();
    const value = ethers.parseEther("1");
    const out = await expectedOut(curve, value);
    await expect(curve.connect(bob).buy(out, { value })).to.not.be.reverted;
  });

  it("minTokensOut = 0 disables the check, for integrators", async () => {
    const { curve, bob } = await setup();
    await expect(curve.connect(bob).buy(0n, { value: ethers.parseEther("1") }))
      .to.not.be.reverted;
  });

  // ------------------------------------------------------------ ordinary sell

  it("a sell below its floor reverts with SlippageSell", async () => {
    const { curve, token, bob } = await setup();
    await curve.connect(bob).buy(0n, { value: ethers.parseEther("1") });

    const held = await token.balanceOf(bob.address);
    await token.connect(bob).approve(await curve.getAddress(), held);

    const gross = await curve.quoteSell(held);
    const fee = (gross * (await curve.tradeFeePips())) / 1_000_000n;
    const net = gross - fee;

    await expect(curve.connect(bob).sell(held, net + 1n))
      .to.be.revertedWithCustomError(curve, "SlippageSell")
      .withArgs(net, net + 1n);

    await expect(curve.connect(bob).sell(held, net)).to.not.be.reverted;
  });

  // ------------------------------------------------- the same-block race

  /**
   * Two buys mined in ONE block, the larger first. This is the real threat
   * model on an FCFS chain: nobody reordered anything, the second buyer simply
   * lost the race and the price moved under a quote they had already signed.
   */
  async function raceInOneBlock(curve: any, victim: any, attacker: any, minOut: bigint) {
    await network.provider.send("evm_setAutomine", [false]);
    try {
      /**
       * 0.05 ETH against a 1.6 ETH virtual reserve moves the price by ~4.8%.
       * Sized deliberately: large enough that a careful 0.5% tolerance is
       * breached, small enough that a 10% tolerance is not. A bigger front-run
       * would breach BOTH and the pair of tests would stop distinguishing
       * anything — the first version used 2 ETH, which moved the price 4x and
       * made "loose tolerance succeeds" impossible to satisfy.
       */
      await curve.connect(attacker).buy(0n, { value: ethers.parseEther("0.05") });
      const tx = await curve.connect(victim).buy(minOut, {
        value: ethers.parseEther("1"), gasLimit: 1_000_000,
      });
      await network.provider.send("evm_mine");
      return await ethers.provider.getTransactionReceipt(tx.hash);
    } finally {
      await network.provider.send("evm_setAutomine", [true]);
    }
  }

  it("a buy raced by a larger buy in the same block REVERTS at a tight tolerance", async () => {
    const { curve, bob, carol } = await setup();
    // Quoted before the race, with a 0.5% tolerance — a normal, careful user.
    const quoted = await expectedOut(curve, ethers.parseEther("1"));
    const tight = (quoted * 9_950n) / 10_000n;

    const rc = await raceInOneBlock(curve, bob, carol, tight);
    expect(rc!.status, "the victim's buy must not go through at a price they refused")
      .to.equal(0);
  });

  it("...and SUCCEEDS at a loose tolerance", async () => {
    const { curve, bob, carol } = await setup();
    const quoted = await expectedOut(curve, ethers.parseEther("1"));
    const loose = (quoted * 9_000n) / 10_000n;      // 10%

    const rc = await raceInOneBlock(curve, bob, carol, loose);
    expect(rc!.status).to.equal(1);
  });

  it("a sell raced by a larger sell in the same block reverts at a tight tolerance", async () => {
    const { curve, token, bob, carol } = await setup();
    await curve.connect(bob).buy(0n, { value: ethers.parseEther("1") });
    await curve.connect(carol).buy(0n, { value: ethers.parseEther("2") });

    const bobHeld = await token.balanceOf(bob.address);
    const carolHeld = await token.balanceOf(carol.address);
    await token.connect(bob).approve(await curve.getAddress(), bobHeld);
    await token.connect(carol).approve(await curve.getAddress(), carolHeld);

    const gross = await curve.quoteSell(bobHeld);
    const fee = (gross * (await curve.tradeFeePips())) / 1_000_000n;
    const tight = ((gross - fee) * 9_950n) / 10_000n;

    await network.provider.send("evm_setAutomine", [false]);
    let rc;
    try {
      await curve.connect(carol).sell(carolHeld, 0n);
      const tx = await curve.connect(bob).sell(bobHeld, tight, { gasLimit: 1_000_000 });
      await network.provider.send("evm_mine");
      rc = await ethers.provider.getTransactionReceipt(tx.hash);
    } finally {
      await network.provider.send("evm_setAutomine", [true]);
    }
    expect(rc!.status).to.equal(0);
  });

  // ------------------------------------------- the graduating buy, both ways

  it("a CAPPED but fairly-priced graduating buy must NEVER revert on slippage", async () => {
    const { curve, mock, bob } = await setup();
    await curve.connect(bob).buy(0n, { value: ethers.parseEther("3") });
    expect(await curve.graduated()).to.equal(false);

    /**
     * Deliberately oversized: 10 ETH against a curve that needs ~2. Most of it
     * comes back as a refund, so tokensOut is a small fraction of what 10 ETH
     * would ordinarily buy — and a naive `tokensOut < minTokensOut` check would
     * revert here even with the tolerance set to ZERO, on a fill priced exactly
     * as quoted. That is the bug this test exists to prevent.
     */
    const value = ethers.parseEther("10");
    const naiveQuote = await expectedOut(curve, value);
    const minOut = (naiveQuote * 9_800n) / 10_000n;   // the UI's 2% default

    const rc = await (await curve.connect(bob).buy(minOut, {
      value, gasLimit: 3_000_000,
    })).wait();

    expect(rc.status).to.equal(1);
    expect(await curve.graduated()).to.equal(true);
    expect(await mock.receivedEth()).to.be.gt(0n);

    // Prove it really was the capped path — a refund happened, so the naive
    // check would genuinely have fired.
    const bought = rc.logs
      .map((l: any) => { try { return curve.interface.parseLog(l); } catch { return null; } })
      .find((e: any) => e && e.name === "Bought");
    expect(bought.args.ethIn, "spent less than sent — this IS the capped path")
      .to.be.lessThan(value);
    expect(bought.args.tokensOut).to.be.lessThan(minOut);
  });

  /**
   * The boundary, found exactly rather than guessed.
   *
   * A first attempt asserted that "minTokensOut 5% above the quote for the full
   * msg.value" must revert — and it did not, correctly. The curve is concave, so
   * quoting 10 ETH implies a far WORSE average price than the ~1.8 ETH the
   * capped fill actually charges; a caller asking for 5% more than that diluted
   * quote is still asking for a price the curve beats comfortably. The test was
   * wrong, not the contract.
   *
   * The real boundary is the price itself. A snapshot runs the capped buy for
   * real, reads `spend` and `tokensOut` off the Bought event, rolls the chain
   * back, and then pins both sides of the exact threshold:
   *
   *     boundary = tokensOut * msg.value / spend
   *
   * At `boundary` the caller's implied price equals the fill price and the buy
   * must pass. One token-wei above it, the caller is demanding a price the curve
   * cannot offer, and it must revert.
   */
  it("the capped graduating buy passes AT its implied price and reverts just above it", async () => {
    const { curve, bob, carol } = await setup();
    await curve.connect(bob).buy(0n, { value: ethers.parseEther("3") });
    const value = ethers.parseEther("10");

    const snap = await takeSnapshot();
    const rc = await (await curve.connect(carol).buy(0n, {
      value, gasLimit: 3_000_000,
    })).wait();
    const bought = rc.logs
      .map((l: any) => { try { return curve.interface.parseLog(l); } catch { return null; } })
      .find((e: any) => e && e.name === "Bought");
    const spend = bought.args.ethIn as bigint;
    const tokensOut = bought.args.tokensOut as bigint;
    await snap.restore();

    expect(spend, "this must be the capped path or the test proves nothing")
      .to.be.lessThan(value);

    const boundary = (tokensOut * value) / spend;
    expect(boundary, "pro-rating really did scale the requirement up").to.be.gt(tokensOut);

    /**
     * NOT "boundary + 1". The contract compares against
     * floor(minTokensOut * spend / msg.value), and here spend/msg.value is about
     * 0.18, so it takes ~6 token-wei of minTokensOut to move that floor by one.
     * A first draft asserted boundary+1 must revert; it did not, and the
     * contract was right — that gap is the documented truncation slack, worth at
     * most one token-wei of the requirement, and it errs toward filling an
     * honestly-priced trade rather than inventing a revert.
     *
     * So the test pins BOTH sides of the real threshold: the smallest
     * minTokensOut whose pro-rated floor genuinely exceeds the fill.
     */
    const over = ((tokensOut + 1n) * value + spend - 1n) / spend;   // ceil
    await expect(curve.connect(carol).buy(over, { value, gasLimit: 3_000_000 }))
      .to.be.revertedWithCustomError(curve, "SlippageBuy");

    // And the slack is a rounding artefact, not a hole someone could drive
    // through: it is under one part in a million of the requirement.
    expect(over - boundary).to.be.lessThan(boundary / 1_000_000n + 16n);

    // Exactly at the caller's own price: filled, and the graduation goes through.
    await expect(curve.connect(carol).buy(boundary, { value, gasLimit: 3_000_000 }))
      .to.not.be.reverted;
    expect(await curve.graduated()).to.equal(true);
  });

  it("a graduating buy demanding a plainly impossible amount reverts", async () => {
    const { curve, bob, carol } = await setup();
    await curve.connect(bob).buy(0n, { value: ethers.parseEther("3") });

    // More tokens than the curve ever had. Pro-rating scales a requirement, it
    // never forgives one.
    await expect(
      curve.connect(carol).buy(ethers.parseUnits("900000000", 18), {
        value: ethers.parseEther("10"), gasLimit: 3_000_000,
      })
    ).to.be.revertedWithCustomError(curve, "SlippageBuy");
  });
});
