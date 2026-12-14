import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";

/**
 * FORK-ONLY STAGE SETUP for the CO8 §6.1 deploy campaign.
 *
 *   npx hardhat run test/fork/00-setup-fork.ts --network localhost
 *
 * Run against a persistent `hardhat node --fork $RPC_URL`, before any
 * `deploy-mainnet.ts` run. It manufactures the three things a real stage has
 * and a fork does not:
 *
 *   1. A FUNDED, FRESH DEPLOYER. The fork's prefunded accounts are the
 *      well-known dev keys, which the L7 guard refuses by design — so the
 *      deployer is generated here and funded with `hardhat_setBalance`.
 *   2. A SAFE-LIKE CONTRACT at an address we control (§6.1). `FakeSafe`
 *      answers `getThreshold()` and `getOwners()` and nothing else.
 *   3. A FEE WALLET and a REFUND ADDRESS, both fresh EOAs.
 *
 * THE CHEATCODE IS WHY THIS FILE IS UNDER `test/`. `hardhat_setBalance` is
 * exactly what `scripts/lint-tx-paths.ts` forbids beneath `scripts/`, and
 * correctly: nothing on the deploy path may ever reach for one. A fork harness
 * is the one legitimate caller, so it lives here instead.
 *
 * Writes `fork-actors.json` to `FORK_WORK` for the driver to source. The
 * deployer key is written to that file because the driver must pass it to the
 * child process — `FORK_WORK` is a scratch directory outside both repos, the
 * key is generated per campaign and worthless, and it never enters the tree.
 */

async function main() {
  const work = process.env.FORK_WORK;
  if (!work) throw new Error("FORK_WORK is unset — the driver sets it to a scratch directory");

  const net = await ethers.provider.getNetwork();
  if (Number(net.chainId) !== 4663) {
    throw new Error(`the fork reports chain ${net.chainId}, expected 4663 — check FORK=true and the config's chainId`);
  }

  // A fork, confirmed as one: the canonical v4 must be present, which it can
  // only be if the state really came from 4663.
  const pm = "0x8366a39CC670B4001A1121B8F6A443A643e40951";
  if ((await ethers.provider.getCode(pm)) === "0x") {
    throw new Error(`no code at the v4 PoolManager — this is not a fork of chain 4663`);
  }

  const deployerKey = ethers.Wallet.createRandom().privateKey;
  const deployer = new ethers.Wallet(deployerKey, ethers.provider);
  const platformWallet = ethers.Wallet.createRandom().address;
  const refund = ethers.Wallet.createRandom().address;

  // 10 ETH: far more than the ~0.0013 the preflight asks for, so the balance
  // check is never the thing that fails in a campaign about something else.
  await ethers.provider.send("hardhat_setBalance", [
    deployer.address, "0x" + ethers.parseEther("10").toString(16),
  ]);

  const owners = [
    ethers.Wallet.createRandom().address,
    ethers.Wallet.createRandom().address,
    ethers.Wallet.createRandom().address,
  ];
  const [funder] = await ethers.getSigners();
  const Fake = await ethers.getContractFactory("FakeSafe", funder);
  const safe = await Fake.deploy(owners, 2);
  await safe.waitForDeployment();
  const safeAddr = await safe.getAddress();

  // Prove it answers what the preflight will ask, here rather than there.
  const probe = await ethers.getContractAt("FakeSafe", safeAddr);
  if ((await probe.getThreshold()) !== 2n) throw new Error("FakeSafe getThreshold() is not 2");
  if ((await probe.getOwners()).length !== 3) throw new Error("FakeSafe getOwners() is not 3 long");

  const out = {
    chainId: Number(net.chainId),
    forkBlock: await ethers.provider.getBlockNumber(),
    deployerKey, deployerAddress: deployer.address,
    ownerSafe: safeAddr, safeOwners: owners, safeThreshold: 2,
    platformWallet, refund,
  };
  fs.writeFileSync(path.join(work, "fork-actors.json"), JSON.stringify(out, null, 2), { mode: 0o600 });

  console.log(`  fork block        ${out.forkBlock}`);
  console.log(`  deployer          ${deployer.address}  (10 ETH, key in FORK_WORK only)`);
  console.log(`  FakeSafe          ${safeAddr}  threshold 2 of 3`);
  console.log(`  platform wallet   ${platformWallet}`);
  console.log(`  refund            ${refund}`);
}

main().catch((e) => { console.error(e.message); process.exit(1); });
