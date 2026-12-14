import * as fs from "fs";
import * as path from "path";

/**
 * CI GUARD — every transaction goes through scripts/lib/tx.ts. (operator ruling 1)
 *
 * WHY A RATCHET RATHER THAN A CLEAN BAR
 * -------------------------------------
 * The repo predates the helper and carries ~40 raw send sites, most of them in
 * one-shot scripts from earlier change orders that no longer run against
 * anything. Failing the build on all of them today would mean either a
 * mechanical rewrite of dead code, or — far more likely — the check being
 * disabled within a week.
 *
 * So the bar is: a file not on the allowlist may have NO raw sends, and a file
 * on it may never gain one. The allowlist is a debt register that can only
 * shrink, and the guarantee the ruling actually asked for — "a future tx path
 * added without the helper fails the build" — holds from the first run.
 */

const ROOT = path.join(__dirname, "..");

/** Files that predate the helper. Counts may fall, never rise. */
const LEGACY: Record<string, number> = {
  // CO8 moved every retired-devnet script to graveyard/retired-devnet/,
  // so the register collapsed from 16 entries to what remains below.
  // It can only shrink.
  "scripts/08-recalibrate.ts": 1,
};

/**
 * ANY `.wait()` OR `.sendTransaction(` IS A RAW SEND.
 *
 * `send()` awaits the receipt internally and returns a result object, so a
 * compliant call site never writes `.wait()` at all — which makes its presence
 * an exact signal and keeps the detector free of parser heuristics. The first
 * version of this matched `await (await … ).wait()` with `[^)]*` in the middle
 * and silently scored 0 on eleven real raw sends, because every one of them
 * contained a nested call like `.connect(who).buy(0n, { value: x })`.
 *
 * LOCAL UNIT TESTS ARE OUT OF SCOPE. They run in hardhat's in-process EVM,
 * where estimation has normal headroom and there is no Nitro. Only
 * test/integration — which targets the mirror — is scanned.
 */
const RAW_SEND = /\.wait\s*\(\s*\)|\.sendTransaction\s*\(/g;

function scan(dir: string, out: Array<[string, number]> = []): Array<[string, number]> {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== "node_modules") scan(p, out); continue; }
    if (!e.name.endsWith(".ts")) continue;
    const rel = path.relative(ROOT, p);
    /**
     * THE SANCTIONED SEND LAYER ITSELF, exempted by PATH not by pattern.
     *
     * `lib/tx.ts` implements the general gas rule for calls. `lib/deploy-steps.ts`
     * implements it for CONTRACT CREATIONS, which `send()` cannot cover because
     * it takes a contract and a method name — a creation has neither.
     * `lib/buy.ts` implements ground rule 4's one documented exception — the flat 3,000,000 pin for a
     * buy that can cross graduation — and must bypass `send()` deliberately,
     * because estimating a graduating buy returns exactly the figure that is
     * unsafe to scale (docs/GAS.md).
     *
     * Both still perform the `status !== 1` and `gasUsed == gasLimit` checks
     * that make an out-of-gas distinguishable from a revert. Anything added
     * here needs the same justification written down.
     */
    if (rel === "scripts/lib/tx.ts" || rel === "scripts/lib/buy.ts"
        || rel === "scripts/lib/deploy-steps.ts"
        || rel === "scripts/lint-tx-paths.ts") continue;

    /**
     * COMMENTS ARE NOT CODE.
     *
     * The first version matched the whole file, so a doc comment that merely
     * mentioned `.wait()` — including the one in deploy-steps.ts explaining why
     * its send is sanctioned — counted as a raw send. A detector that counts
     * prose inflates the numbers it exists to make meaningful.
     *
     * `scanAdmin` already skipped doc-comment lines; `scan` now does the same.
     */
    const src = fs.readFileSync(p, "utf8")
      .split("\n")
      .filter((l) => !/^\s*(\*|\/\/)/.test(l))
      .map((l) => l.replace(/\/\/.*$/, ""))
      .join("\n");
    const n = (src.match(RAW_SEND) ?? []).length;
    if (n > 0) out.push([rel, n]);
  }
  return out;
}

/**
 * STANDING POLICY: MirrorChain is mainnet. Reaktor has no power over the chain.
 *
 * Nothing under scripts/ may read the admin secret or call a cheatcode. Local
 * unit tests under test/ are exempt and must be — they run in hardhat's
 * in-process EVM, where `evm_mine` and `evm_increaseTime` are the only way to
 * test time-dependent behaviour at all, and there is no MirrorChain involved.
 *
 * The distinction is the whole point: a cheatcode against a chain we control
 * for a test is fine; a cheatcode against the chain that stands in for
 * production is a rehearsal of something that will not be available.
 */
const ADMIN_POWERS =
  /MIRROR_ADMIN_SECRET|X-Mirror-Admin|["'`](?:anvil_|evm_snapshot|evm_revert|evm_increaseTime|evm_mine|mirror_setNextBlockTimestamp|mirror_resetFork)/;

function scanAdmin(dir: string): Array<[string, string]> {
  const hits: Array<[string, string]> = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p2 = path.join(d, e.name);
      if (e.isDirectory()) { if (e.name !== "node_modules") walk(p2); continue; }
      if (!e.name.endsWith(".ts")) continue;
      const rel = path.relative(ROOT, p2);
      if (rel === "scripts/lint-tx-paths.ts") continue;
      for (const [i, lineSrc] of fs.readFileSync(p2, "utf8").split("\n").entries()) {
        const code = lineSrc.replace(/\/\/.*$/, "");
        if (/^\s*\*/.test(lineSrc)) continue;          // doc comment
        if (ADMIN_POWERS.test(code)) hits.push([`${rel}:${i + 1}`, lineSrc.trim().slice(0, 90)]);
      }
    }
  };
  walk(dir);
  return hits;
}

function main() {
  const admin = scanAdmin(path.join(ROOT, "scripts"));
  if (admin.length) {
    console.log(`\n  admin-power lint — FAIL\n`);
    for (const [where, what] of admin) console.log(`  FAIL      ${where}\n            ${what}`);
    console.log(`\n  MirrorChain is mainnet. Reaktor has no cheatcodes, no admin RPC,`);
    console.log(`  no snapshot/revert, no time manipulation. Unit tests under test/ are exempt.\n`);
    process.exit(1);
  }
  console.log(`\n  admin-power lint — OK (no cheatcodes or admin secret under scripts/)`);

  const found = new Map(scan(path.join(ROOT, "scripts")));
  const integration = path.join(ROOT, "test", "integration");
  if (fs.existsSync(integration)) for (const [f, n] of scan(integration)) found.set(f, n);

  const newOffenders: string[] = [];
  const regressions: string[] = [];
  const improved: string[] = [];

  for (const [file, count] of found) {
    const budget = LEGACY[file];
    if (budget === undefined) newOffenders.push(`${file}  (${count} raw send${count > 1 ? "s" : ""})`);
    else if (count > budget) regressions.push(`${file}  ${budget} -> ${count}`);
  }
  for (const [file, budget] of Object.entries(LEGACY)) {
    const now = found.get(file) ?? 0;
    if (now < budget) improved.push(`${file}  ${budget} -> ${now}  (lower the allowlist)`);
  }

  console.log(`\n  tx-path lint — ${found.size} file(s) with raw sends, ${Object.keys(LEGACY).length} on the allowlist\n`);
  for (const i of improved) console.log(`  IMPROVED  ${i}`);

  if (newOffenders.length || regressions.length) {
    for (const o of newOffenders) console.log(`  FAIL      ${o}\n            not on the allowlist — route it through send() in scripts/lib/tx.ts`);
    for (const r of regressions) console.log(`  FAIL      ${r}\n            raw send count increased on an allowlisted file`);
    console.log(`\n  Every transaction must go through send() — Nitro estimates carry no headroom.\n`);
    process.exit(1);
  }
  console.log(`  OK — no new raw send paths\n`);
}

main();
