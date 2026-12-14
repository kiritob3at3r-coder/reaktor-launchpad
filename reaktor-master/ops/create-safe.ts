import { ethers } from "hardhat";
import * as fs from "fs";
import { send } from "../scripts/lib/tx";
import { WELL_KNOWN_ANVIL, CHAIN_ID, hostOf, PRODUCTION_RPC_HOST } from "../scripts/lib/deployments";
import { envUpsert } from "../scripts/lib/env";
import { addressLink } from "../scripts/lib/explorer";

const sd = require("@safe-global/safe-deployments");

/**
 * CREATE THE PRODUCTION OWNER SAFE, through the canonical factory. (CO8 Phase 8
 * step 6)
 *
 *   SAFE_OWNERS=0xA,0xB,0xC SAFE_THRESHOLD=2 \
 *     npx hardhat run ops/create-safe.ts --network robinhood
 *
 * WHY A SCRIPT AND NOT THE SAFE{WALLET} UI
 * ----------------------------------------
 * The runbook §1.1 says to create the Safe in Safe{Wallet}, and that is the
 * right instruction for a human with a browser. This deploy is being run
 * head-less on the operator's authorization, so it goes through the same
 * canonical factory the UI uses, with the same singleton and the same fallback
 * handler, and reads the result back. A retained script also records exactly
 * what was created, which a browser session does not.
 *
 * NOTHING HERE IS A REIMPLEMENTATION OF SAFE. Every address is the official
 * one from `@safe-global/safe-deployments`, each is checked against the
 * package's own `codeHash` before use, and this script aborts rather than
 * deploying a Safe contract itself: a self-deployed "Safe" is not the audited
 * Safe and no Safe client would recognise it.
 *
 * THE L2 SINGLETON, DELIBERATELY. Safe's own config API reports chain 4663 as
 * `"l2": true`, so Safe's transaction service indexes it from events — and the
 * L2 singleton is the one that emits them (`SafeMultiSigTransaction`,
 * `SafeSetup`). A Safe built on the L1 singleton works at the contract level
 * but can fail to reconstruct in the Safe{Wallet} UI, and every governance
 * action in this system is a Transaction Builder paste behind a 48h timelock.
 * Costing a few thousand gas more to stay visible in the tool the operator
 * must use is not a trade-off worth making the other way.
 */

const VERSION = process.env.SAFE_VERSION ?? "1.4.1";

/** Resolve one canonical contract and prove its bytecode against the package. */
async function canonical(label: string, fn: (o: any) => any): Promise<string> {
  const d = fn({ version: VERSION });
  if (!d) throw new Error(`${label}: no deployment entry for Safe ${VERSION}`);
  const listed = String(d.networkAddresses?.[String(CHAIN_ID)] ?? "")
    .split(",").map((x) => x.trim()).filter(Boolean);
  if (!listed.length) throw new Error(`${label}: the package does not list chain ${CHAIN_ID}`);

  for (const addr of listed) {
    const entry = (Object.values(d.deployments) as any[])
      .find((x) => x.address.toLowerCase() === addr.toLowerCase());
    if (!entry) continue;
    const code = await ethers.provider.getCode(addr);
    if (code === "0x") continue;
    const onchain = ethers.keccak256(code);
    if (onchain !== entry.codeHash) {
      console.log(`  FAIL  ${label} ${addr} codeHash differs`);
      console.log(`        on chain ${onchain}`);
      console.log(`        expected ${entry.codeHash}`);
      continue;
    }
    console.log(`  PASS  ${label.padEnd(30)} ${ethers.getAddress(addr)}  codeHash matches`);
    return ethers.getAddress(addr);
  }
  throw new Error(
    `${label}: no listed address on chain ${CHAIN_ID} matched the official codeHash.\n` +
    `  STOPPING. We do not deploy Safe contracts ourselves.`
  );
}

async function main() {
  const net = await ethers.provider.getNetwork();
  if (Number(net.chainId) !== CHAIN_ID) throw new Error(`chain ${net.chainId}, expected ${CHAIN_ID}`);
  if (hostOf(process.env.RPC_URL) !== PRODUCTION_RPC_HOST) {
    throw new Error(`RPC host is not ${PRODUCTION_RPC_HOST} — refusing`);
  }

  const key = process.env.MAINNET_DEPLOYER_KEY?.trim();
  if (!key) throw new Error("MAINNET_DEPLOYER_KEY is unset");
  const deployer = new ethers.Wallet(key, ethers.provider);

  // ---- owners ------------------------------------------------------------
  const raw = (process.env.SAFE_OWNERS ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  const threshold = BigInt(process.env.SAFE_THRESHOLD ?? "2");
  if (raw.length < 3) throw new Error(`SAFE_OWNERS needs at least 3 addresses, got ${raw.length}`);

  const owners: string[] = [];
  for (const o of raw) {
    let a: string;
    try { a = ethers.getAddress(o.toLowerCase()); }
    catch { throw new Error(`SAFE_OWNERS contains an invalid address: "${o}"`); }
    if (owners.some((x) => x.toLowerCase() === a.toLowerCase())) {
      throw new Error(`SAFE_OWNERS contains a duplicate: ${a} — a 3-of-3 list with a repeat is a 2-of-2`);
    }
    if (WELL_KNOWN_ANVIL.has(a.toLowerCase())) {
      throw new Error(`SAFE_OWNERS contains a well-known dev address: ${a}. Its key is public.`);
    }
    owners.push(a);
  }
  if (threshold < 2n) throw new Error(`SAFE_THRESHOLD is ${threshold}; CO8 §4.2(4) requires >= 2`);
  if (threshold > BigInt(owners.length)) throw new Error(`threshold ${threshold} exceeds ${owners.length} owners`);

  /**
   * THE SWEEP BOT MUST NOT BE AN OWNER. (operator instruction)
   *
   * It is an unattended hourly loop whose key sits in `.env` on this box. An
   * owner slot on the Safe that governs the timelock is the one thing it must
   * never have: combined with any single other owner key it would be able to
   * schedule an upgrade.
   */
  const bot = (process.env.SWEEP_BOT_ADDRESS ?? "").trim().toLowerCase();
  if (bot && owners.some((o) => o.toLowerCase() === bot)) {
    throw new Error(`the sweep bot ${bot} is in SAFE_OWNERS — refusing. It must never be an owner.`);
  }
  console.log(`  PASS  the sweep bot is NOT a Safe owner        ${bot || "(SWEEP_BOT_ADDRESS unset)"}`);

  // ---- canonical contracts, verified -------------------------------------
  console.log(`\n  CANONICAL SAFE ${VERSION} (package ${require("@safe-global/safe-deployments/package.json").version})\n`);
  const factoryAddr = await canonical("SafeProxyFactory", sd.getProxyFactoryDeployments);
  const singleton = await canonical("SafeL2 singleton", sd.getSafeL2SingletonDeployments);
  const handler = await canonical("CompatibilityFallbackHandler", sd.getCompatibilityFallbackHandlerDeployments);

  // ---- setup calldata ----------------------------------------------------
  const safeAbi = sd.getSafeL2SingletonDeployments({ version: VERSION }).abi;
  const initializer = new ethers.Interface(safeAbi).encodeFunctionData("setup", [
    owners, threshold,
    ethers.ZeroAddress, "0x",      // no module/delegate setup
    handler,
    ethers.ZeroAddress, 0, ethers.ZeroAddress, // no payment
  ]);

  console.log(`\n  OWNERS (threshold ${threshold} of ${owners.length})`);
  for (const o of owners) console.log(`    ${o}${o.toLowerCase() === deployer.address.toLowerCase() ? "  <- the deployer" : ""}`);

  const factory = new ethers.Contract(factoryAddr, sd.getProxyFactoryDeployments({ version: VERSION }).abi, deployer);

  /**
   * The proxy address is CREATE2 over keccak(initializer) and the salt nonce,
   * so an identical owner set at the same nonce would collide with an existing
   * Safe and revert. Walk the nonce rather than guess.
   */
  let saltNonce = 0n;
  let predicted = "";
  for (; saltNonce < 32n; saltNonce++) {
    try {
      predicted = await factory.createProxyWithNonce.staticCall(singleton, initializer, saltNonce);
      if ((await ethers.provider.getCode(predicted)) === "0x") break;
    } catch { /* try the next nonce */ }
  }
  if (!predicted) throw new Error("could not find a free salt nonce in 32 attempts");
  console.log(`\n  predicted Safe address  ${predicted}  (salt nonce ${saltNonce})`);
  if (predicted.toLowerCase() === deployer.address.toLowerCase()) {
    throw new Error("the predicted Safe address equals the deployer — impossible, but refusing anyway");
  }

  // ---- send --------------------------------------------------------------
  const rc = await send("createProxyWithNonce", factory, "createProxyWithNonce",
    [singleton, initializer, saltNonce]);
  console.log(`  tx ${rc.hash}  gas used ${rc.gasUsed} of ${rc.gasLimit}  block ${rc.blockNumber}`);

  const ev = rc.receipt.logs
    .map((l: any) => { try { return factory.interface.parseLog(l); } catch { return null; } })
    .find((e: any) => e && e.name === "ProxyCreation");
  const safeAddr: string = ev ? ethers.getAddress(ev.args.proxy) : predicted;
  if (safeAddr.toLowerCase() !== predicted.toLowerCase()) {
    throw new Error(`the Safe landed at ${safeAddr}, not the predicted ${predicted}`);
  }

  // ---- read it back ------------------------------------------------------
  console.log(`\n  READ-BACK`);
  const safe = new ethers.Contract(safeAddr, safeAbi, ethers.provider);
  const gotOwners: string[] = await safe.getOwners();
  const gotThreshold: bigint = await safe.getThreshold();
  const gotVersion: string = await safe.VERSION();

  let ok = true;
  const say = (c: boolean, what: string, d = "") => { if (!c) ok = false; console.log(`  ${c ? "PASS" : "FAIL"}  ${what}${d ? `  ${d}` : ""}`); };

  say((await ethers.provider.getCode(safeAddr)) !== "0x", "the Safe has code", safeAddr);
  say(gotThreshold === threshold, "getThreshold()", `${gotThreshold}`);
  say(gotOwners.length === owners.length, "getOwners() length", `${gotOwners.length}`);
  for (const o of owners) {
    say(gotOwners.some((g) => g.toLowerCase() === o.toLowerCase()), `owner present`, o);
    say(await safe.isOwner(o), `isOwner()`, o);
  }
  say(!bot || !(await safe.isOwner(bot)), "the sweep bot is NOT an owner", bot || "(unset)");
  say(gotVersion === VERSION, "VERSION()", gotVersion);

  // The proxy's singleton lives in storage slot 0.
  const slot0 = await ethers.provider.getStorage(safeAddr, 0);
  const master = ethers.getAddress("0x" + slot0.slice(26));
  say(master.toLowerCase() === singleton.toLowerCase(), "the proxy points at the verified L2 singleton", master);

  if (!ok) { console.error(`\n  the Safe read back wrong — NOT writing OWNER_SAFE_ADDRESS\n`); process.exit(1); }

  envUpsert("OWNER_SAFE_ADDRESS", safeAddr);
  console.log(`\n  OWNER_SAFE_ADDRESS=${safeAddr} written to .env`);
  const link = addressLink(safeAddr);
  if (link) console.log(`  ${link}\n`);

  fs.writeFileSync("/tmp/claude-1002/-home-launchpad/623ac1b3-7917-444c-a9a4-fc8bb8650041/scratchpad/safe-created.json",
    JSON.stringify({ safe: safeAddr, owners, threshold: Number(threshold), singleton, handler,
                     factory: factoryAddr, saltNonce: Number(saltNonce), tx: rc.hash,
                     block: rc.blockNumber, version: gotVersion }, null, 2));
}
main().catch((e) => { console.error(`\n  ${e.message}\n`); process.exit(1); });
