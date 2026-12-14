import { ethers } from "ethers";
import * as dotenv from "dotenv";
import { loadV4 } from "./lib/deployments";

dotenv.config();

/**
 * FIRST smoke test, per brief §5.5: prove the RPC is actually reachable from
 * wherever this is running (host or container) BEFORE anything else runs.
 *
 * Inside rootless Podman, `localhost` is the container, not the host — this is
 * called out in the brief as having bitten this server setup before. Run this
 * from inside the container, not just on the host.
 */
async function main() {
  const url = process.env.RPC_URL;
  if (!url) throw new Error("RPC_URL is not set (copy .env.example to .env)");

  const redacted = url.replace(/\/[^/]{16,}$/, "/<redacted>");
  console.log(`\n  RPC smoke test -> ${redacted}\n`);

  const provider = new ethers.JsonRpcProvider(url);

  const [net, block, gas] = await Promise.all([
    provider.getNetwork(),
    provider.getBlockNumber(),
    provider.getFeeData(),
  ]);

  console.log(`  chainId     : ${net.chainId}`);
  console.log(`  blockNumber : ${block}`);
  console.log(`  gasPrice    : ${ethers.formatUnits(gas.gasPrice ?? 0n, "gwei")} gwei`);

  const expected = BigInt(process.env.CHAIN_ID ?? 4663);
  if (net.chainId !== expected) {
    throw new Error(
      `WRONG CHAIN: connected to ${net.chainId}, expected ${expected}. ` +
        `Note the geth node on this server is Ethereum mainnet (chain 1) and ` +
        `CANNOT serve Robinhood Chain.`
    );
  }

  // Confirm the Uniswap v4 core we depend on is actually deployed here.
  console.log("\n  Uniswap v4 presence:");
  const v4 = loadV4() as Record<string, { address: string }>;
  for (const [name, entry] of Object.entries(v4)) {
    const code = await provider.getCode(entry.address);
    const ok = code !== "0x";
    console.log(`    ${ok ? "OK  " : "FAIL"}  ${name.padEnd(16)} ${entry.address}`);
    if (!ok) throw new Error(`${name} has no code at ${entry.address} on chain ${net.chainId}`);
  }

  console.log("\n  All good.\n");
}

main().catch((e) => {
  console.error(`\n  SMOKE TEST FAILED: ${e.message}\n`);
  process.exit(1);
});
