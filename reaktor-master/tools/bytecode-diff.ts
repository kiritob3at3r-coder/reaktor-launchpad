import { ethers, artifacts } from "hardhat";
import * as fs from "fs";
import * as path from "path";

/**
 * PROOF THAT v1.1.0's BYTECODE IS NOT v1.0.0's BYTECODE.  (REDEPLOY step 2)
 *
 *   npx hardhat run tools/bytecode-diff.ts --network robinhood
 *   BASELINE_ARTIFACTS=/path/to/v1.0.0/artifacts npx hardhat run ... (optional)
 *
 * For every contract recorded in the v1.0.0 deployment, this compares the
 * locally compiled runtime bytecode against `eth_getCode` at that contract's
 * live v1.0.0 address, and reports each one's size against the EIP-170 limit.
 *
 * IMMUTABLES ARE MASKED BEFORE COMPARING, AND THAT IS THE WHOLE DIFFICULTY.
 * ------------------------------------------------------------------------
 * `ReaktorHook`, `ReaktorLocker` and `ReaktorMigrator` hold constructor
 * immutables, which solc writes directly into the runtime bytecode at deploy
 * time. A locally compiled artifact carries zeroes in those positions and the
 * on-chain copy carries real addresses, so a naive byte compare reports
 * "differs" for all three NO MATTER WHAT the compiler settings were. That is a
 * proof that proves nothing — it would pass unchanged if the optimizer value
 * had never been touched.
 *
 * So the comparison blanks every byte range listed in the artifact's
 * `immutableReferences` on both sides first. What remains is code, and a
 * difference in it is a real difference in code. The report shows both numbers
 * so the masking can be checked rather than trusted.
 *
 * READ-ONLY. `eth_getCode` and nothing else. It sends no transaction and
 * submits nothing anywhere.
 */

const LIMIT = 24_576; // EIP-170, runtime bytecode

/** Recorded key -> the fully-qualified contract it was deployed from. */
const MAP: Array<[string, string | null, string]> = [
  ["tokenImplementation",       "contracts/ReaktorToken.sol:ReaktorToken",             "EIP-1167 clone template"],
  ["positionNFTImplementation", "contracts/ReaktorPositionNFT.sol:ReaktorPositionNFT", "EIP-1167 clone template"],
  ["curveImplementation",       "contracts/ReaktorCurve.sol:ReaktorCurve",             "beacon implementation"],
  ["vaultImplementation",       "contracts/ReaktorVault.sol:ReaktorVault",             "beacon implementation"],
  ["timelock",                  "contracts/ReaktorTimelock.sol:ReaktorTimelock",       "singleton"],
  ["curveBeacon",               "contracts/ReaktorBeacon.sol:ReaktorBeacon",           "beacon"],
  ["vaultBeacon",               "contracts/ReaktorBeacon.sol:ReaktorBeacon",           "beacon"],
  ["factoryImplementation",     "contracts/ReaktorFactory.sol:ReaktorFactory",         "UUPS implementation"],
  ["create2Deployer",           "contracts/Create2Deployer.sol:Create2Deployer",       "singleton"],
  ["hook",                      "contracts/ReaktorHook.sol:ReaktorHook",               "singleton, has immutables"],
  ["locker",                    "contracts/ReaktorLocker.sol:ReaktorLocker",           "singleton, has immutables"],
  ["migrator",                  "contracts/ReaktorMigrator.sol:ReaktorMigrator",       "singleton, has immutables"],
  // Not ours to change: see the note where this is handled.
  ["factoryProxy",              null,                                                  "OZ ERC1967Proxy"],
];

function v1Record(): any {
  for (const p of [
    path.join(__dirname, "..", "deployments", "archive", "v1.0.0", "4663.json"),
    path.join(__dirname, "..", "deployments", "4663.json"),
  ]) {
    if (fs.existsSync(p)) {
      const r = JSON.parse(fs.readFileSync(p, "utf8"));
      if (r?.git?.tag === "v1.0.0") {
        console.log(`  v1.0.0 record: ${path.relative(process.cwd(), p)} (commit ${r.git.commit.slice(0, 7)})\n`);
        return r;
      }
    }
  }
  throw new Error("no v1.0.0 deployment record found in deployments/ or deployments/archive/v1.0.0/");
}

/**
 * Byte ranges solc fills in at deploy time, read from a SPECIFIC build.
 *
 * THE BUILD MATTERS AND GETTING IT WRONG INVALIDATES THE RESULT. Immutable
 * offsets are positions in a particular compilation's output. Two builds with
 * different optimizer settings lay the same contract out differently, so their
 * immutable ranges sit at different offsets. Masking v1.0.0's on-chain
 * bytecode with v1.1.0's offsets blanks the wrong bytes on one side — which
 * both hides real differences and invents fake ones. An earlier version of
 * this script did exactly that and reported two contracts as not matching
 * their own baseline.
 *
 * So each side is masked with ITS OWN build's ranges: the new local bytecode
 * with the current build-info, and the baseline and on-chain bytecode (which
 * are the same build) with the v1.0.0 build-info.
 */
function immutableRanges(fq: string, buildInfoDir: string): Array<[number, number]> {
  const [sourceName, contractName] = fq.split(":");
  if (!fs.existsSync(buildInfoDir)) return [];
  const candidates: Array<Array<[number, number]>> = [];
  for (const f of fs.readdirSync(buildInfoDir).filter((x) => x.endsWith(".json"))) {
    const b = JSON.parse(fs.readFileSync(path.join(buildInfoDir, f), "utf8"));
    const c = b?.output?.contracts?.[sourceName]?.[contractName];
    if (!c?.evm?.deployedBytecode?.object) continue;
    const refs = c.evm.deployedBytecode.immutableReferences ?? {};
    const out: Array<[number, number]> = [];
    for (const list of Object.values<any>(refs)) {
      for (const { start, length } of list) out.push([start, length]);
    }
    candidates.push(out);
  }
  // A contract compiled in more than one job (the token, which is also pulled
  // in as a dependency) — prefer the job that actually produced the artifact,
  // i.e. the one with ranges if any job has them, else the first.
  return candidates.find((c) => c.length > 0) ?? candidates[0] ?? [];
}

const NEW_BI = path.join(__dirname, "..", "artifacts", "build-info");
const OLD_BI = () => path.join(process.env.BASELINE_ARTIFACTS ?? "", "build-info");

/** Zero out the immutable ranges so what is left is code. */
function mask(hex: string, ranges: Array<[number, number]>): string {
  if (!ranges.length) return hex.toLowerCase();
  const b = Buffer.from(hex.replace(/^0x/, ""), "hex");
  for (const [start, length] of ranges) {
    if (start + length <= b.length) b.fill(0, start, start + length);
  }
  return "0x" + b.toString("hex");
}

function baselineBytecode(fq: string): string | null {
  const dir = process.env.BASELINE_ARTIFACTS;
  if (!dir) return null;
  const [sourceName, contractName] = fq.split(":");
  const p = path.join(dir, sourceName, `${contractName}.json`);
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, "utf8")).deployedBytecode ?? null;
}

async function main() {
  console.log(`\n  BYTECODE DIFF — v1.1.0 local build vs v1.0.0 on chain 4663\n`);
  const rec = v1Record();
  const net = await ethers.provider.getNetwork();
  if (Number(net.chainId) !== 4663) throw new Error(`wrong chain: ${net.chainId}`);

  const baseDir = process.env.BASELINE_ARTIFACTS;
  console.log(baseDir
    ? `  baseline (v1.0.0 settings) artifacts: ${baseDir}\n`
    : `  no BASELINE_ARTIFACTS set — reporting on-chain comparison only\n`);

  const rows: string[][] = [];
  let differ = 0, same = 0, oversize = 0, skipped = 0;

  for (const [key, fq, kind] of MAP) {
    const addr = rec.reaktor?.[key];
    if (!addr) { console.log(`  ?? ${key} absent from the record`); continue; }

    const onchain = (await ethers.provider.getCode(addr)).toLowerCase();

    if (fq === null) {
      /**
       * The UUPS proxy is OZ's ERC1967Proxy, deployed by the upgrades plugin
       * from its OWN vendored, pre-compiled artifact — it is never built by
       * this project's solc invocation. Our optimizer settings therefore
       * cannot change it, and the new proxy's runtime bytecode WILL be
       * identical to v1.0.0's. Reported, not hidden: it is a standard,
       * universally published contract that holds no logic of ours, so its
       * bytecode reveals nothing about the implementations behind it.
       */
      rows.push([key, kind, `${onchain.length / 2 - 1}`, "—", "N/A — not compiled here", ""]);
      skipped++;
      continue;
    }

    const art = await artifacts.readArtifact(fq);
    const local = (art.deployedBytecode ?? "0x").toLowerCase();
    const newRanges = immutableRanges(fq, NEW_BI);
    const oldRanges = process.env.BASELINE_ARTIFACTS
      ? immutableRanges(fq, OLD_BI())
      : newRanges;

    const rawDiff = local !== onchain;
    const maskedDiff = mask(local, newRanges) !== mask(onchain, oldRanges);

    const size = local.length / 2 - 1;
    const onSize = onchain.length / 2 - 1;
    if (size > LIMIT) oversize++;
    if (maskedDiff) differ++; else same++;

    let note = newRanges.length
      ? `${newRanges.length} immutable range(s) masked (new), ${oldRanges.length} (v1.0.0)`
      : "";
    const base = baselineBytecode(fq);
    if (base) {
      const baseVsChain = mask(base.toLowerCase(), oldRanges) !== mask(onchain, oldRanges);
      const newVsBase = mask(local, newRanges) !== mask(base.toLowerCase(), oldRanges);
      note += `${note ? "; " : ""}baseline==chain: ${!baseVsChain ? "YES" : "no  <-- baseline is not the deployed build"}; new!=baseline: ${newVsBase ? "YES" : "NO"}`;
    }

    rows.push([
      key, kind, `${size}`, `${onSize}`,
      maskedDiff ? "DIFFERS" : "*** IDENTICAL ***",
      note + (rawDiff === maskedDiff ? "" : ` (raw differs only in immutables)`),
    ]);
  }

  const w = (i: number) => Math.max(...rows.map((r) => r[i].length), ["contract","kind","new","v1.0.0","runtime vs v1.0.0 on chain"][i]?.length ?? 0);
  const hdr = ["contract", "kind", "new", "v1.0.0", "runtime vs v1.0.0 on chain"];
  console.log(`  ${hdr[0].padEnd(w(0))}  ${hdr[1].padEnd(w(1))}  ${hdr[2].padStart(w(2))}  ${hdr[3].padStart(w(3))}  ${hdr[4]}`);
  console.log(`  ${"-".repeat(w(0))}  ${"-".repeat(w(1))}  ${"-".repeat(w(2))}  ${"-".repeat(w(3))}  ${"-".repeat(26)}`);
  for (const r of rows) {
    console.log(`  ${r[0].padEnd(w(0))}  ${r[1].padEnd(w(1))}  ${r[2].padStart(w(2))}  ${r[3].padStart(w(3))}  ${r[4]}`);
    if (r[5]) console.log(`  ${" ".repeat(w(0))}  ${" ".repeat(w(1))}  ${" ".repeat(w(2))}  ${" ".repeat(w(3))}  ${r[5]}`);
  }

  console.log(`\n  EIP-170 RUNTIME SIZE — limit ${LIMIT.toLocaleString()} bytes\n`);
  const all = await Promise.all(
    MAP.filter(([, fq]) => fq).map(async ([key, fq]) => {
      const a = await artifacts.readArtifact(fq as string);
      return [key, (a.deployedBytecode ?? "0x").length / 2 - 1] as [string, number];
    })
  );
  const seen = new Set<string>();
  for (const [key, size] of all.sort((a, b) => b[1] - a[1])) {
    const pct = ((size / LIMIT) * 100).toFixed(1);
    const bar = "#".repeat(Math.round((size / LIMIT) * 40));
    console.log(`  ${key.padEnd(26)} ${String(size).padStart(6)}  ${pct.padStart(5)}%  ${bar}`);
    seen.add(key);
  }

  console.log(`\n  ${differ} contract(s) DIFFER from v1.0.0 on chain`);
  console.log(`  ${same} IDENTICAL${same ? "  <-- INVESTIGATE" : ""}`);
  console.log(`  ${skipped} not compiled by this project (reported above)`);
  console.log(`  ${oversize} over the ${LIMIT}-byte limit\n`);
  if (same > 0 || oversize > 0) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
