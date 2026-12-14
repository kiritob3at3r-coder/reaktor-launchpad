import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture, time } from "@nomicfoundation/hardhat-network-helpers";
import { deployCore } from "./fixtures";

/**
 * CHANGE ORDER 06 — governance hygiene.
 *
 * G-1's claim is not "the deploy calls renounceRole". It is that AFTER the
 * deploy, the 48h timelock constrains **authority as well as timing** — that
 * nobody can quietly add themselves as a proposer and drive the protocol.
 * These tests try to break that, rather than asserting the happy path.
 *
 * The distinction matters because a timelock with a live DEFAULT_ADMIN_ROLE
 * still passes every "schedule, wait, execute" test you can write. The delay
 * works fine; it is the role set underneath it that is soft.
 */

const DELAY = 48 * 60 * 60;

async function deployTimelock() {
  const [owner, alice, bob] = await ethers.getSigners();
  const TL = await ethers.getContractFactory("ReaktorTimelock");
  const timelock = await TL.deploy(DELAY, [owner.address], [owner.address], owner.address);
  return { timelock, owner, alice, bob };
}

/** The post-deploy state: admin renounced, as 01-deploy-core.ts leaves it. */
async function renouncedFixture() {
  const f = await deployTimelock();
  const ADMIN = await f.timelock.DEFAULT_ADMIN_ROLE();
  await (await f.timelock.connect(f.owner).renounceRole(ADMIN, f.owner.address)).wait();
  return { ...f, ADMIN };
}

describe("CO6 — governance hygiene", () => {
  describe("G-1: the timelock's admin role is renounced", () => {
    /**
     * The invariant is "the timelock is its own ONLY admin", not "zero admins".
     *
     * OpenZeppelin's TimelockController grants DEFAULT_ADMIN_ROLE to
     * `address(this)` in its constructor and offers no way to remove it. Zero
     * admins is therefore unreachable — and undesirable: it would freeze the
     * role set forever, so a compromised proposer key could never be rotated.
     *
     * Sole-admin-is-self gives the property the finding actually wanted: roles
     * can still change, but only via a proposal that waits 48h in public.
     * Enumerability is what makes this checkable at all — plain AccessControl
     * can only answer "does THIS address hold it", which cannot express a
     * statement about everyone.
     */
    it("the timelock is its own only admin, and that is checkable by anyone", async () => {
      const { timelock, ADMIN } = await loadFixture(renouncedFixture);

      expect(await timelock.getRoleMemberCount(ADMIN)).to.equal(1n);
      expect((await timelock.getRoleMember(ADMIN, 0)).toLowerCase())
        .to.equal((await timelock.getAddress()).toLowerCase());
    });

    it("granting a role now requires the full 48h cycle — authority is delayed too", async () => {
      const { timelock, owner, alice } = await loadFixture(renouncedFixture);
      const PROPOSER = await timelock.PROPOSER_ROLE();
      const target = await timelock.getAddress();
      const data = timelock.interface.encodeFunctionData("grantRole", [PROPOSER, alice.address]);
      const salt = ethers.id("co6.grant.via.timelock");

      await (await timelock.connect(owner)
        .schedule(target, 0, data, ethers.ZeroHash, salt, DELAY)).wait();

      // Still nothing: scheduling is not granting.
      expect(await timelock.hasRole(PROPOSER, alice.address)).to.equal(false);
      await expect(
        timelock.connect(owner).execute(target, 0, data, ethers.ZeroHash, salt)
      ).to.be.reverted;

      await time.increase(DELAY + 60);
      await (await timelock.connect(owner)
        .execute(target, 0, data, ethers.ZeroHash, salt)).wait();
      expect(await timelock.hasRole(PROPOSER, alice.address)).to.equal(true);
    });

    it("the former admin cannot grant itself back", async () => {
      const { timelock, owner, ADMIN } = await loadFixture(renouncedFixture);
      await expect(
        timelock.connect(owner).grantRole(ADMIN, owner.address)
      ).to.be.revertedWithCustomError(timelock, "AccessControlUnauthorizedAccount");
    });

    it("no EOA can add a proposer directly — the only route is the 48h cycle", async () => {
      const { timelock, owner, alice } = await loadFixture(renouncedFixture);
      const PROPOSER = await timelock.PROPOSER_ROLE();

      for (const who of [owner, alice]) {
        await expect(
          timelock.connect(who).grantRole(PROPOSER, alice.address)
        ).to.be.revertedWithCustomError(timelock, "AccessControlUnauthorizedAccount");
      }
      expect(await timelock.hasRole(PROPOSER, alice.address)).to.equal(false);
    });

    it("no EOA can revoke the existing proposer directly either", async () => {
      const { timelock, owner, alice } = await loadFixture(renouncedFixture);
      const PROPOSER = await timelock.PROPOSER_ROLE();
      for (const who of [owner, alice]) {
        await expect(
          timelock.connect(who).revokeRole(PROPOSER, owner.address)
        ).to.be.revertedWithCustomError(timelock, "AccessControlUnauthorizedAccount");
      }
      expect(await timelock.hasRole(PROPOSER, owner.address)).to.equal(true);
    });

    it("the timelock is still fully drivable — renouncing did not brick it", async () => {
      const { timelock, owner } = await loadFixture(renouncedFixture);
      // A no-op call on the timelock itself; enough to prove schedule+execute.
      const data = timelock.interface.encodeFunctionData("getMinDelay");
      const salt = ethers.id("co6.drivable");
      const target = await timelock.getAddress();

      await (await timelock.connect(owner)
        .schedule(target, 0, data, ethers.ZeroHash, salt, DELAY)).wait();
      await time.increase(DELAY + 60);
      await expect(
        timelock.connect(owner).execute(target, 0, data, ethers.ZeroHash, salt)
      ).to.not.be.reverted;
    });

    /**
     * The regression this closes. With the admin role retained, one key can
     * hand proposer+executor to an arbitrary address instantly — no delay, no
     * notice. This test documents that power by exercising it BEFORE the
     * renounce, so the value of removing it is explicit rather than implied.
     */
    it("BEFORE renouncing, the admin could grant roles instantly (the bug)", async () => {
      const { timelock, owner, alice } = await loadFixture(deployTimelock);
      const PROPOSER = await timelock.PROPOSER_ROLE();

      await (await timelock.connect(owner).grantRole(PROPOSER, alice.address)).wait();
      expect(await timelock.hasRole(PROPOSER, alice.address)).to.equal(true);
      // No delay was involved at all — that is the whole finding.
    });
  });

  /**
   * O-2 — the production governance cycle, against a REAL factory.
   *
   * `scripts/26-governance-rehearsal.ts` runs this same sequence against the
   * devnet on every rebuild. This copy runs on every `npm test`, so the path
   * cannot rot between rebuilds — and it is the reason the finding existed:
   * before CO6 the devnet left the factory on an EOA, so nothing anywhere
   * exercised a timelock-owned factory until mainnet.
   *
   * The load-bearing assertion is the EARLY EXECUTION FAILING. A rehearsal
   * that only shows schedule -> wait -> execute would pass identically against
   * a zero-delay timelock, or against no timelock at all.
   */
  describe("O-2: the production ownership path, end to end", () => {
    async function timelockOwnedFactory() {
      const f = await deployCore();
      await (await f.factory.connect(f.owner).transferOwnership(await f.timelock.getAddress())).wait();
      const ADMIN = await f.timelock.DEFAULT_ADMIN_ROLE();
      await (await f.timelock.connect(f.owner).renounceRole(ADMIN, await f.owner.getAddress())).wait();
      return { ...f, ADMIN };
    }

    it("schedule -> cannot execute early -> 48h -> execute -> it took effect", async () => {
      const { factory, timelock, owner } = await loadFixture(timelockOwnedFactory);

      expect((await factory.owner()).toLowerCase())
        .to.equal((await timelock.getAddress()).toLowerCase());

      // The owner can no longer touch the factory directly. This is the whole
      // point of the transfer, and it is what a devnet on an EOA never proved.
      await expect(factory.connect(owner).setCreationFee(1n))
        .to.be.revertedWithCustomError(factory, "OwnableUnauthorizedAccount");

      const original: bigint = await factory.creationFeeWei();
      const probe = original + 1n;
      const target = await factory.getAddress();
      const data = factory.interface.encodeFunctionData("setCreationFee", [probe]);
      const salt = ethers.id("co6.rehearsal");

      await (await timelock.connect(owner)
        .schedule(target, 0, data, ethers.ZeroHash, salt, DELAY)).wait();

      const opId = await timelock.hashOperation(target, 0, data, ethers.ZeroHash, salt);
      expect(await timelock.isOperationPending(opId)).to.equal(true);
      expect(await timelock.isOperationReady(opId)).to.equal(false);

      // THE assertion: the delay is real.
      await expect(
        timelock.connect(owner).execute(target, 0, data, ethers.ZeroHash, salt)
      ).to.be.reverted;
      expect(await factory.creationFeeWei()).to.equal(original);

      await time.increase(DELAY + 60);
      expect(await timelock.isOperationReady(opId)).to.equal(true);

      await (await timelock.connect(owner)
        .execute(target, 0, data, ethers.ZeroHash, salt)).wait();
      expect(await factory.creationFeeWei()).to.equal(probe);
      expect(await timelock.isOperationDone(opId)).to.equal(true);
    });

    it("a non-proposer cannot schedule anything at all", async () => {
      const { factory, timelock, alice } = await loadFixture(timelockOwnedFactory);
      const target = await factory.getAddress();
      const data = factory.interface.encodeFunctionData("setCreationFee", [1n]);
      await expect(
        timelock.connect(alice).schedule(target, 0, data, ethers.ZeroHash, ethers.id("x"), DELAY)
      ).to.be.revertedWithCustomError(timelock, "AccessControlUnauthorizedAccount");
    });

    it("a proposal cannot smuggle in a shorter delay", async () => {
      const { factory, timelock, owner } = await loadFixture(timelockOwnedFactory);
      const target = await factory.getAddress();
      const data = factory.interface.encodeFunctionData("setCreationFee", [1n]);
      await expect(
        timelock.connect(owner)
          .schedule(target, 0, data, ethers.ZeroHash, ethers.id("short"), DELAY - 1)
      ).to.be.revertedWithCustomError(timelock, "TimelockInsufficientDelay");
    });
  });

  describe("G-1: the 48h floor still cannot be dialled down", () => {
    it("a shorter delay is rejected in the constructor", async () => {
      const [owner] = await ethers.getSigners();
      const TL = await ethers.getContractFactory("ReaktorTimelock");
      await expect(
        TL.deploy(DELAY - 1, [owner.address], [owner.address], owner.address)
      ).to.be.revertedWithCustomError(TL, "DelayTooShort");
    });

    it("updateDelay is only reachable through the timelock's own 48h cycle", async () => {
      const { timelock, owner } = await loadFixture(renouncedFixture);
      // Direct call fails: only the timelock may call itself.
      await expect(timelock.connect(owner).updateDelay(1)).to.be.reverted;
    });
  });
});
