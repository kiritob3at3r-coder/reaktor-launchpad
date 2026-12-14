import { ethers } from "ethers";
import { gasLimitFor } from "../scripts/lib/tx";

/**
 * SWEEP THE THROWAWAY DEPLOYER DRY.  (REDEPLOY step 14)
 *
 *   npx ts-node tools/sweep-deployer.ts --to <address> [--dry-run]
 *
 * The v1.1.0 deployer is a single-use key: it deployed the core, renounced
 * every role, and has no further purpose. Its leftover ETH goes to the fee
 * wallet and the key is then deleted from `.env`, so the thing that could sign
 * for this deployment stops existing.
 *
 * This is why the deployer had to be a DIFFERENT address from the fee wallet.
 * v1.0.0 used one address for both — `deployments/archive/v1.0.0/4663.json`
 * records `deployer == platformWallet` — and that made this clean-up
 * impossible: you cannot sweep an account dry and discard its key when the
 * same account is the one collecting fees afterwards.
 *
 * SENDS ONE TRANSACTION, and only to an address given on the command line.
 * `--dry-run` prints the arithmetic and sends nothing.
 *
 * THE AMOUNT IS BALANCE MINUS A REAL GAS RESERVE, not a guessed round number.
 * Chain 4663 is Arbitrum Nitro, where ArbOS folds L1 data cost into the gas
 * figure, so a plain transfer is not 21,000 gas and assuming it is would
 * either leave dust behind or produce a transaction that cannot pay for
 * itself. The gas is estimated against the real call and then run through the
 * repo's own headroom rule.
 */

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const to = arg("to");
  if (!to || !ethers.isAddress(to)) {
    console.error(`\n  usage: sweep-deployer.ts --to <address> [--dry-run]\n`);
    process.exit(1);
  }
  const dest = ethers.getAddress(to);

  const rpc = process.env.RPC_URL;
  const key = process.env.MAINNET_DEPLOYER_KEY;
  if (!rpc) throw new Error("RPC_URL unset");
  if (!key) throw new Error("MAINNET_DEPLOYER_KEY unset — nothing to sweep");

  const p = new ethers.JsonRpcProvider(rpc, undefined, { staticNetwork: true });
  const net = await p.getNetwork();
  if (Number(net.chainId) !== 4663) throw new Error(`wrong chain: ${net.chainId}`);

  const w = new ethers.Wallet(key, p);
  const from = w.address;
  if (dest.toLowerCase() === from.toLowerCase()) {
    throw new Error("destination is the deployer itself");
  }

  const balance = await p.getBalance(from);
  console.log(`\n  SWEEP THE DEPLOYER DRY${dryRun ? "  (DRY RUN)" : ""}\n`);
  console.log(`    from     ${from}`);
  console.log(`    to       ${dest}`);
  console.log(`    balance  ${ethers.formatEther(balance)} ETH`);

  if (balance === 0n) { console.log(`\n    already empty — nothing to do\n`); return; }

  // The destination must be an EOA, or a transfer can revert and burn the gas.
  if ((await p.getCode(dest)) !== "0x") {
    throw new Error(`${dest} HAS CODE — refusing to sweep to a contract`);
  }

  const fee = await p.getFeeData();
  const maxFee = fee.maxFeePerGas ?? fee.gasPrice ?? ethers.parseUnits("0.1", "gwei");
  const prio = fee.maxPriorityFeePerGas ?? 0n;

  const estimate = await p.estimateGas({ from, to: dest, value: 1n });
  const limit = gasLimitFor(estimate);
  const reserve = limit * maxFee;

  console.log(`    gas      ${estimate} estimated -> ${limit} limit at ${ethers.formatUnits(maxFee, "gwei")} gwei`);
  console.log(`    reserve  ${ethers.formatEther(reserve)} ETH held back for gas`);

  if (balance <= reserve) {
    console.log(`\n    balance does not cover its own gas — leaving it. Nothing sent.\n`);
    return;
  }

  const value = balance - reserve;
  console.log(`    sending  ${ethers.formatEther(value)} ETH`);

  if (dryRun) { console.log(`\n    DRY RUN — nothing sent.\n`); return; }

  const tx = await w.sendTransaction({
    to: dest, value, gasLimit: limit, maxFeePerGas: maxFee, maxPriorityFeePerGas: prio,
  });
  console.log(`\n    tx       ${tx.hash}`);
  const rc = await tx.wait();
  if (!rc || rc.status !== 1) throw new Error(`the sweep FAILED — status ${rc?.status}`);

  const spent = rc.gasUsed * (rc.gasPrice ?? maxFee);
  console.log(`    block    ${rc.blockNumber}`);
  console.log(`    gas used ${rc.gasUsed} -> ${ethers.formatEther(spent)} ETH`);
  console.log(`\n    deployer left   ${ethers.formatEther(await p.getBalance(from))} ETH`);
  console.log(`    destination now ${ethers.formatEther(await p.getBalance(dest))} ETH`);
  console.log(`\n    NOW REMOVE MAINNET_DEPLOYER_KEY FROM .env.\n`);
}

main().catch((e) => { console.error(`\n  ${e.message}\n`); process.exit(1); });
