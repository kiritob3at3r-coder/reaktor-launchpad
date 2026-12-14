import { expect } from "chai";
import { ethers } from "hardhat";
import { deployEverything, resetWorld, IS_FORK } from "./v4-integration.test";

/**
 * REDEPLOY step 6b — THE LAUNCH PAGE'S "TOTAL COST", PROVEN AGAINST THE CHAIN.
 *
 * The Launch page showed "total cost: 0 ETH". The cause was on the web side
 * and is documented where it was fixed (`frontend/src/pages/Launch.tsx`), but
 * the FIX makes a claim about this contract that belongs in this repo's tests:
 *
 *     total = creationFeeWei + initialBuyETH,  and that is EXACTLY the
 *     msg.value `createToken` requires — not a safe over-estimate.
 *
 * `creationFeeWei` is the same value `/api/config` serves: the API calls this
 * getter on the factory server-side and caches it, and the page now reads it
 * from there instead of from a browser RPC read that had no transport.
 *
 * So these assert the arithmetic from both sides. Exactly the total succeeds;
 * one wei less reverts. A number that is merely SUFFICIENT would pass the
 * first test and fail the second, and the page would be quietly overcharging.
 */
describe("REDEPLOY step 6b — createToken's msg.value is exactly the displayed total", () => {
  beforeEach(resetWorld);

  /** The formula the Launch page uses, from the source the page reads. */
  async function totalCost(factory: any, initialBuyWei: bigint): Promise<bigint> {
    const fee: bigint = await factory.creationFeeWei();
    return fee + initialBuyWei;
  }

  async function launchWith(factory: any, creator: any, initialBuyWei: bigint, value: bigint) {
    return factory.connect(creator)[
      "createToken(string,string,string,uint256,uint256,uint256)"
    ]("Cost Test", "COST", "ipfs://meta", 2500n, initialBuyWei, 100n, { value });
  }

  for (const [label, buy] of [["0 ETH", 0n], ["0.01 ETH", ethers.parseEther("0.01")]] as const) {
    it(`launches with an initial buy of ${label} and sends exactly fee + buy`, async () => {
      const { factory, platform, alice } = await deployEverything();
      const fee: bigint = await factory.creationFeeWei();
      const total = await totalCost(factory, buy);

      expect(total, "the total is the fee plus the buy, nothing else").to.equal(fee + buy);

      const feeWalletBefore = await ethers.provider.getBalance(platform.address);
      const creatorBefore = await ethers.provider.getBalance(alice.address);

      const tx = await launchWith(factory, alice, buy, total);
      const rc = await tx.wait();

      expect(rc!.status, "the launch did not revert").to.equal(1);
      expect(tx.value, "msg.value is exactly the displayed total").to.equal(total);

      // THE FEE LANDS IN THE FEE WALLET, to the wei.
      const feeWalletAfter = await ethers.provider.getBalance(platform.address);
      expect(feeWalletAfter - feeWalletBefore, "the fee wallet received exactly the creation fee")
        .to.equal(fee);

      /**
       * AND NOTHING CAME BACK. `createToken` refunds `msg.value - spent`, so a
       * total that was too generous would show up here as a refund — which is
       * the failure mode this test exists to rule out. The creator is charged
       * the total plus gas and not a wei more or less.
       */
      const gas = rc!.gasUsed * rc!.gasPrice;
      const creatorAfter = await ethers.provider.getBalance(alice.address);
      expect(creatorBefore - creatorAfter, "creator paid exactly total + gas, no refund")
        .to.equal(total + gas);

      // The token really exists.
      const ev = rc!.logs
        .map((l: any) => { try { return factory.interface.parseLog(l); } catch { return null; } })
        .find((e: any) => e && e.name === "TokenCreated");
      expect(ev, "a TokenCreated event was emitted").to.not.equal(undefined);

      console.log(`\n      LAUNCH COST — initial buy ${label}   (${IS_FORK ? "TRUE FORK of chain 4663" : "transplant"})`);
      console.log(`        creationFeeWei (= /api/config)  ${ethers.formatEther(fee)} ETH`);
      console.log(`        initial buy                     ${ethers.formatEther(buy)} ETH`);
      console.log(`        total = msg.value               ${ethers.formatEther(total)} ETH`);
      console.log(`        fee wallet received             ${ethers.formatEther(feeWalletAfter - feeWalletBefore)} ETH`);
      console.log(`        refunded to creator             0 ETH\n`);
    });

    it(`reverts one wei below the total for an initial buy of ${label}`, async () => {
      const { factory, alice } = await deployEverything();
      const total = await totalCost(factory, buy);
      await expect(
        launchWith(factory, alice, buy, total - 1n),
        "the displayed total is the exact minimum, not an over-estimate"
      ).to.be.revertedWithCustomError(factory, "InsufficientCreationFee");
    });
  }

  /**
   * The creator's initial buy mints them a real holder position. Asserted here
   * because the page's copy says so right above the total, and a launch that
   * takes 0.01 ETH without minting a position would make that copy a lie.
   */
  it("an initial buy of 0.01 ETH mints the creator a real holder position", async () => {
    const { factory, alice } = await deployEverything();
    const buy = ethers.parseEther("0.01");
    const rc = await (await launchWith(factory, alice, buy, await totalCost(factory, buy))).wait();
    const ev = rc!.logs
      .map((l: any) => { try { return factory.interface.parseLog(l); } catch { return null; } })
      .find((e: any) => e && e.name === "TokenCreated")!;

    const token = await ethers.getContractAt("ReaktorToken", ev.args.token);
    const vault = await ethers.getContractAt("ReaktorVault", ev.args.vault);
    expect(await token.balanceOf(alice.address), "the creator holds tokens").to.be.gt(0n);
    expect(await vault.pointsOf(alice.address), "and a decaying holder position").to.be.gt(0n);
  });

  it("an initial buy of 0 mints the creator nothing, and still does not revert", async () => {
    const { factory, alice } = await deployEverything();
    const rc = await (await launchWith(factory, alice, 0n, await totalCost(factory, 0n))).wait();
    expect(rc!.status).to.equal(1);
    const ev = rc!.logs
      .map((l: any) => { try { return factory.interface.parseLog(l); } catch { return null; } })
      .find((e: any) => e && e.name === "TokenCreated")!;
    const token = await ethers.getContractAt("ReaktorToken", ev.args.token);
    expect(await token.balanceOf(alice.address), "no position without a buy").to.equal(0n);
  });
});
