import { ethers } from "hardhat";

/**
 * Recalculate the curve's virtual reserves for a USD graduation target at the
 * CURRENT ETH price, and optionally push them to the factory.
 *
 * WHY THIS IS NEEDED
 * ------------------
 * The spec's targets are in USD ("graduate at ~$44k") but the chain settles in
 * ETH, so the on-chain constants are ETH-denominated and were calibrated at an
 * assumed $4,000/ETH. When ETH moves, the USD experience moves with it:
 *
 *     ETH $4,000  ->  11 ETH graduation cap = $44,000   (as specced)
 *     ETH $1,886  ->  11 ETH graduation cap = $20,748   (less than half)
 *
 * Nothing is broken — the mechanic, the fee splits and the LP identity are all
 * ETH-relative and unaffected. But tokens graduate at half the intended dollar
 * milestone, which is a product decision, not a bug to silently absorb.
 *
 * THE CONVENIENT PART
 * -------------------
 * Ruling F's derivation makes this a ONE-PARAMETER fix. `D` and `Y0` depend
 * only on the supply split (800M/200M) and the 1% migration fee — no price
 * appears in them:
 *
 *     D = L*S / (0.99*S - L)      Y0 = D + S
 *
 * Only X0 carries the price anchor, and it scales linearly with the target:
 *
 *     X0 = p_exit * D^2 / Y0      p_exit = gradMcapEth / 1e9
 *
 * So virtualTokens NEVER changes. Only virtualEth and graduationMcapEth do, and
 * the LP identity 0.99*R == 200M * p_exit keeps holding by construction.
 *
 * Usage:
 *   npx hardhat run scripts/08-recalibrate.ts                    # report only
 *   TARGET_USD=44000 npx hardhat run scripts/08-recalibrate.ts
 *   TARGET_USD=44000 APPLY=true npx hardhat run scripts/08-recalibrate.ts --network robinhood
 */

const TARGET_USD = Number(process.env.TARGET_USD ?? 44000);
const TOTAL_SUPPLY = 1_000_000_000n;
const S = 800_000_000n;
const L = 200_000_000n;

async function ethUsd(): Promise<number> {
  if (process.env.ETH_USD) return Number(process.env.ETH_USD);
  const r = await fetch(
    "https://api.coingecko.com/api/v3/simple/price?ids=ethereum&vs_currencies=usd",
    { signal: AbortSignal.timeout(8000) }
  );
  const j: any = await r.json();
  const v = Number(j?.ethereum?.usd);
  if (!isFinite(v) || v <= 0) throw new Error("could not read ETH price");
  return v;
}

async function main() {
  const price = await ethUsd();
  const WAD = 10n ** 18n;

  // Price-independent half of the derivation.
  const D = (L * S) / ((99n * S) / 100n - L);      // whole tokens
  const Y0 = D + S;

  // Target graduation cap, in ETH.
  const gradMcapEth = TARGET_USD / price;
  const gradMcapWei = ethers.parseEther(gradMcapEth.toFixed(18));

  // p_exit = gradMcapEth / 1e9 ; X0 = p_exit * D^2 / Y0
  const X0 = (gradMcapWei * D * D) / (TOTAL_SUPPLY * Y0);
  const Y0wei = Y0 * WAD;

  // Sanity: re-derive the raise and check the identity still holds.
  const Dwei = Y0wei - S * WAD;
  const R = (X0 * (S * WAD)) / Dwei;
  const pExitWad = (X0 * Y0wei * WAD) / (Dwei * Dwei);
  const lpEth = (R * 99n) / 100n;
  const tokenSide = (L * WAD * pExitWad) / WAD;
  const gap = lpEth > tokenSide ? lpEth - tokenSide : tokenSide - lpEth;

  console.log(`\n  ETH price            $${price.toLocaleString()}`);
  console.log(`  target graduation    $${TARGET_USD.toLocaleString()}  =  ${gradMcapEth.toFixed(6)} ETH\n`);
  console.log(`  virtualEth           ${X0}  (${ethers.formatEther(X0)} ETH)`);
  console.log(`  virtualTokens        ${Y0wei}   <- unchanged, price-independent`);
  console.log(`  graduationMcapEth    ${gradMcapWei}\n`);
  console.log(`  derived raise        ${ethers.formatEther(R)} ETH  ($${(Number(ethers.formatEther(R)) * price).toLocaleString(undefined, { maximumFractionDigits: 0 })})`);
  console.log(`  LP eth side          ${ethers.formatEther(lpEth)} ETH`);
  console.log(`  200M @ p_exit        ${ethers.formatEther(tokenSide)} ETH`);
  console.log(`  identity gap         ${gap} wei  ${gap < 10n ** 12n ? "OK" : "!! TOO LARGE"}\n`);

  if (process.env.APPLY !== "true") {
    console.log("  (report only — set APPLY=true to push these to the factory)\n");
    return;
  }

  const deployments = require(`../deployments/${(await ethers.provider.getNetwork()).chainId}.json`);
  const factory = await ethers.getContractAt("ReaktorFactory", deployments.reaktor.factoryProxy);
  const tx = await factory.setCurveParams(X0, Y0wei, gradMcapWei);
  await tx.wait();
  console.log(`  applied in ${tx.hash}\n`);
  console.log("  NOTE: this affects tokens launched from now on. Existing curves keep");
  console.log("  the reserves they were created with — by design, their holders bought");
  console.log("  into a known curve and it must not move under them.\n");
}

main().catch((e) => { console.error(e); process.exit(1); });
