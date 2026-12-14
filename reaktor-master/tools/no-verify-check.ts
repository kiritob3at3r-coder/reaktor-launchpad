/**
 * THE NO-VERIFICATION TRIPWIRE.  (REDEPLOY step 1e)
 *
 * Reaktor v1.1.0 ships with its contract source UNPUBLISHED, by decision. This
 * fails — loudly, with a non-zero exit — if the machinery for publishing it
 * comes back into the repo.
 *
 * WHY THIS FILE LIVES IN `tools/` AND NOT IN `scripts/`.
 * ------------------------------------------------------
 * The scanned scope is `hardhat.config.ts`, `scripts/`, `lib/` and `ops/`. A
 * checker has to contain the strings it bans, so a checker inside `scripts/`
 * would flag itself, and the usual fix — "the linter does not lint itself" —
 * punches an exempt hole in the one directory most worth policing. Moving the
 * checker out of scope instead means the scan needs NO exemptions at all:
 * every file under every scanned path is checked, with nothing skipped.
 *
 * THERE IS NO CARVE-OUT FOR EXPLORER LINKS, AND THAT IS DELIBERATE.
 * -----------------------------------------------------------------
 * An explorer base URL used only to build human-facing links would be
 * harmless, and the original plan was to exempt it. The exemption turned out
 * to be unnecessary and actively unwise:
 *
 *   - unnecessary, because the explorer host now lives in `EXPLORER_BASE_URL`
 *     in the environment, read in exactly one place (`scripts/lib/explorer.ts`),
 *     so no vendor name appears in source at all;
 *   - unwise, because a verifier and an explorer are habitually the same
 *     vendor on the same domain. `https://x.example.com` as a link target and
 *     `https://x.example.com/api` as a submission endpoint are one character
 *     apart, and a pattern loose enough to permit the first permits the second.
 *
 * So: zero occurrences, no exceptions. If a link target is ever needed again,
 * the answer is `EXPLORER_BASE_URL`, and the failure message below says so.
 */

import * as fs from "fs";
import * as path from "path";

const ROOT = path.join(__dirname, "..");

/**
 * Every path that must stay clean. A path that does not exist is not an error
 * — `lib/` has never existed at the repo root — but it is REPORTED, so that a
 * directory silently renamed out from under this check cannot read as a pass.
 */
const SCOPE = [
  "hardhat.config.ts",
  "scripts",
  "lib",
  "ops",
  // Beyond the specified scope, and worth it: a reinstated devDependency or a
  // reinstated `make verify` target is the same regression arriving by a
  // different door.
  "package.json",
  "Makefile",
];

/** Case-insensitive. Each is a plain substring, not a pattern. */
const FORBIDDEN = [
  "sourcify",
  "verify:verify",
  "hardhat-verify",
  "etherscan",
  "blockscout",
  "/v2/verify",
];

const SKIP_DIRS = new Set(["node_modules", ".git", "artifacts", "cache", "typechain-types"]);
const TEXT = /\.(ts|js|mjs|cjs|json|sh|md|ya?ml|sol|txt|env|example|Makefile)$/i;

function filesUnder(rel: string): string[] {
  const abs = path.join(ROOT, rel);
  if (!fs.existsSync(abs)) return [];
  const st = fs.statSync(abs);
  if (st.isFile()) return [rel];
  const out: string[] = [];
  for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      out.push(...filesUnder(path.join(rel, entry.name)));
    } else if (TEXT.test(entry.name) || entry.name === "Makefile") {
      out.push(path.join(rel, entry.name));
    }
  }
  return out;
}

interface Hit { file: string; line: number; term: string; text: string }

function scan(): { hits: Hit[]; scanned: number; missing: string[] } {
  const hits: Hit[] = [];
  const missing: string[] = [];
  let scanned = 0;

  for (const rel of SCOPE) {
    if (!fs.existsSync(path.join(ROOT, rel))) { missing.push(rel); continue; }
    for (const file of filesUnder(rel)) {
      scanned++;
      const lines = fs.readFileSync(path.join(ROOT, file), "utf8").split("\n");
      lines.forEach((text, i) => {
        const lower = text.toLowerCase();
        for (const term of FORBIDDEN) {
          if (lower.includes(term)) {
            hits.push({ file, line: i + 1, term, text: text.trim().slice(0, 120) });
          }
        }
      });
    }
  }
  return { hits, scanned, missing };
}

/**
 * Positive assertions. The string scan proves an absence; these prove the
 * presences that absence depends on. A repo can be free of every banned term
 * and still verify, if the plugin is installed and the task is live.
 */
function assertions(): Array<[boolean, string, string]> {
  const cfg = fs.readFileSync(path.join(ROOT, "hardhat.config.ts"), "utf8");
  const out: Array<[boolean, string, string]> = [];

  out.push([
    /task\(\s*["']verify["']/.test(cfg) && /setAction/.test(cfg),
    "hardhat.config.ts overrides the `verify` task",
    "the kill switch is gone — `npx hardhat verify` would run the plugin's own action",
  ]);

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
  out.push([
    !Object.keys(deps).some((d) => d.includes("verify")),
    "no verification plugin in package.json dependencies",
    "a verification plugin is a declared dependency again",
  ]);

  out.push([
    !fs.existsSync(path.join(ROOT, "scripts", "verify-all.ts")),
    "scripts/verify-all.ts is absent (archived to graveyard/superseded/)",
    "the submitter is back in scripts/",
  ]);

  const explorer = path.join(ROOT, "scripts", "lib", "explorer.ts");
  out.push([
    fs.existsSync(explorer) &&
      /process\.env\.EXPLORER_BASE_URL/.test(fs.readFileSync(explorer, "utf8")),
    "the explorer host is read from EXPLORER_BASE_URL, not written in source",
    "scripts/lib/explorer.ts no longer sources the host from the environment",
  ]);

  return out;
}

/**
 * Run the whole check and return what it found, printing as it goes.
 *
 * Exported so `scripts/09-preflight.ts` can embed this output in its own
 * report rather than shelling out to a second process — the preflight is the
 * thing a human reads before a deploy, so the no-verification result has to
 * appear there, not in a separate terminal somebody might not run.
 */
export function runNoVerifyCheck(indent = "  "): number {
  const p = (s = "") => console.log(s ? `${indent}${s}` : "");
  const selfTest = FORBIDDEN.every((t) => `prefix ${t} suffix`.toLowerCase().includes(t));
  p();
  p(`NO-VERIFICATION CHECK — ${FORBIDDEN.length} forbidden term(s)`);
  p();
  if (!selfTest) {
    p("the term list failed its own self-test — refusing to report a pass");
    return 1;
  }

  const { hits, scanned, missing } = scan();
  let failed = 0;

  for (const [ok, pass, fail] of assertions()) {
    p(`${ok ? "OK  " : "FAIL"}  ${ok ? pass : fail}`);
    if (!ok) failed++;
  }

  p();
  for (const m of missing) p(`NOTE  ${m} does not exist — nothing to scan there`);
  p(`OK    scanned ${scanned} file(s) across ${SCOPE.length - missing.length} path(s), no exemptions`);
  p();

  if (hits.length > 0) {
    failed += hits.length;
    p(`${hits.length} FORBIDDEN OCCURRENCE(S):`);
    p();
    for (const h of hits) {
      p(`FAIL  ${h.file}:${h.line}  "${h.term}"`);
      p(`      ${h.text}`);
    }
    p();
    p("Reaktor v1.1.0 ships UNVERIFIED by decision. Do not re-add verifier");
    p("configuration, a submission script, or a verification plugin.");
    p("If you need an explorer URL for a human-facing LINK, set");
    p("EXPLORER_BASE_URL in .env and read it via scripts/lib/explorer.ts —");
    p("no vendor hostname belongs in source.");
    p();
  } else {
    p("OK    no forbidden term appears in any scanned file");
    p();
  }

  if (failed > 0) {
    p(`NOT CLEAN — ${failed} finding(s).`);
    p();
  } else {
    p("CLEAN — no verification path exists in this repo.");
    p();
  }
  return failed;
}

// Run standalone only when invoked directly, so importing it from the
// preflight does not trigger a second report or a process.exit.
if (require.main === module) {
  process.exit(runNoVerifyCheck() > 0 ? 1 : 0);
}
