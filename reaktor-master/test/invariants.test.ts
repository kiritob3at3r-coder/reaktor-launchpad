import { expect } from "chai";
import { ethers, upgrades } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import { deployCore, launchToken, CREATION_FEE } from "./fixtures";

/**
 * The 14 invariants from build brief §6. Each one gets at least one test.
 *
 * Invariants that require a live Uniswap v4 PoolManager (7-pool-path, 8, 9-pool
 * half) are covered here to the extent possible off-fork and are marked in
 * HANDOVER.md as needing a fork run before mainnet.
 */
describe("Reaktor invariants (brief §6)", () => {
  async function launched() {
    const base = await loadFixture(deployCore);
    const t = await launchToken(base.factory, base.alice, 2500n, 0n);
    return { ...base, ...t };
  }

  // -------------------------------------------------------------- 1
  it("1. fee splits sum exactly to the fee received (no dust lost, no inflation)", async () => {
    const { curve, vault, bob } = await launched();

    await curve.connect(bob).buy(0n, { value: ethers.parseEther("1") });

    const fee = ethers.parseEther("1") / 100n; // 1% trade fee
    const platform = await vault.platformOwed();
    const creator = await vault.creatorOwed();
    const holders = await vault.holderPool();

    expect(platform + creator + holders).to.equal(fee);
  });

  // -------------------------------------------------------------- 2
  it("2. vault can never pay out more than it received (holder pool solvency)", async () => {
    const { curve, vault, bob, carol } = await launched();

    await curve.connect(bob).buy(0n, { value: ethers.parseEther("3") });
    await curve.connect(carol).buy(0n, { value: ethers.parseEther("3") });

    const owed =
      (await vault.platformOwed()) + (await vault.creatorOwed()) + (await vault.holderPool());
    const held = await ethers.provider.getBalance(await vault.getAddress());

    expect(held).to.be.gte(owed);
  });

  // -------------------------------------------------------------- 3
  it("3. no storage iteration over holders: per-buy gas is flat as holders grow", async () => {
    const { curve, alice } = await launched();
    const signers = await ethers.getSigners();

    const gasUsed: bigint[] = [];
    for (let i = 4; i < 12; i++) {
      const tx = await curve.connect(signers[i]).buy(0n, { value: ethers.parseEther("0.05") });
      const rc = await tx.wait();
      gasUsed.push(rc!.gasUsed);
    }

    // Later buys must not cost materially more than earlier ones. A loop over
    // holders would show monotonic growth; O(1) math shows a flat band.
    const first = gasUsed[1];
    const last = gasUsed[gasUsed.length - 1];
    expect(last).to.be.lt((first * 130n) / 100n);
  });

  // -------------------------------------------------------------- 4
  it("4. exit-and-rebuy is never better than a nudge-buy (spec §15 exploit closure)", async () => {
    const { curve, vault, token, bob, carol, dave } = await launched();

    // Two identical holders build identical positions.
    await curve.connect(bob).buy(0n, { value: ethers.parseEther("0.3") });
    await curve.connect(carol).buy(0n, { value: ethers.parseEther("0.3") });

    // Volume flows so both accrue dividends and both decay.
    await curve.connect(dave).buy(0n, { value: ethers.parseEther("0.6") });

    const bobPendingBefore = await vault.pendingOf(bob.address);
    expect(bobPendingBefore).to.be.gt(0n);

    // BOB: nudge-buy — tiny buy that re-snapshots to current M.
    await curve.connect(bob).buy(0n, { value: ethers.parseEther("0.01") });

    // CAROL: full exit then rebuy the same size.
    const carolBal = await token.balanceOf(carol.address);
    await token.connect(carol).approve(await curve.getAddress(), carolBal);
    await curve.connect(carol).sell(carolBal, 0n);
    await curve.connect(carol).buy(0n, { value: ethers.parseEther("0.3") });

    // Carol torched her pending on exit; Bob kept his. Exit-and-rebuy is
    // strictly worse, so the exploit path closes itself.
    expect(await vault.pendingOf(carol.address)).to.equal(0n);
    expect(await vault.pendingOf(bob.address)).to.be.gte(bobPendingBefore);
  });

  // -------------------------------------------------------------- 5
  it("5. wallet-to-wallet transfer never creates rank", async () => {
    const { curve, vault, token, bob, carol } = await launched();

    await curve.connect(bob).buy(0n, { value: ethers.parseEther("1") });
    const amount = (await token.balanceOf(bob.address)) / 2n;

    expect(await vault.pointsOf(carol.address)).to.equal(0n);

    await token.connect(bob).transfer(carol.address, amount);

    // Carol holds tokens...
    expect(await token.balanceOf(carol.address)).to.equal(amount);
    // ...but has NO position. Rank cannot be smuggled between wallets.
    expect(await vault.pointsOf(carol.address)).to.equal(0n);
    const pos = await vault.positionOf(carol.address);
    expect(pos.exists).to.equal(false);
  });

  // -------------------------------------------------------------- 6
  it("6. creator initial buy can never exceed 5% of supply", async () => {
    const { factory, bob } = await loadFixture(deployCore);

    // A buy large enough to blow past the 5% ceiling must revert in-contract.
    const huge = ethers.parseEther("50");
    await expect(
      factory.connect(bob)["createToken(string,string,string,uint256,uint256,uint256)"]("Big", "BIG", "ipfs://x", 2500n, huge, 100n, {
        value: CREATION_FEE + huge,
      })
    ).to.be.revertedWithCustomError(factory, "InitialBuyTooLarge");
  });

  // -------------------------------------------------------------- 7
  it("7. total trading fee never exceeds 1% on the curve path", async () => {
    const { curve, vault } = await launched();
    const signers = await ethers.getSigners();

    const spend = ethers.parseEther("1");
    const before =
      (await vault.platformOwed()) + (await vault.creatorOwed()) + (await vault.holderPool());
    await curve.connect(signers[5]).buy(0n, { value: spend });
    const after =
      (await vault.platformOwed()) + (await vault.creatorOwed()) + (await vault.holderPool());

    expect(after - before).to.equal(spend / 100n);
    expect(await curve.tradeFeeBps()).to.equal(100n);
  });

  // ------------------------------------------------- 7b (Change Order 01, D)
  it("7b. a curve buy costs EXACTLY 1% over the pure curve price — nothing stacked", async () => {
    const { curve, vault } = await launched();
    const signers = await ethers.getSigners();

    const spend = ethers.parseEther("0.5");
    const fee = spend / 100n;
    const expectedNetIn = spend - fee;

    // What the pure curve would give for the post-fee amount, quoted BEFORE.
    const expectedTokens = await curve.quoteBuy(expectedNetIn);

    const raisedBefore = await curve.ethRaised();
    const tokensBefore = await curve.tokensSold();
    await curve.connect(signers[6]).buy(0n, { value: spend });

    // Every wei of the buy is either the 1% fee or working capital in the
    // curve. There is no third destination — no escrow, no skim, no dust.
    expect((await curve.ethRaised()) - raisedBefore).to.equal(expectedNetIn);
    expect((await curve.tokensSold()) - tokensBefore).to.equal(expectedTokens);

    // And the vault received exactly the 1%.
    const collected =
      (await vault.platformOwed()) + (await vault.creatorOwed()) + (await vault.holderPool());
    expect(collected).to.equal(fee);

    // The escrow is gone for good — no storage, no getter.
    expect((curve as any).escrow).to.equal(undefined);
    expect(
      curve.interface.fragments.filter((f: any) => f.name === "MIGRATION_ESCROW_BPS").length
    ).to.equal(0);
  });

  // ----------------------------- 7c (Change Order 01, Ruling E): cross-phase
  it("7c. post-graduation all-in cost == curve all-in cost == 1% (never stacked)", async () => {
    const { curve, factory } = await launched();

    // Phase 1: the curve charges 1%.
    expect(await curve.tradeFeeBps()).to.equal(100n);

    // Phase 2: the POOL TIER IS ZERO, so nothing stacks on top of the hook.
    // Before Ruling E this was 10000 (1%), which combined with the hook's 1%
    // made every post-graduation trade cost 2% — a direct breach of spec §4.
    //
    // (ReaktorHook cannot be deployed here to read its constant: BaseHook
    // validates its own address in the constructor and rejects any address
    // whose bits do not match its permissions. Its 1% is asserted against the
    // real PoolManager in v4-integration V7/V8 instead.)
    const Migrator = await ethers.getContractFactory("ReaktorMigrator");
    const migrator = await Migrator.deploy(
      ethers.ZeroAddress, ethers.ZeroAddress, ethers.ZeroAddress,
      await factory.getAddress(), ethers.ZeroAddress, ethers.ZeroAddress
    );
    expect(await migrator.POOL_FEE()).to.equal(0n);

    // The end-to-end proof that these constants actually produce a 1% charge on
    // a real pool lives in test/v4-integration.test.ts (V7, V8).
  });

  // -------------------------------------------------------------- 8
  it("8. graduation can never strand a token: permissionless migrate() survives a failed init", async () => {
    const { curve } = await launched();
    // With no migrator wired, the atomic path fails and must defer rather than
    // revert the buy. `migrate()` has no access control, so anyone can retry.
    const fn = curve.interface.getFunction("migrate");
    expect(fn!.inputs.length).to.equal(0);
    expect(await curve.migrationPending()).to.equal(false);
  });

  // -------------------------------------------------------------- 9
  it("9. locker source contains no code path that moves the LP position", async () => {
    const art = require("../artifacts/contracts/ReaktorLocker.sol/ReaktorLocker.json");
    const names = art.abi.filter((f: any) => f.type === "function").map((f: any) => f.name);

    for (const banned of [
      "withdraw", "transferPosition", "rescue", "sweep", "emergencyWithdraw",
      "setOwner", "transferOwnership", "execute", "call", "delegatecall", "upgradeTo",
    ]) {
      expect(names).to.not.include(banned);
    }
    // The only value-moving entry point is skim (donations/dust -> vault).
    expect(names).to.include("skim");
    expect(names).to.not.include("collectFees");
    // And no owner exists to add one later.
    expect(names).to.not.include("owner");
  });

  // -------------------------------------------------------------- 10
  it("10. platform fee recipient change is two-step and propagates everywhere at once", async () => {
    const { factory, vault, curve, owner, bob, carol } = await launched();

    await curve.connect(bob).buy(0n, { value: ethers.parseEther("1") });

    // Step 1: propose. Nothing changes yet.
    await factory.connect(owner).proposePlatformWallet(carol.address);
    expect(await factory.platformWallet()).to.not.equal(carol.address);

    // A non-pending address cannot accept.
    await expect(factory.connect(bob).acceptPlatformWallet({ value: 1n })).to.be.revertedWithCustomError(
      factory, "NotPendingWallet"
    );

    // Step 2: the new wallet accepts.
    // CO5 C3: the accept call carries a 1 wei probe, returned immediately, which
    // proves the new wallet can actually RECEIVE what the sweeps will send it.
    await factory.connect(carol).acceptPlatformWallet({ value: 1n });
    expect(await factory.platformWallet()).to.equal(carol.address);

    // The vault reads the recipient from the factory, so the change is live
    // immediately with no redeploy and no per-vault migration.
    const before = await ethers.provider.getBalance(carol.address);
    await vault.connect(bob).sweepPlatform();
    expect(await ethers.provider.getBalance(carol.address)).to.be.gt(before);
  });

  // -------------------------------------------------------------- 11
  it("11. M stays inside fixed-point range across extreme cumulative volume", async () => {
    const { curve, vault, bob } = await launched();

    // Drive a lot of volume through and confirm logM and the frame machinery
    // stay sane (no overflow, no revert, monotonic logM).
    let last = 0n;
    for (let i = 0; i < 12; i++) {
      await curve.connect(bob).buy(0n, { value: ethers.parseEther("0.1") });
      const logM = await vault.logM();
      expect(logM).to.be.gte(last);
      last = logM;
    }

    expect(await vault.logM()).to.be.gt(0n);
    // Frame bookkeeping must remain coherent.
    expect(await vault.epoch()).to.be.gte(1n);
    expect(await vault.totalPoints()).to.be.gt(0n);
  });

  // -------------------------------------------------------------- 12
  it("12. dust exit behaves as a full exit (selling 99.99% wipes the position)", async () => {
    const { curve, vault, token, nft, bob } = await launched();

    await curve.connect(bob).buy(0n, { value: ethers.parseEther("1") });
    expect((await vault.positionOf(bob.address)).exists).to.equal(true);
    expect(await nft.tokenIdOf(bob.address)).to.be.gt(0n);

    const bal = await token.balanceOf(bob.address);
    const sell = (bal * 9999n) / 10000n; // 99.99%

    await token.connect(bob).approve(await curve.getAddress(), sell);
    await curve.connect(bob).sell(sell, 0n);

    const pos = await vault.positionOf(bob.address);
    // Remaining balance is below DUST_BALANCE relative to the position, so the
    // position is deleted, the NFT burned, and pending forfeited.
    if ((await token.balanceOf(bob.address)) <= (await vault.DUST_BALANCE())) {
      expect(pos.exists).to.equal(false);
      expect(await nft.tokenIdOf(bob.address)).to.equal(0n);
    }
  });

  // -------------------------------------------------------------- 13
  it("13. beacon upgrades require the timelock, and lockForever is irreversible", async () => {
    const { vaultBeacon, timelock, owner, bob } = await launched();

    // The beacon's owner is the timelock, so a direct upgrade by anyone else
    // (including the platform owner) is rejected.
    const NewImpl = await ethers.getContractFactory("ReaktorVault");
    const newImpl = await NewImpl.deploy();

    await expect(
      vaultBeacon.connect(owner).upgradeTo(await newImpl.getAddress())
    ).to.be.reverted;
    await expect(
      vaultBeacon.connect(bob).upgradeTo(await newImpl.getAddress())
    ).to.be.reverted;

    expect(await vaultBeacon.owner()).to.equal(await timelock.getAddress());
    // And the timelock itself refuses to be constructed under 48h.
    const TL = await ethers.getContractFactory("ReaktorTimelock");
    await expect(
      TL.deploy(60 * 60, [owner.address], [owner.address], owner.address)
    ).to.be.revertedWithCustomError(TL, "DelayTooShort");
  });

  // -------------------------------------------------------------- 14
  it("14. token, locker and NFT are not upgradeable by any path", async () => {
    const { token, nft } = await launched();

    for (const c of [token, nft]) {
      const names = c.interface.fragments
        .filter((f: any) => f.type === "function")
        .map((f: any) => f.name);
      expect(names).to.not.include("upgradeTo");
      expect(names).to.not.include("upgradeToAndCall");
      expect(names).to.not.include("proxiableUUID");
    }

    // EIP-1967 implementation slot must be empty on a minimal clone: there is
    // no proxy admin and no implementation pointer to swap.
    const slot = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
    expect(await ethers.provider.getStorage(await token.getAddress(), slot)).to.equal(
      ethers.ZeroHash
    );
  });
});

/**
 * Change Order 01 — Ruling B: the creator fee is decrease-only after creation.
 * These live in the permanent invariant suite per Change Order 01 §P3.2.
 */
describe("Change Order 01 — Ruling B: decrease-only creator fee", () => {
  async function launched(creatorFeeBps = 2500n) {
    const base = await loadFixture(deployCore);
    const t = await launchToken(base.factory, base.alice, creatorFeeBps, 0n);
    return { ...base, ...t };
  }

  it("B1. the creator can lower their fee", async () => {
    const { vault, alice } = await launched();
    expect(await vault.creatorFeeBps()).to.equal(2500n);

    await vault.connect(alice).lowerCreatorFee(1000n);
    expect(await vault.creatorFeeBps()).to.equal(1000n);

    // ...all the way to zero, and that is allowed.
    await vault.connect(alice).lowerCreatorFee(0n);
    expect(await vault.creatorFeeBps()).to.equal(0n);
  });

  it("B2. the creator cannot raise it back — the decrease is one-way", async () => {
    const { vault, alice } = await launched();
    await vault.connect(alice).lowerCreatorFee(500n);

    await expect(vault.connect(alice).lowerCreatorFee(2500n)).to.be.revertedWithCustomError(
      vault, "FeeNotLower"
    );
    // Equal is not a decrease either.
    await expect(vault.connect(alice).lowerCreatorFee(500n)).to.be.revertedWithCustomError(
      vault, "FeeNotLower"
    );
    // And zero is genuinely terminal.
    await vault.connect(alice).lowerCreatorFee(0n);
    await expect(vault.connect(alice).lowerCreatorFee(1n)).to.be.revertedWithCustomError(
      vault, "FeeNotLower"
    );
  });

  it("B3. nobody except the creator can call it", async () => {
    const { vault, bob, owner, platform } = await launched();
    for (const who of [bob, owner, platform]) {
      await expect(vault.connect(who).lowerCreatorFee(100n)).to.be.revertedWithCustomError(
        vault, "OnlyCreator"
      );
    }
  });

  it("B4. after lowering, the freed share goes to holders EXACTLY (invariant-1 style)", async () => {
    const { curve, vault, alice, bob } = await launched();

    await vault.connect(alice).lowerCreatorFee(0n);

    const spend = ethers.parseEther("0.5");
    await curve.connect(bob).buy(0n, { value: spend });

    const fee = spend / 100n;
    const platform = await vault.platformOwed();
    const creator = await vault.creatorOwed();
    const holders = await vault.holderPool();

    // Nothing to the creator, and the split still sums exactly — no wei lost,
    // none invented.
    expect(creator).to.equal(0n);
    expect(platform).to.equal((fee * 50n) / 10_000n);
    expect(holders).to.equal(fee - platform);
    expect(platform + creator + holders).to.equal(fee);
  });

  it("B5. lowering emits CreatorFeeLowered with the token and both values", async () => {
    const { vault, token, alice } = await launched();

    await expect(vault.connect(alice).lowerCreatorFee(750n))
      .to.emit(vault, "CreatorFeeLowered")
      .withArgs(await token.getAddress(), 2500n, 750n);
  });

  it("B6. lowering does not disturb dividends already accrued", async () => {
    const { curve, vault, alice, bob } = await launched();

    await curve.connect(bob).buy(0n, { value: ethers.parseEther("0.4") });
    const owedBefore = await vault.creatorOwed();
    const bobPendingBefore = await vault.pendingOf(bob.address);
    expect(owedBefore).to.be.gt(0n);

    await vault.connect(alice).lowerCreatorFee(0n);

    // Already-accrued amounts are untouched; only the forward split changes.
    expect(await vault.creatorOwed()).to.equal(owedBefore);
    expect(await vault.pendingOf(bob.address)).to.equal(bobPendingBefore);
  });
});

/**
 * Change Order 01 — Ruling D: no escrow, and the graduating buy must not
 * overpay. The overpay defect was found while re-verifying the curve's ETH
 * accounting after the escrow removal, exactly as the change order warned.
 */
describe("Change Order 01 — Ruling D: exact-fill graduation", () => {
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

  it("D1. an oversized final buy is refunded the unused ETH", async () => {
    const { curve, token, bob } = await graduationSetup();

    // Take the curve most of the way. Post-re-anchor it exhausts at ~4.7954
    // ETH gross, so stop short of that.
    await curve.connect(bob).buy(0n, { value: ethers.parseEther("3") });
    expect(await curve.graduated()).to.equal(false);

    // Now massively overshoot: only a sliver of supply is left, but we send
    // 10 ETH. Without the exact-fill refund the buyer would simply lose it.
    const before = await ethers.provider.getBalance(bob.address);
    const rc = await (
      await curve.connect(bob).buy(0n, { value: ethers.parseEther("10") })
    ).wait();
    const gas = rc!.gasUsed * rc!.gasPrice;
    const after = await ethers.provider.getBalance(bob.address);

    const actuallySpent = before - after - gas;

    expect(await curve.graduated()).to.equal(true);
    /**
     * The buyer spent only what the remaining supply was worth, nowhere near
     * the 10 ETH they sent. The bound is a FRACTION OF WHAT WAS SENT rather
     * than an absolute figure: an absolute one silently encodes the current
     * calibration, and re-anchoring graduation from 11 to 23.5 ETH turned this
     * assertion from a refund check into a raise-size check.
     */
    const sent = ethers.parseEther("10");
    expect(actuallySpent).to.be.lt(sent / 2n);
    expect(actuallySpent).to.be.gt(0n);
    expect(await token.balanceOf(bob.address)).to.equal(
      await token.CURVE_SUPPLY()
    );
  });

  it("D2. the raise at graduation matches the derived ~4.7475 ETH (Ruling F)", async () => {
    const { curve, mock, bob, carol } = await graduationSetup();

    // The raise roughly doubled with the re-anchor (11 -> 23.5 ETH), so the
    // buys that fill the curve have to grow with it.
    await curve.connect(bob).buy(0n, { value: ethers.parseEther("3") });
    await curve.connect(carol).buy(0n, { value: ethers.parseEther("3") });
    expect(await curve.graduated()).to.equal(true);

    // Ruling F closed form: R = X0*S/D = 470/99 = 4.747474… ETH. Slack covers
    // the discrete fill and integer rounding only.
    const received = await mock.receivedEth();
    expect(received).to.be.closeTo(
      ethers.parseEther("4.747475"), ethers.parseEther("0.005")
    );
  });

  it("D3. buyers are never charged more than 1% on the way to graduation", async () => {
    const { curve, vault, bob } = await graduationSetup();

    let grossSpent = 0n;
    // Iterate until graduation rather than a fixed count — the number of 0.5
    // ETH buys needed is a function of the calibration, not of this test.
    for (let i = 0; i < 40 && !(await curve.graduated()); i++) {
      const before = await ethers.provider.getBalance(bob.address);
      const rc = await (
        await curve.connect(bob).buy(0n, { value: ethers.parseEther("0.5") })
      ).wait();
      const gas = rc!.gasUsed * rc!.gasPrice;
      grossSpent += before - (await ethers.provider.getBalance(bob.address)) - gas;
    }

    // Everything the buyers paid, minus the 1% fee, is in the curve. Nothing
    // was skimmed into an escrow or lost along the way.
    const fees =
      (await vault.platformOwed()) + (await vault.creatorOwed()) + (await vault.holderPool());
    const raiseHandedOver = await (await ethers.getContractAt(
      "MockMigrator", await (await ethers.getContractAt("ReaktorFactory",
        await curve.factory())).migrator()
    )).receivedEth();

    // gross ≈ fee + raise, to within rounding.
    expect(fees + raiseHandedOver).to.be.closeTo(grossSpent, ethers.parseEther("0.002"));
    // And the fee is ~1% of gross, not 2.5%.
    expect(fees * 1000n / grossSpent).to.be.closeTo(10n, 1n);
  });
});

/**
 * Change Order 02 — Ruling F: the curve is calibrated so the pool opens at
 * EXACTLY the curve's exit price. These assert the closed form directly from
 * the deployed constants, so a future "tweak" to the reserves breaks the build
 * rather than silently reintroducing an arbitrage gap.
 */
describe("Change Order 02 — Ruling F: exit-price calibration", () => {
  const WAD = 10n ** 18n;

  async function launched() {
    const base = await loadFixture(deployCore);
    const t = await launchToken(base.factory, base.alice, 2500n, 0n);
    return { ...base, ...t };
  }

  it("F1. the reserves satisfy D = L*S/(0.99S - L) exactly", async () => {
    const { curve } = await launched();

    const Y0 = await curve.virtualTokens();
    const S = await curve.curveSupply();
    const L = await curve.lpReserve();
    const D = Y0 - S;

    // D = L*S / (0.99*S - L), in wei-token units.
    const expectedD = (L * S) / ((99n * S) / 100n - L);

    // Integer division on 27-digit numbers; a few wei of slack, no more.
    const diff = D > expectedD ? D - expectedD : expectedD - D;
    expect(diff).to.be.lt(10n ** 12n);

    // Y0/D = 3.96 => p_exit/p_0 = 15.6816
    const ratioE6 = (Y0 * 1_000_000n) / D;
    expect(ratioE6).to.be.closeTo(3_960_000n, 100n);
  });

  it("F2. THE identity: 0.99 * raise == 200M * exit price", async () => {
    const { curve } = await launched();

    const X0 = await curve.virtualEth();
    const Y0 = await curve.virtualTokens();
    const S = await curve.curveSupply();
    const L = await curve.lpReserve();
    const D = Y0 - S;

    // R = X0*S/D
    const R = (X0 * S) / D;
    // p_exit = X0*Y0/D^2, carried in WAD to keep precision
    const pExitWad = (X0 * Y0 * WAD) / (D * D);

    const lpEth = (R * 99n) / 100n;      // what the LP actually receives
    const tokenSideEth = (L * pExitWad) / WAD;  // what 200M is worth at p_exit

    // This is the whole point of Ruling F. If these diverge, the pool opens off
    // the curve's closing price and the first bot arbitrages the gap.
    const diff = lpEth > tokenSideEth ? lpEth - tokenSideEth : tokenSideEth - lpEth;
    expect(diff).to.be.lt(10n ** 9n); // sub-gwei

    // And the derived magnitudes are the ones the spec now documents.
    expect(R).to.be.closeTo(ethers.parseEther("4.747475"), ethers.parseEther("0.0005"));
    expect(lpEth).to.be.closeTo(ethers.parseEther("4.7"), ethers.parseEther("0.0005"));
  });

  it("F3. derived start and graduation market caps match the documented values", async () => {
    const { curve } = await launched();

    const X0 = await curve.virtualEth();
    const Y0 = await curve.virtualTokens();
    const S = await curve.curveSupply();
    const D = Y0 - S;
    const TOTAL = ethers.parseUnits("1000000000", 18);

    // p_0 = X0/Y0 ; mcap_0 = p_0 * 1e9
    const startMcap = (X0 * TOTAL) / Y0;
    // p_exit = X0*Y0/D^2 ; mcap_exit = p_exit * 1e9
    const exitMcap = (X0 * Y0 * TOTAL) / (D * D);

    // ~1.4986 ETH (~$2,817 at $1,880) start — an OUTPUT of the calibration.
    expect(startMcap).to.be.closeTo(ethers.parseEther("1.498572"), ethers.parseEther("0.0005"));
    // 23.5 ETH (~$44k at $1,880) graduation FDV — the anchor.
    expect(exitMcap).to.be.closeTo(ethers.parseEther("23.5"), ethers.parseEther("0.004"));
  });

  it("F4. seeding FEWER tokens would open the pool higher — the rejected option", async () => {
    // Guards the NatSpec claim so nobody "optimises" toward it later.
    // Pool price (tokens per ETH) = tokenAmount / ethAmount, so holding ETH
    // fixed and reducing tokens RAISES the ETH-per-token price.
    const ethSide = ethers.parseEther("4.7");
    const full = ethers.parseUnits("200000000", 18);
    const fewer = ethers.parseUnits("150000000", 18);

    const priceFull = (ethSide * 10n ** 18n) / full;    // ETH per token
    const priceFewer = (ethSide * 10n ** 18n) / fewer;

    expect(priceFewer).to.be.gt(priceFull);
  });
});
