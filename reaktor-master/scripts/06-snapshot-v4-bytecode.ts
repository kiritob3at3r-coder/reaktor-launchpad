import { ethers } from "ethers";
import * as fs from "fs";
import * as path from "path";
import * as dotenv from "dotenv";
import { loadV4 } from "./lib/deployments";

dotenv.config();

/**
 * Snapshot the REAL deployed Uniswap v4 runtime bytecode from chain 4663.
 *
 * WHY THIS EXISTS
 * ---------------
 * The Robinhood Chain endpoint is not an archive node. Measured retention is
 * ~120 blocks, and 100 blocks span ~10 seconds — so the entire historical-state
 * window is roughly TWELVE SECONDS of wall clock. Hardhat's forking mode
 * lazily fetches state throughout a run and pins to a block, so the pinned
 * block is pruned before any meaningful test finishes. Forking is not merely
 * slow here, it is impossible. (Verified: a fork pinned only 5 blocks back
 * still failed with "historical state ... is not available".)
 *
 * So instead of forking, we TRANSPLANT. `eth_getCode` at `latest` needs no
 * historical state, so we snapshot the genuine runtime bytecode and inject it
 * into a local chain at the same canonical addresses via `hardhat_setCode`.
 *
 * What this preserves (i.e. what the tests genuinely exercise):
 *   - the real PoolManager / PositionManager / Permit2 LOGIC, byte for byte
 *   - all immutables, which are baked into runtime bytecode — and because we
 *     place each contract at its canonical address, the cross-references
 *     between them resolve correctly
 *   - v4's on-chain hook-address validation, which is pure address-bit math
 *
 * What it does NOT preserve (and why it is acceptable):
 *   - constructor-written STORAGE. We repair the one field that matters,
 *     PositionManager.nextTokenId (constructor-set to 1), in the fixture.
 *   - existing pools and positions. Irrelevant: we create our own pool.
 *
 * This is weaker than a true fork and is labelled as such in HANDOVER.md. It
 * is materially stronger than not testing the v4 path at all.
 */
async function main() {
  const url = process.env.RPC_URL;
  if (!url) throw new Error("RPC_URL unset");
  const provider = new ethers.JsonRpcProvider(url);

  const net = await provider.getNetwork();
  if (net.chainId !== BigInt(process.env.CHAIN_ID ?? 4663)) {
    throw new Error(`wrong chain: ${net.chainId}`);
  }

  const v4 = loadV4() as Record<string, { address: string }>;
  const out: Record<string, { address: string; bytecode: string; bytes: number }> = {};

  for (const [name, entry] of Object.entries(v4)) {
    const code = await provider.getCode(entry.address, "latest");
    if (code === "0x") throw new Error(`${name} has no code`);
    out[name] = {
      address: ethers.getAddress(entry.address),
      bytecode: code,
      bytes: (code.length - 2) / 2,
    };
    console.log(`  ${name.padEnd(16)} ${entry.address}  ${(code.length - 2) / 2} bytes`);
  }

  const file = path.join(__dirname, "..", "test", "fixtures", "v4-bytecode.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify(
      {
        _comment:
          "Real deployed Uniswap v4 runtime bytecode snapshotted from Robinhood Chain (4663). " +
          "Used by test/v4-integration.test.ts via hardhat_setCode, because the chain's RPC " +
          "retains only ~120 blocks of state (~12 seconds) and cannot be forked. " +
          "Regenerate with: npx hardhat run scripts/06-snapshot-v4-bytecode.ts",
        chainId: Number(net.chainId),
        snapshotBlock: await provider.getBlockNumber(),
        contracts: out,
      },
      null,
      2
    )
  );
  console.log(`\n  wrote ${file}\n`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
