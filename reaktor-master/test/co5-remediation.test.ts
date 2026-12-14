import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import { deployCore, launchToken, CREATION_FEE } from "./fixtures";

/**
 * CHANGE ORDER 05 — audit remediation.
 *
 * One block per finding from the 2026-08-14 audit. Each test's job is to prove
 * the specific failure the finding described is now IMPOSSIBLE, not merely that
 * the new code runs.
 *
 * The distinction matters most for C1. "setHook works" proves nothing; what has
 * to be proved is that setting a hook which disagrees with the migrator — the
 * exact move that would brick every graduated token — now reverts.
 */

const SIG7 = "createToken(string,string,string,uint256,uint256,uint256,uint256)";
const SIG6 = "createToken(string,string,string,uint256,uint256,uint256)";

describe("CO5 C1 — the periphery cannot be set into an inconsistent state", () => {
  async function periphery() {
    const base = await loadFixture(deployCore);
    const Locker = await ethers.getContractFactory("MockLocker");
    const Mig = await ethers.getContractFactory("MockPairedMigrator");

    // A correctly-paired triple: locker names the migrator, migrator names the
    // locker, and the migrator carries the hook it will bake into pool keys.
    const hookA = ethers.Wallet.createRandom().address;
    const lockerA = await Locker.deploy();
    const migA = await Mig.deploy(await lockerA.getAddress(), hookA);
    await lockerA.setMigrator(await migA.getAddress());

    return { ...base, Locker, Mig, hookA, lockerA, migA };
  }

  it("rejects a migrator whose locker does not name it — the CO3 incident, on chain", async () => {
    const { factory, owner, Locker, Mig } = await periphery();

    // The exact shape of the CO3 failure: a migrator deployed fresh while the
    // locker still points at the previous one. The locker's `migrator` is
    // immutable, so this pairing can never be repaired after the fact.
    const orphanLocker = await Locker.deploy();
    await orphanLocker.setMigrator(ethers.Wallet.createRandom().address);
    const orphan = await Mig.deploy(
      await orphanLocker.getAddress(), ethers.Wallet.createRandom().address
    );

    await expect(factory.connect(owner).setMigrator(await orphan.getAddress()))
      .to.be.revertedWithCustomError(factory, "MigratorLockerMismatch");
  });

  it("accepts a correctly paired migrator", async () => {
    const { factory, owner, migA } = await periphery();
    await expect(factory.connect(owner).setMigrator(await migA.getAddress())).to.not.be.reverted;
    expect(await factory.migrator()).to.equal(await migA.getAddress());
  });

  it("rejects a hook that disagrees with the migrator — the finding that brick trading", async () => {
    const { factory, owner, migA } = await periphery();
    await factory.connect(owner).setMigrator(await migA.getAddress());

    /**
     * This is C1(a). A v4 PoolKey is immutable and the hook is part of its
     * identity, so pools already opened keep the OLD hook. The vault authorises
     * fee sources against `factory.hook()`, and ReaktorHook calls routeFee
     * inside _beforeSwap with no try/catch — so pointing `hook` at anything the
     * migrator did not encode makes every swap on every graduated token revert.
     * It must be impossible, not merely discouraged.
     */
    const wrong = ethers.Wallet.createRandom().address;
    await expect(factory.connect(owner).setHook(wrong))
      .to.be.revertedWithCustomError(factory, "HookMigratorMismatch");
  });

  it("accepts the hook the migrator actually encodes", async () => {
    const { factory, owner, migA, hookA } = await periphery();
    await factory.connect(owner).setMigrator(await migA.getAddress());
    await expect(factory.connect(owner).setHook(hookA)).to.not.be.reverted;
    expect(await factory.hook()).to.equal(hookA);
    expect(await factory.peripheryConsistent()).to.equal(true);
  });

  it("setPeriphery validates the whole triple atomically", async () => {
    const { factory, owner, Locker, Mig, migA, hookA } = await periphery();

    // A mismatched hook inside the atomic call is refused too — the atomic path
    // is not a way around the individual checks.
    await expect(
      factory.connect(owner).setPeriphery(
        await migA.getAddress(), ethers.Wallet.createRandom().address, ethers.ZeroAddress
      )
    ).to.be.revertedWithCustomError(factory, "HookMigratorMismatch");

    await expect(
      factory.connect(owner).setPeriphery(await migA.getAddress(), hookA, ethers.ZeroAddress)
    ).to.not.be.reverted;
    expect(await factory.peripheryConsistent()).to.equal(true);

    // And moving to a whole new triple in ONE call — which is why the atomic
    // form was kept. Doing it as two separate timelock operations leaves a
    // window where the factory authorises a hook no live migrator encodes.
    const hookB = ethers.Wallet.createRandom().address;
    const lockerB = await Locker.deploy();
    const migB = await Mig.deploy(await lockerB.getAddress(), hookB);
    await lockerB.setMigrator(await migB.getAddress());

    await expect(
      factory.connect(owner).setPeriphery(await migB.getAddress(), hookB, ethers.ZeroAddress)
    ).to.not.be.reverted;
    expect(await factory.peripheryConsistent()).to.equal(true);
  });

  it("only the owner can touch any of the three", async () => {
    const { factory, bob, migA, hookA } = await periphery();
    for (const call of [
      factory.connect(bob).setMigrator(await migA.getAddress()),
      factory.connect(bob).setHook(hookA),
      factory.connect(bob).setPoolManager(hookA),
      factory.connect(bob).setPeriphery(await migA.getAddress(), hookA, ethers.ZeroAddress),
    ]) {
      await expect(call).to.be.reverted;
    }
  });
});

describe("CO5 C2 — the factory behind the timelock", () => {
  it("once owned by the timelock, no owner action can be taken directly", async () => {
    const { factory, owner, timelock } = await loadFixture(deployCore);
    await factory.connect(owner).transferOwnership(await timelock.getAddress());

    /**
     * The point of the change, stated as a test: the human who deployed this
     * can still PROPOSE anything, and can no longer DO anything instantly. A
     * compromised key buys 48 hours of public warning rather than a surprise.
     */
    await expect(factory.connect(owner).setCreationFee(1n)).to.be.reverted;
    await expect(factory.connect(owner).setPoolManager(owner.address)).to.be.reverted;
    await expect(factory.connect(owner).proposePlatformWallet(owner.address)).to.be.reverted;
    expect(await factory.owner()).to.equal(await timelock.getAddress());
  });

  it("the timelock enforces the full 48 hours before it can execute", async () => {
    const { factory, owner, timelock } = await loadFixture(deployCore);
    await factory.connect(owner).transferOwnership(await timelock.getAddress());

    const data = factory.interface.encodeFunctionData("setCreationFee", [12345n]);
    const target = await factory.getAddress();
    const salt = ethers.ZeroHash;
    const delay = await timelock.getMinDelay();
    expect(delay, "the delay is a product promise, not a deploy-time option")
      .to.equal(48n * 60n * 60n);

    await timelock.connect(owner).schedule(target, 0, data, ethers.ZeroHash, salt, delay);
    // Executing before the delay elapses must fail.
    await expect(
      timelock.connect(owner).execute(target, 0, data, ethers.ZeroHash, salt)
    ).to.be.reverted;
    expect(await factory.creationFeeWei()).to.not.equal(12345n);

    await ethers.provider.send("evm_increaseTime", [48 * 60 * 60 + 1]);
    await ethers.provider.send("evm_mine", []);
    await timelock.connect(owner).execute(target, 0, data, ethers.ZeroHash, salt);
    expect(await factory.creationFeeWei()).to.equal(12345n);
  });
});

describe("CO5 C3 — the platform wallet must prove it can receive ETH", () => {
  it("a contract that rejects ETH cannot become the platform wallet", async () => {
    const { factory, owner } = await loadFixture(deployCore);
    const bad = await (await ethers.getContractFactory("EthRejector")).deploy();

    await factory.connect(owner).proposePlatformWallet(await bad.getAddress());

    /**
     * Before CO5 this succeeded, and the consequence only appeared later:
     * sweepCreator pays the withholding to the platform wallet BEFORE the
     * creator, so every creator in the system would have been unpayable.
     */
    await expect(bad.acceptWalletWithProbe(await factory.getAddress(), { value: 1n }))
      .to.be.reverted;
    expect(await factory.platformWallet()).to.not.equal(await bad.getAddress());
  });

  it("the accept call must actually carry the probe", async () => {
    const { factory, owner, bob } = await loadFixture(deployCore);
    await factory.connect(owner).proposePlatformWallet(bob.address);
    await expect(factory.connect(bob).acceptPlatformWallet({ value: 0n }))
      .to.be.revertedWithCustomError(factory, "ProbeRequired");
  });

  it("an ordinary wallet accepts, and gets its probe wei back", async () => {
    const { factory, owner, bob } = await loadFixture(deployCore);
    await factory.connect(owner).proposePlatformWallet(bob.address);

    const before = await ethers.provider.getBalance(bob.address);
    const rc = await (await factory.connect(bob).acceptPlatformWallet({ value: 1n })).wait();
    const after = await ethers.provider.getBalance(bob.address);

    expect(await factory.platformWallet()).to.equal(bob.address);
    // The probe is returned, so the only cost is gas — the factory keeps nothing.
    expect(after).to.equal(before - rc!.gasUsed * rc!.gasPrice);
    expect(await ethers.provider.getBalance(await factory.getAddress())).to.equal(0n);
  });
});

describe("CO5 C4 — the creation fee is paid last", () => {
  it("the platform wallet is paid AFTER the initial buy and the cap check", async () => {
    const { factory, owner, alice } = await loadFixture(deployCore);
    const spy = await (await ethers.getContractFactory("CreationFeeSpy")).deploy();

    await factory.connect(owner).proposePlatformWallet(await spy.getAddress());
    await spy.acceptWalletWithProbe(await factory.getAddress(), { value: 1n });

    const initial = ethers.parseEther("0.05");
    await factory.connect(alice)[SIG6](
      "Spy", "SPY", "ipfs://x", 2500n, initial, 100n,
      { value: CREATION_FEE + initial }
    );

    /**
     * The spy records the factory's `tokenCount` at the moment it was paid.
     * Under the old ordering the fee arrived while the token was half-created;
     * what actually distinguishes the two orderings observably is that the
     * creator's position now already exists when the platform is paid.
     */
    expect(await spy.wasPaid()).to.equal(true);
    const token = await factory.allTokens(0);
    const vault = await ethers.getContractAt("ReaktorVault", await factory.vaultForToken(token));
    expect(await spy.holderPoolAtPayment(), "the buy had already routed its fee")
      .to.be.gt(0n);
    expect(await vault.holderPool()).to.be.gt(0n);
  });
});

describe("CO5 C5 — the initial buy carries a slippage bound", () => {
  it("an unreachable bound reverts the whole launch", async () => {
    const { factory, alice } = await loadFixture(deployCore);
    const initial = ethers.parseEther("0.05");

    await expect(
      factory.connect(alice)[SIG7](
        "Slip", "SLIP", "ipfs://x", 2500n, initial, 100n,
        ethers.parseUnits("900000000", 18),          // more than the curve holds
        { value: CREATION_FEE + initial }
      )
    ).to.be.reverted;

    expect(await factory.tokenCount(), "a failed bound must leave NO token behind")
      .to.equal(0n);
  });

  it("a satisfiable bound launches normally", async () => {
    const { factory, alice } = await loadFixture(deployCore);
    const initial = ethers.parseEther("0.05");
    await expect(
      factory.connect(alice)[SIG7](
        "Slip", "SLIP", "ipfs://x", 2500n, initial, 100n, 1n,
        { value: CREATION_FEE + initial }
      )
    ).to.not.be.reverted;
    expect(await factory.tokenCount()).to.equal(1n);
  });

  it("the older overloads are unchanged — no integrator breaks", async () => {
    const { factory, alice } = await loadFixture(deployCore);
    await expect(
      factory.connect(alice)[SIG6]("A", "A", "ipfs://x", 2500n, 0n, 100n, { value: CREATION_FEE })
    ).to.not.be.reverted;
    await expect(
      factory.connect(alice)["createToken(string,string,string,uint256,uint256)"](
        "B", "B", "ipfs://x", 2500n, 0n, { value: CREATION_FEE }
      )
    ).to.not.be.reverted;
    expect(await factory.tokenCount()).to.equal(2n);
  });
});

describe("CO5 L3 / L6 — bounds and checked casts", () => {
  it("curve params outside the documented band are refused", async () => {
    const { factory, owner } = await loadFixture(deployCore);
    const vE = await factory.virtualEth();
    const vT = await factory.virtualTokens();

    for (const bad of [0n, ethers.parseEther("0.0001"), ethers.parseEther("100000")]) {
      await expect(factory.connect(owner).setCurveParams(vE, vT, bad))
        .to.be.revertedWithCustomError(factory, "ParamOutOfBounds");
    }
    await expect(factory.connect(owner).setCurveParams(0n, vT, ethers.parseEther("23.5")))
      .to.be.revertedWithCustomError(factory, "ParamOutOfBounds");

    // Inside the band still works — the guardrail is against a fat-fingered
    // decimal, not against recalibrating.
    await expect(factory.connect(owner).setCurveParams(vE, vT, ethers.parseEther("23.5")))
      .to.not.be.reverted;
  });

  it("vHalfMultiple is bounded too", async () => {
    const { factory, owner } = await loadFixture(deployCore);
    await expect(factory.connect(owner).setVHalfMultiple(0n))
      .to.be.revertedWithCustomError(factory, "ParamOutOfBounds");
    await expect(factory.connect(owner).setVHalfMultiple(1001n))
      .to.be.revertedWithCustomError(factory, "ParamOutOfBounds");
    await expect(factory.connect(owner).setVHalfMultiple(20n)).to.not.be.reverted;
    expect(await factory.vHalfMultiple()).to.equal(20n);
  });

  it("the epoch counter still advances normally with the checked cast", async () => {
    const { factory, owner, alice, bob, carol } = await loadFixture(deployCore);
    const v = await factory.virtualEth();
    const vt = await factory.virtualTokens();
    await factory.connect(owner).setCurveParams(v, vt, ethers.parseEther("0.1"));
    await factory.connect(owner).setVHalfMultiple(1n);

    const t = await launchToken(factory, alice, 2500n, 0n);
    await t.curve.connect(bob).buy(0n, { value: ethers.parseEther("0.5") });
    const before = await t.vault.epoch();

    // Churn rather than straight buys: the curve would graduate long before a
    // frame advanced otherwise. A sell adds its gross to logM exactly as a buy
    // does, so round trips age the clock without filling the curve.
    const curveAddr = await t.curve.getAddress();
    for (let i = 0; i < 8; i++) {
      await t.curve.connect(carol).buy(0n, { value: ethers.parseEther("0.5") });
      const bal = await t.token.balanceOf(carol.address);
      await t.token.connect(carol).approve(curveAddr, bal);
      await t.curve.connect(carol).sell(bal, 0n);
    }
    expect(await t.vault.epoch(), "frames still advance").to.be.gt(before);
  });
});
