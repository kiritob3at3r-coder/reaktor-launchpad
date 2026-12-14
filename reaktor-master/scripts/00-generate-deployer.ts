import { ethers } from "ethers";
import { envUpsert } from "./lib/env";

/**
 * Generate a FRESH deployer keypair and write it to .env. (CO7 §4, CO8 §4.1)
 *
 *   npx ts-node scripts/00-generate-deployer.ts dryrun|mainnet
 *
 * WHY NOT REUSE A DEV ACCOUNT
 * ---------------------------
 * MirrorChain publishes ten pre-funded accounts with 10,000 ETH each, which is
 * exactly the convenience that makes this script look unnecessary. Two reasons
 * it is not:
 *
 * 1. WELL-KNOWN KEYS ARE PUBLIC. Both CO8 stages run on REAL Robinhood
 *    mainnet, where a published key is drained the moment it holds anything.
 *    The L7 guard in 09-preflight refuses them, and this script is how you
 *    satisfy it.
 *
 * 2. SOME WELL-KNOWN ADDRESSES ALSO CARRY INHERITED EIP-7702 DELEGATIONS, so a
 *    plain ETH transfer to one executes a delegate contract and may revert.
 *    That failure reads like a chain problem rather than a key problem, which
 *    is exactly why it is worth never getting near.
 *
 * The key is written to .env with mode 600 and never printed. The ADDRESS is
 * printed, because that is what gets funded and looked up in the explorer.
 */

async function main() {
  const stage = (process.argv[2] ?? "").trim().toLowerCase();
  if (stage !== "dryrun" && stage !== "mainnet") {
    console.error(`\n  usage: 00-generate-deployer.ts <dryrun|mainnet>\n`);
    process.exit(1);
  }
  const KEY = stage === "dryrun" ? "DRYRUN_DEPLOYER_KEY" : "MAINNET_DEPLOYER_KEY";
  const ADDR = stage === "dryrun" ? "DRYRUN_DEPLOYER_ADDRESS" : "MAINNET_DEPLOYER_ADDRESS";

  const existing = process.env[KEY];
  if (existing) {
    const addr = new ethers.Wallet(existing).address;
    console.log(`\n  ${KEY} already set — ${addr}`);
    console.log(`  Refusing to overwrite. Unset it in .env first if you really want a new one.\n`);
    return;
  }

  const w = ethers.Wallet.createRandom();
  envUpsert(KEY, w.privateKey);
  envUpsert(ADDR, w.address);

  console.log(`\n  generated a fresh ${stage} deployer`);
  console.log(`    address  ${w.address}`);
  console.log(`    key      written to .env (mode 600), not printed`);
  console.log(`\n  next: fund ${w.address}, then run the ${stage} preflight\n`);
}

main().catch((e) => { console.error(e.message); process.exit(1); });
