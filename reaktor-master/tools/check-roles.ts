import { ethers } from "ethers";

/**
 * RE-READ THE PRODUCTION ROLES FROM THE CHAIN.  (REDEPLOY step 9)
 *
 *   npx ts-node tools/check-roles.ts
 *
 * The owner Safe, the fee wallet and the deployer are the three addresses a
 * deploy hands control to, and all three are configured in `.env` — so all
 * three can be wrong in a way no amount of reading `.env` will reveal. This
 * reads what is actually on chain and asserts the relationships between them.
 *
 * READ-ONLY, and it never prints a private key — only the ADDRESS derived from
 * one, which is the thing that gets funded and looked up.
 */

const SAFE_ABI = [
  "function getOwners() view returns (address[])",
  "function getThreshold() view returns (uint256)",
  "function VERSION() view returns (string)",
  "function nonce() view returns (uint256)",
];

async function main() {
  const rpc = process.env.RPC_URL;
  if (!rpc) throw new Error("RPC_URL unset");
  const p = new ethers.JsonRpcProvider(rpc, undefined, { staticNetwork: true });

  const net = await p.getNetwork();
  const head = await p.getBlockNumber();
  console.log(`\n  chain ${net.chainId}, head ${head}\n`);
  if (Number(net.chainId) !== 4663) throw new Error(`expected chain 4663, got ${net.chainId}`);

  const safeAddr = process.env.OWNER_SAFE_ADDRESS;
  const feeWallet = process.env.MAINNET_PLATFORM_WALLET;
  const deployerKey = process.env.MAINNET_DEPLOYER_KEY;

  let fails = 0;
  const ok = (c: boolean, label: string, detail = "") => {
    console.log(`  ${c ? "OK  " : "FAIL"}  ${label}${detail ? `  ${detail}` : ""}`);
    if (!c) fails++;
  };

  // ---------------------------------------------------------- the owner Safe
  if (!safeAddr) throw new Error("OWNER_SAFE_ADDRESS unset");
  console.log(`  OWNER SAFE  ${safeAddr}\n`);
  ok((await p.getCode(safeAddr)) !== "0x", "the Safe has code on chain");

  const safe = new ethers.Contract(safeAddr, SAFE_ABI, p);
  const owners: string[] = await safe.getOwners();
  const threshold: bigint = await safe.getThreshold();
  let version = "?";
  try { version = await safe.VERSION(); } catch { /* older Safes */ }
  const nonce: bigint = await safe.nonce();

  console.log(`        version    ${version}`);
  console.log(`        threshold  ${threshold} of ${owners.length}`);
  console.log(`        nonce      ${nonce}`);
  for (const [i, o] of owners.entries()) console.log(`        owner ${i + 1}    ${o}`);
  console.log("");

  ok(threshold >= 2n, "threshold is at least 2", `${threshold} of ${owners.length}`);
  ok(owners.length >= 3, "at least 3 owners", `${owners.length}`);
  ok(threshold <= BigInt(owners.length), "threshold is reachable");
  ok(new Set(owners.map((o) => o.toLowerCase())).size === owners.length, "no duplicate owners");
  if (nonce === 0n) {
    console.log(`  NOTE  the Safe's nonce is 0 — it has NEVER executed a transaction.`);
    console.log(`        Its signing path is therefore unproven on chain. The first thing`);
    console.log(`        it does for real should be something reversible.`);
  }

  // ----------------------------------------------------------- the fee wallet
  if (!feeWallet) throw new Error("MAINNET_PLATFORM_WALLET unset");
  console.log(`  FEE WALLET  ${feeWallet}`);
  const feeCode = await p.getCode(feeWallet);
  const feeBal = await p.getBalance(feeWallet);
  console.log(`        code       ${feeCode === "0x" ? "none (EOA)" : `${(feeCode.length - 2) / 2} bytes`}`);
  console.log(`        balance    ${ethers.formatEther(feeBal)} ETH\n`);
  ok(feeCode === "0x", "the fee wallet is an EOA", "so it cannot reject a transfer");
  ok(
    feeWallet.toLowerCase() !== safeAddr.toLowerCase(),
    "the fee wallet is not the Safe"
  );
  /**
   * THE FEE WALLET IS ALSO SAFE OWNER #1, AND THAT IS REPORTED, NOT FAILED.
   *
   * An earlier version of this check asserted the two were distinct. That was
   * a constraint nobody specified: the operator named this address as the fee
   * wallet deliberately, and it being one of three Safe signers does not give
   * it any unilateral power — the threshold is 2.
   *
   * It is still worth saying out loud, because it is one key doing two jobs:
   * collecting platform fees and co-signing governance. Losing it costs both a
   * revenue account and a third of the signing set at once. Noted so the
   * decision is visible rather than discovered.
   */
  const feeIsOwner = owners.map((o) => o.toLowerCase()).includes(feeWallet.toLowerCase());
  if (feeIsOwner) {
    const i = owners.findIndex((o) => o.toLowerCase() === feeWallet.toLowerCase());
    console.log(`  NOTE  the fee wallet is also Safe owner #${i + 1} — one key, two roles.`);
    console.log(`        Not a failure: the threshold is ${threshold}, so it cannot act alone.`);
  } else {
    ok(true, "the fee wallet is not a Safe owner");
  }

  // ------------------------------------------------------------ the deployer
  if (!deployerKey) {
    console.log(`  DEPLOYER    MAINNET_DEPLOYER_KEY is unset — nothing to check yet\n`);
  } else {
    const w = new ethers.Wallet(deployerKey);
    const bal = await p.getBalance(w.address);
    const txCount = await p.getTransactionCount(w.address);
    console.log(`  DEPLOYER    ${w.address}`);
    console.log(`        balance    ${ethers.formatEther(bal)} ETH`);
    console.log(`        nonce      ${txCount}`);
    console.log(`        code       ${(await p.getCode(w.address)) === "0x" ? "none (EOA)" : "HAS CODE"}\n`);

    /**
     * THE THREE SEPARATIONS THIS DEPLOY REQUIRES.
     *
     * v1.0.0 was deployed with the deployer AND the fee wallet set to the same
     * address — `deployments/archive/v1.0.0/4663.json` records
     * `deployer == platformWallet`. It worked, but it meant the key that could
     * sign anything during the deploy was also the account collecting fees
     * afterwards, so sweeping the deployer dry and discarding its key was not
     * available as a clean-up. These are asserted, not assumed.
     */
    ok(w.address.toLowerCase() !== feeWallet.toLowerCase(),
       "the deployer is NOT the fee wallet", "(v1.0.0 had them identical)");
    ok(w.address.toLowerCase() !== safeAddr.toLowerCase(),
       "the deployer is NOT the owner Safe");
    ok(!owners.map((o) => o.toLowerCase()).includes(w.address.toLowerCase()),
       "the deployer is not a Safe owner either");
    ok((await p.getCode(w.address)) === "0x", "the deployer is an EOA");
    ok(txCount === 0, "the deployer is FRESH — nonce 0, never used",
       txCount === 0 ? "" : `nonce ${txCount}: this key has history`);
  }

  console.log(fails === 0 ? "  ALL ROLE CHECKS PASS\n" : `  ${fails} CHECK(S) FAILED\n`);
  if (fails) process.exit(1);
}

main().catch((e) => { console.error(`\n  ${e.message}\n`); process.exit(1); });
