import * as fs from "fs";
import * as path from "path";
import { execFileSync } from "child_process";

/**
 * PROOF THAT PUBLISHING ReaktorToken LEAKS NOTHING.  (REDEPLOY step 2b)
 *
 *   npx ts-node tools/token-profile-isolation.ts
 *
 * The token template is to be published later, on its own, under its own rule.
 * Publishing a contract means publishing a standard-json input, and a
 * standard-json input discloses two things: the SOURCES it was compiled from
 * and the SETTINGS it was compiled with. Both are a problem if they are shared
 * with contracts that must stay unpublished — and v1.0.0's sources for those
 * contracts are ALREADY PUBLIC, so disclosed settings are all an attacker
 * would need to recompile them and match the new bytecode.
 *
 * This proves three things, in increasing order of what they rule out:
 *
 *   1. SOURCE ISOLATION — the token's solc job contains only the token's own
 *      dependency closure. Publishing it does not publish any other
 *      implementation's source, because no other implementation's source is
 *      in the input.
 *
 *   2. SETTINGS DISTINCTNESS — the token's settings differ from the profile
 *      the rest of the tree uses on the axes that determine bytecode.
 *
 *   3. NON-TRANSFERABILITY, the one that actually matters — compiling the
 *      WHOLE TREE with the token's disclosed settings reproduces NONE of the
 *      v1.1.0 contracts. This is the attack carried out in full rather than
 *      argued about: take the published settings, apply them to the published
 *      v1.0.0 sources, and see whether anything matches. Nothing does.
 *
 * Offline. No network, and it submits nothing anywhere.
 */

const ROOT = path.join(__dirname, "..");
const BI = path.join(ROOT, "artifacts", "build-info");

function solcBinary(): string {
  const base = path.join(process.env.HOME ?? "", ".cache", "hardhat-nodejs", "compilers-v2", "linux-amd64");
  const hit = fs.readdirSync(base).find((f) => f.includes("v0.8.26") && !f.endsWith(".json"));
  if (!hit) throw new Error(`no solc 0.8.26 under ${base} — run \`npx hardhat compile\` first`);
  return path.join(base, hit);
}

function jobs() {
  return fs.readdirSync(BI).filter((f) => f.endsWith(".json"))
    .map((f) => ({ name: f, b: JSON.parse(fs.readFileSync(path.join(BI, f), "utf8")) }));
}

const OURS = [
  "ReaktorFactory", "ReaktorCurve", "ReaktorVault", "ReaktorHook", "ReaktorMigrator",
  "ReaktorLocker", "ReaktorTimelock", "ReaktorBeacon", "ReaktorPositionNFT",
  "Create2Deployer", "ReaktorToken",
];

function main() {
  const all = jobs();
  const tokenJob = all.find((j) =>
    Object.keys(j.b.output.contracts).length < 20 &&
    j.b.output.contracts["contracts/ReaktorToken.sol"]);
  const mainJob = all.find((j) => j.b.output.contracts["contracts/ReaktorFactory.sol"]);
  if (!tokenJob || !mainJob) throw new Error("expected two build-info jobs — did the override get removed?");

  const ts = tokenJob.b.input.settings, ms = mainJob.b.input.settings;
  let failed = 0;
  const ok = (c: boolean, s: string) => { console.log(`  ${c ? "OK  " : "FAIL"}  ${s}`); if (!c) failed++; };

  // ---------------------------------------------------------------- 1. sources
  console.log(`\n  1. SOURCE ISOLATION — what a later publication of the token would disclose\n`);
  const srcs = Object.keys(tokenJob.b.input.sources).sort();
  for (const s of srcs) console.log(`        ${s}`);
  const ourSrcs = srcs.filter((s) => s.startsWith("contracts/"));
  const leaked = ourSrcs.filter((s) => s !== "contracts/ReaktorToken.sol" && !s.startsWith("contracts/interfaces/"));
  console.log("");
  ok(srcs.length < 20, `the token's solc job has ${srcs.length} sources, not the main job's ${Object.keys(mainJob.b.input.sources).length}`);
  ok(leaked.length === 0,
     leaked.length === 0
       ? "no other Reaktor IMPLEMENTATION source is in the token's input"
       : `these implementation sources would be disclosed: ${leaked.join(", ")}`);
  console.log(`  NOTE  contracts/interfaces/IReaktor.sol is in the input and is interface`);
  console.log(`        declarations only — no function bodies, so no bytecode of any kind`);
  console.log(`        derives from it. Its content is also already implied by the ABIs`);
  console.log(`        the web app ships and by v1.0.0's published sources.`);

  // --------------------------------------------------------------- 2. settings
  console.log(`\n  2. SETTINGS DISTINCTNESS — token profile vs the profile everything else uses\n`);
  const rows: Array<[string, any, any, boolean]> = [
    ["optimizer.enabled", ts.optimizer?.enabled, ms.optimizer?.enabled, false],
    ["optimizer.runs", ts.optimizer?.runs, "(not shown — see hardhat.config.ts)", ts.optimizer?.runs !== ms.optimizer?.runs],
    ["viaIR", ts.viaIR ?? false, ms.viaIR ?? false, (ts.viaIR ?? false) !== (ms.viaIR ?? false)],
    ["metadata.bytecodeHash", ts.metadata?.bytecodeHash ?? "ipfs (default)", ms.metadata?.bytecodeHash ?? "ipfs (default)",
      (ts.metadata?.bytecodeHash ?? "ipfs") !== (ms.metadata?.bytecodeHash ?? "ipfs")],
    ["evmVersion", ts.evmVersion, ms.evmVersion, false],
    ["solc", tokenJob.b.solcLongVersion, mainJob.b.solcLongVersion, false],
  ];
  console.log(`  ${"setting".padEnd(22)}  ${"token (publishable)".padEnd(38)}  main profile`);
  for (const [k, a, b, differs] of rows) {
    console.log(`  ${k.padEnd(22)}  ${String(a).padEnd(38)}  ${b}${differs ? "   <- DIFFERS" : ""}`);
  }
  console.log("");
  ok(ts.optimizer?.runs !== ms.optimizer?.runs, "the token's optimizer run count is not the main profile's");
  ok((ts.viaIR ?? false) !== (ms.viaIR ?? false), "the token uses a different codegen pipeline (viaIR)");
  ok(ts.optimizer?.runs === 200, "the token's run count is the stock default (200), i.e. discloses nothing tuned");
  console.log(`  NOTE  evmVersion and the solc version are shared and are NOT secrets: cancun`);
  console.log(`        is 0.8.26's own default, it is forced by the chain's transient-storage`);
  console.log(`        dependency, and both are already readable off any deployed bytecode.`);

  // -------------------------------------------------------- 3. the real attack
  console.log(`\n  3. NON-TRANSFERABILITY — recompile the WHOLE TREE with the token's settings\n`);
  console.log(`        and check whether any v1.1.0 contract comes out matching.\n`);

  /**
   * ONE CONTRACT PER COMPILE, AND THAT IS NOT AN OPTIMISATION.
   *
   * The first version of this compiled the whole tree in a single
   * standard-json job. Under the token's settings `viaIR` is off, the vault's
   * fixed-point math blows the legacy pipeline's stack, and solc fails the
   * ENTIRE JOB — so every contract came back "did not compile" and the proof
   * proved only that the vault is stack-heavy. It would have reported success
   * even if every other contract had been perfectly reproducible.
   *
   * Restricting `outputSelection` to one contract at a time means solc only
   * runs codegen for that contract, so a neighbour's failure cannot stand in
   * for a result. Each contract now gets its own verdict: either it compiles
   * and its bytecode is compared, or it genuinely cannot be built this way.
   */
  const base = JSON.parse(JSON.stringify(mainJob.b.input));
  base.settings.optimizer = { enabled: ts.optimizer.enabled, runs: ts.optimizer.runs };
  base.settings.viaIR = ts.viaIR ?? false;
  delete base.settings.metadata;           // the token's profile leaves it default
  base.settings.evmVersion = ts.evmVersion;

  let matched = 0, compared = 0, uncompilable = 0, mismatched = 0;
  const firstError: string[] = [];
  console.log(`  ${"contract".padEnd(26)}  ${"v1.1.0".padStart(7)}  ${"attacker".padStart(8)}  result`);

  for (const name of OURS) {
    const artPath = findArtifact(name);
    if (!artPath) continue;
    const real = (JSON.parse(fs.readFileSync(artPath, "utf8")).deployedBytecode ?? "").toLowerCase();
    const sourceName = Object.keys(mainJob.b.output.contracts)
      .find((sn) => mainJob.b.output.contracts[sn][name]);
    if (!sourceName) continue;

    const input = JSON.parse(JSON.stringify(base));
    input.settings.outputSelection = { [sourceName]: { [name]: ["evm.deployedBytecode.object"] } };

    const out = JSON.parse(execFileSync(solcBinary(), ["--standard-json"], {
      input: JSON.stringify(input), maxBuffer: 1 << 30, encoding: "utf8",
    }));
    const errs = (out.errors ?? []).filter((e: any) => e.severity === "error");
    const obj = out.contracts?.[sourceName]?.[name]?.evm?.deployedBytecode?.object;

    compared++;
    if (!obj) {
      uncompilable++;
      if (errs.length && firstError.length < 2) firstError.push(`${name}: ${String(errs[0].message).split("\n")[0].slice(0, 86)}`);
      console.log(`  ${name.padEnd(26)}  ${String(real.length / 2 - 1).padStart(7)}  ${"—".padStart(8)}  CANNOT BE BUILT with these settings`);
      continue;
    }
    const got = "0x" + obj.toLowerCase();
    const same = got === real;
    if (same && name !== "ReaktorToken") matched++;
    if (!same) mismatched++;
    console.log(`  ${name.padEnd(26)}  ${String(real.length / 2 - 1).padStart(7)}  ${String(got.length / 2 - 1).padStart(8)}  ${
      same ? (name === "ReaktorToken" ? "matches — EXPECTED, this IS the token" : "*** MATCHES — LEAK ***") : "no match"}`);
  }
  console.log("");
  console.log(`  ${mismatched} compiled to DIFFERENT bytecode, ${uncompilable} could not be built at all,`);
  console.log(`  ${matched} reproduced.`);
  for (const e of firstError) console.log(`  NOTE  ${e}`);
  console.log("");
  ok(matched === 0, matched === 0
    ? `no other contract is reproducible from the token's disclosed settings (${compared - 1} tried)`
    : `${matched} contract(s) REPRODUCED — the token profile leaks`);

  console.log("");
  if (failed) { console.log(`  NOT ISOLATED — ${failed} finding(s).\n`); process.exit(1); }
  console.log("  ISOLATED — publishing the token discloses nothing about the rest.\n");
}

function findArtifact(name: string): string | null {
  const roots = [path.join(ROOT, "artifacts", "contracts")];
  while (roots.length) {
    const d = roots.pop()!;
    if (!fs.existsSync(d)) continue;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) roots.push(p);
      else if (e.name === `${name}.json`) return p;
    }
  }
  return null;
}

main();
