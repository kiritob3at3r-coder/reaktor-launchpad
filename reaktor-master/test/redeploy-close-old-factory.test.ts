import { expect } from "chai";
import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";

/**
 * REDEPLOY step 7 — THE OLD-FACTORY CLOSURE, PROVEN BEFORE IT IS PROPOSED.
 *
 * `deployments/archive/v1.0.0/close-old-factory.json` carries two Safe
 * Transaction Builder batches that raise the v1.0.0 factory's creation fee to
 * 100 ETH. Nothing in it has been sent, and it will be sent by hand through a
 * 48-hour timelock — so there is exactly one chance to get the calldata right,
 * and the mistake would surface two days after the first signature.
 *
 * This replays BOTH BATCHES, BYTE FOR BYTE AS WRITTEN IN THAT FILE, against
 * the REAL deployed timelock and the REAL deployed factory on a fork of chain
 * 4663. Not a re-encoded equivalent: the test reads the `data` fields out of
 * the JSON and sends those, so what is proven is the artifact and not the
 * generator's intent.
 *
 * The owner Safe is impersonated rather than driven through its 2-of-3 logic.
 * That is the right scope: the multisig's own correctness is not what is in
 * question, the timelock's and the factory's response to this calldata is.
 *
 * FORK ONLY. Without a fork there is no deployed v1.0.0 to act on, so these
 * skip rather than silently testing a freshly deployed stand-in.
 */

const ARTIFACT = path.join(__dirname, "..", "deployments", "archive", "v1.0.0", "close-old-factory.json");
const IS_FORK = process.env.FORK === "true";

describe("REDEPLOY step 7 — closing the v1.0.0 factory (prepared, not sent)", function () {
  this.timeout(300_000);

  let spec: any;
  before(function () {
    if (!IS_FORK) {
      console.log("      (skipped — needs FORK=true; there is no deployed v1.0.0 otherwise)");
      this.skip();
    }
    spec = JSON.parse(fs.readFileSync(ARTIFACT, "utf8"));
  });

  /**
   * Mine one block before reading anything.
   *
   * A call AT the fork block is "historical" to Hardhat, and chain 4663 has no
   * hardfork activation history shipped with Hardhat — so the first `eth_call`
   * fails with "No known hardfork for execution on historical block" rather
   * than with anything to do with this test. The v4 suite solves it the same
   * way after its own resets.
   */
  beforeEach(async function () {
    if (!IS_FORK) this.skip();
    await ethers.provider.send("evm_mine", []);
  });

  it("the two batches agree on target, value, data, predecessor and salt", () => {
    const tl = new ethers.Interface([
      "function schedule(address target, uint256 value, bytes data, bytes32 predecessor, bytes32 salt, uint256 delay)",
      "function execute(address target, uint256 value, bytes payload, bytes32 predecessor, bytes32 salt)",
    ]);
    const s = tl.decodeFunctionData("schedule", spec.batches.schedule.transactions[0].data);
    const e = tl.decodeFunctionData("execute", spec.batches.executeAfter48h.transactions[0].data);

    /**
     * THE FAILURE THIS RULES OUT. The timelock hashes
     * (target, value, data, predecessor, salt) into an operation id. If the
     * execute batch carries even one different byte, `schedule` succeeds, the
     * Safe waits 48 hours, and `execute` then reverts with
     * `TimelockUnexpectedOperationState` — pointing at the wrong thing.
     */
    expect(e[0], "target").to.equal(s[0]);
    expect(e[1], "value").to.equal(s[1]);
    expect(e[2], "payload").to.equal(s[2]);
    expect(e[3], "predecessor").to.equal(s[3]);
    expect(e[4], "salt").to.equal(s[4]);

    expect(s[0]).to.equal(spec.contracts.oldFactory);
    expect(s[2]).to.equal(spec.operation.calldata);
    expect(s[5], "the scheduled delay").to.equal(BigInt(spec.operation.delaySeconds));
    for (const b of [spec.batches.schedule, spec.batches.executeAfter48h]) {
      expect(b.transactions[0].to, "both batches address the OLD timelock")
        .to.equal(spec.contracts.oldTimelock);
      expect(b.transactions[0].value).to.equal("0");
      expect(b.chainId).to.equal("4663");
    }
  });

  it("schedule, wait 48h, execute — and then the old factory demands 100 ETH", async () => {
    const factoryAddr: string = spec.contracts.oldFactory;
    const timelockAddr: string = spec.contracts.oldTimelock;
    const safeAddr: string = spec.contracts.ownerSafe;

    // These must be the real deployed contracts, not empty addresses.
    for (const [name, a] of [["factory", factoryAddr], ["timelock", timelockAddr], ["Safe", safeAddr]]) {
      expect(await ethers.provider.getCode(a), `${name} has code on chain`).to.not.equal("0x");
    }

    const factory = await ethers.getContractAt("ReaktorFactory", factoryAddr);
    const timelock = await ethers.getContractAt("ReaktorTimelock", timelockAddr);

    const feeBefore: bigint = await factory.creationFeeWei();
    const minDelay: bigint = await timelock.getMinDelay();
    expect(minDelay, "the real timelock's delay matches the artifact")
      .to.equal(BigInt(spec.operation.delaySeconds));
    expect(await factory.owner(), "the old factory is still owned by the old timelock")
      .to.equal(timelockAddr);

    await ethers.provider.send("hardhat_impersonateAccount", [safeAddr]);
    await ethers.provider.send("hardhat_setBalance", [safeAddr, "0x3635c9adc5dea00000"]);
    const safe = await ethers.getSigner(safeAddr);

    // ---- the schedule batch, verbatim ------------------------------------
    const sched = spec.batches.schedule.transactions[0];
    await (await safe.sendTransaction({ to: sched.to, data: sched.data, value: 0n })).wait();

    const opId: string = spec.operation.operationId;
    expect(await timelock.isOperationPending(opId), "the operation is pending").to.equal(true);
    expect(await timelock.isOperationReady(opId), "but NOT yet ready").to.equal(false);

    // ---- executing early must fail ---------------------------------------
    const exec = spec.batches.executeAfter48h.transactions[0];
    await expect(
      safe.sendTransaction({ to: exec.to, data: exec.data, value: 0n }),
      "the 48-hour delay is real"
    ).to.be.reverted;
    expect(await factory.creationFeeWei(), "and the fee is untouched").to.equal(feeBefore);

    // ---- wait out the delay ----------------------------------------------
    await ethers.provider.send("evm_increaseTime", [Number(minDelay) + 1]);
    await ethers.provider.send("evm_mine", []);
    expect(await timelock.isOperationReady(opId), "now ready").to.equal(true);

    // ---- the execute batch, verbatim -------------------------------------
    await (await safe.sendTransaction({ to: exec.to, data: exec.data, value: 0n })).wait();
    await ethers.provider.send("hardhat_stopImpersonatingAccount", [safeAddr]);

    expect(await timelock.isOperationDone(opId), "the operation is done").to.equal(true);

    const feeAfter: bigint = await factory.creationFeeWei();
    expect(feeAfter, "the creation fee is now 100 ETH").to.equal(BigInt(spec.operation.newCreationFeeWei));
    expect(feeAfter).to.equal(ethers.parseEther("100"));

    // ---- THE POINT: the factory is closed to new launches ----------------
    const [stranger] = await ethers.getSigners();
    const launch = (value: bigint, buy = 0n) =>
      factory.connect(stranger)[
        "createToken(string,string,string,uint256,uint256,uint256)"
      ]("Closed", "SHUT", "ipfs://x", 2500n, buy, 100n, { value });

    await expect(launch(feeBefore), "the OLD fee is no longer enough")
      .to.be.revertedWithCustomError(factory, "InsufficientCreationFee");
    await expect(launch(ethers.parseEther("99.999999999999999999")), "one wei short of 100 ETH")
      .to.be.revertedWithCustomError(factory, "InsufficientCreationFee");

    // 100 ETH still works — this closes the door, it does not brick the contract.
    await ethers.provider.send("hardhat_setBalance", [stranger.address, "0x56bc75e2d63100000000"]);
    await expect(launch(ethers.parseEther("100")), "100 ETH is still a valid launch")
      .to.not.be.reverted;

    console.log(`\n      OLD FACTORY CLOSED (on a fork — nothing was sent to mainnet)`);
    console.log(`        factory              ${factoryAddr}`);
    console.log(`        timelock             ${timelockAddr} (delay ${minDelay}s)`);
    console.log(`        creation fee before  ${ethers.formatEther(feeBefore)} ETH`);
    console.log(`        creation fee after   ${ethers.formatEther(feeAfter)} ETH`);
    console.log(`        early execute        reverted`);
    console.log(`        launch at old fee    reverted (InsufficientCreationFee)`);
    console.log(`        launch at 100 ETH    succeeded\n`);
  });
});
