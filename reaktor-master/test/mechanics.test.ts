import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import { deployCore, launchToken, CREATION_FEE } from "./fixtures";

/**
 * Behavioural tests for the mechanics the spec sells the product on:
 * dilution, the nudge-buy, forfeit redistribution, pull claims, sweeps, and
 * un-stickable graduation.
 */
describe("Reaktor mechanics", () => {
  async function launched(creatorFeeBps = 2500n) {
    const base = await loadFixture(deployCore);
    const t = await launchToken(base.factory, base.alice, creatorFeeBps, 0n);
    return { ...base, ...t };
  }

  describe("dilution (spec §15 — nobody decays, everyone is diluted)", () => {
    it("an idle holder's share falls as the coin trades on", async () => {
      const { curve, vault, bob, carol, dave } = await launched();

      await curve.connect(bob).buy(0n, { value: ethers.parseEther("0.3") });
      const bobPoints = await vault.pointsOf(bob.address);
      const shareBefore = (bobPoints * 10_000n) / (await vault.totalPoints());

      // Others trade; Bob sits still.
      await curve.connect(carol).buy(0n, { value: ethers.parseEther("0.4") });
      await curve.connect(dave).buy(0n, { value: ethers.parseEther("0.4") });

      const shareAfter =
        ((await vault.pointsOf(bob.address)) * 10_000n) / (await vault.totalPoints());

      expect(shareAfter).to.be.lt(shareBefore);
      // Bob's own points are untouched — he was diluted, not decayed.
      expect(await vault.pointsOf(bob.address)).to.equal(bobPoints);
    });

    it("a quiet coin freezes M so nobody decays", async () => {
      const { curve, vault, bob } = await launched();
      await curve.connect(bob).buy(0n, { value: ethers.parseEther("0.3") });

      const logMBefore = await vault.logM();
      const pointsBefore = await vault.pointsOf(bob.address);

      // Time passes with zero volume.
      await ethers.provider.send("evm_increaseTime", [60 * 60 * 24 * 30]);
      await ethers.provider.send("evm_mine", []);

      expect(await vault.logM()).to.equal(logMBefore);
      expect(await vault.pointsOf(bob.address)).to.equal(pointsBefore);
    });

    it("any buy of any size fully restores rank (the nudge-buy)", async () => {
      const { curve, vault, bob, carol } = await launched();

      await curve.connect(bob).buy(0n, { value: ethers.parseEther("0.3") });
      await curve.connect(carol).buy(0n, { value: ethers.parseEther("0.8") });

      const ratioDecayed = await vault.decayRatioOf(bob.address);
      expect(ratioDecayed).to.be.lt(ethers.parseEther("1"));

      // A tiny nudge re-snapshots to current M.
      await curve.connect(bob).buy(0n, { value: ethers.parseEther("0.001") });

      expect(await vault.decayRatioOf(bob.address)).to.equal(ethers.parseEther("1"));
    });
  });

  describe("payouts", () => {
    it("claim is pull-based and pays the holder in ETH", async () => {
      const { curve, vault, bob, carol } = await launched();

      await curve.connect(bob).buy(0n, { value: ethers.parseEther("0.3") });
      await curve.connect(carol).buy(0n, { value: ethers.parseEther("0.5") });

      const pending = await vault.pendingOf(bob.address);
      expect(pending).to.be.gt(0n);

      const before = await ethers.provider.getBalance(bob.address);
      const rc = await (await vault.connect(bob).claim()).wait();
      const gas = rc!.gasUsed * rc!.gasPrice;
      const after = await ethers.provider.getBalance(bob.address);

      expect(after + gas - before).to.be.closeTo(pending, ethers.parseEther("0.0001"));
      await expect(vault.connect(bob).claim()).to.be.revertedWithCustomError(
        vault, "NothingToClaim"
      );
    });

    it("forfeited dividends redistribute to holders, never to the platform", async () => {
      const { curve, vault, token, bob, carol, dave } = await launched();

      await curve.connect(bob).buy(0n, { value: ethers.parseEther("0.3") });
      await curve.connect(carol).buy(0n, { value: ethers.parseEther("0.3") });
      await curve.connect(dave).buy(0n, { value: ethers.parseEther("0.5") });

      const carolPendingBefore = await vault.pendingOf(carol.address);
      const platformBefore = await vault.platformOwed();
      expect(carolPendingBefore).to.be.gt(0n);

      // Bob fully exits, forfeiting his pending.
      const bobBal = await token.balanceOf(bob.address);
      await token.connect(bob).approve(await curve.getAddress(), bobBal);
      await curve.connect(bob).sell(bobBal, 0n);

      // Carol (still active) is better off; the platform slice did not grow
      // from the forfeit.
      expect(await vault.pendingOf(carol.address)).to.be.gt(carolPendingBefore);
      const platformDelta = (await vault.platformOwed()) - platformBefore;
      const sellFeeShare = platformDelta; // only the sell's own 0.5% slice
      expect(sellFeeShare).to.be.lt(carolPendingBefore);
    });

    it("partial sell reduces rank AND pending proportionally (spec §8)", async () => {
      const { curve, vault, token, bob, carol } = await launched();

      await curve.connect(bob).buy(0n, { value: ethers.parseEther("0.4") });
      await curve.connect(carol).buy(0n, { value: ethers.parseEther("0.4") });

      const pointsBefore = await vault.pointsOf(bob.address);
      const pendingBefore = await vault.pendingOf(bob.address);
      expect(pendingBefore).to.be.gt(0n);

      const half = (await token.balanceOf(bob.address)) / 2n;
      await token.connect(bob).approve(await curve.getAddress(), half);
      await curve.connect(bob).sell(half, 0n);

      // Roughly half of both, allowing for the sell's own fee inflow.
      expect(await vault.pointsOf(bob.address)).to.be.closeTo(
        pointsBefore / 2n, pointsBefore / 20n
      );
      expect(await vault.pendingOf(bob.address)).to.be.lt(pendingBefore);
    });

    it("creator dialling their fee to 0 sends the difference to holders", async () => {
      const zero = await launched(0n);
      await zero.curve.connect(zero.bob).buy(0n, { value: ethers.parseEther("0.5") });

      const fee = ethers.parseEther("0.5") / 100n;
      expect(await zero.vault.creatorOwed()).to.equal(0n);
      // Platform still takes its fixed 0.5% of the fee; everything else is the
      // holders'.
      expect(await zero.vault.holderPool()).to.equal(fee - (fee * 50n) / 10_000n);
    });

    it("sweeps are permissionless but can only pay the registered recipients", async () => {
      const { curve, vault, platform, bob, alice } = await launched();
      await curve.connect(bob).buy(0n, { value: ethers.parseEther("0.5") });

      const platformBefore = await ethers.provider.getBalance(platform.address);
      const creatorBefore = await ethers.provider.getBalance(alice.address);

      // Called by a completely unrelated account — the bot needs no privileges.
      await vault.connect(bob).sweepPlatform();
      await vault.connect(bob).sweepCreator();

      expect(await ethers.provider.getBalance(platform.address)).to.be.gt(platformBefore);
      expect(await ethers.provider.getBalance(alice.address)).to.be.gt(creatorBefore);
      expect(await vault.platformOwed()).to.equal(0n);
      expect(await vault.creatorOwed()).to.equal(0n);
    });
  });

  describe("graduation (spec §10 — un-stickable, no bot)", () => {
    async function graduationSetup() {
      const base = await loadFixture(deployCore);
      const Mock = await ethers.getContractFactory("MockMigrator");
      const mock = await Mock.deploy();
      await base.factory.connect(base.owner).setPeriphery(
        await mock.getAddress(), ethers.ZeroAddress, ethers.ZeroAddress
      );
      const t = await launchToken(base.factory, base.alice, 2500n, 0n);
      return { ...base, ...t, mock };
    }

    it("the buy that exhausts the curve migrates atomically in the same tx", async () => {
      const { curve, mock, bob } = await graduationSetup();

      // ~2.65 ETH exhausts the curve at the calibrated reserves.
      await curve.connect(bob).buy(0n, { value: ethers.parseEther("3") });
      expect(await curve.graduated()).to.equal(false);

      await curve.connect(bob).buy(0n, { value: ethers.parseEther("3") });

      expect(await curve.graduated()).to.equal(true);
      expect(await curve.migrationPending()).to.equal(false);
      expect(await mock.receivedEth()).to.be.gt(0n);
      expect(await mock.lastTokenAmount()).to.equal(ethers.parseUnits("200000000", 18));
    });

    it("a failing migration does NOT revert the buy and stays retryable by anyone", async () => {
      const { curve, mock, bob, carol } = await graduationSetup();
      await mock.setShouldRevert(true);

      await curve.connect(bob).buy(0n, { value: ethers.parseEther("3") });
      // This buy graduates, the migration fails, but the BUY still succeeds.
      await expect(curve.connect(bob).buy(0n, { value: ethers.parseEther("3") })).to.not.be
        .reverted;

      expect(await curve.graduated()).to.equal(true);
      expect(await curve.migrationPending()).to.equal(true);

      // Anyone — here an unrelated account — can complete it later.
      await mock.setShouldRevert(false);
      await expect(curve.connect(carol).migrate()).to.not.be.reverted;
      expect(await curve.migrationPending()).to.equal(false);
      expect(await mock.receivedEth()).to.be.gt(0n);
    });
  });

  describe("creator initial buy (spec §5)", () => {
    it("mints the creator a real holder position, not just tokens", async () => {
      const base = await loadFixture(deployCore);
      // Ruling F recalibration moved the 5%-of-supply ceiling to ~0.0372 ETH
      // gross; stay comfortably under it.
      const buy = ethers.parseEther("0.03");
      const t = await launchToken(base.factory, base.alice, 2500n, buy);

      expect(await t.token.balanceOf(base.alice.address)).to.be.gt(0n);
      // The whole point: the creator's buy behaves exactly like any holder's.
      expect(await t.vault.pointsOf(base.alice.address)).to.be.gt(0n);
      expect((await t.vault.positionOf(base.alice.address)).exists).to.equal(true);
      expect(await t.nft.tokenIdOf(base.alice.address)).to.be.gt(0n);
    });
  });

  describe("soulbound positions", () => {
    it("position NFTs cannot be transferred or approved", async () => {
      const { curve, nft, bob, carol } = await launched();
      await curve.connect(bob).buy(0n, { value: ethers.parseEther("0.2") });
      const id = await nft.tokenIdOf(bob.address);
      expect(id).to.be.gt(0n);

      await expect(
        nft.connect(bob)["safeTransferFrom(address,address,uint256)"](bob.address, carol.address, id)
      ).to.be.revertedWithCustomError(nft, "Soulbound");
      await expect(nft.connect(bob).approve(carol.address, id)).to.be.revertedWithCustomError(
        nft, "Soulbound"
      );
      await expect(
        nft.connect(bob).setApprovalForAll(carol.address, true)
      ).to.be.revertedWithCustomError(nft, "Soulbound");
    });
  });
});
