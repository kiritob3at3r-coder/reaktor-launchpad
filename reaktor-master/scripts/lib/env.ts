import * as fs from "fs";
import * as path from "path";

/**
 * Writing secrets back into `.env`, and nowhere else. (CO8 ground rule 3)
 *
 * Two scripts generate keys the operator then has to keep —
 * `00-generate-deployer.ts` and `dryrun-lifecycle.ts` — and §5 is explicit
 * about where they go: "Store their keys in `.env` under `DRYRUN_TEST_KEY_1..3`,
 * never in files." So there is exactly one function that writes `.env`, it
 * chmods 600 on every write, and no caller ever prints what it stored.
 *
 * ONE COPY, because the second copy is the one that forgets the chmod.
 */

export const ENV_PATH = path.join(__dirname, "..", "..", ".env");

/**
 * Set `KEY=value` in `.env`, replacing any existing assignment.
 *
 * Comments and ordering of untouched lines are preserved; a replaced key keeps
 * its position rather than migrating to the bottom, so a hand-organised `.env`
 * stays organised. Blank lines are preserved too — stripping them turns a
 * readable file into a wall on the first write.
 */
export function envUpsert(key: string, value: string): void {
  const text = fs.existsSync(ENV_PATH) ? fs.readFileSync(ENV_PATH, "utf8") : "";
  const lines = text.split("\n");
  const re = new RegExp(`^\\s*${key}\\s*=`);
  let replaced = false;
  const out = lines.map((l) => {
    if (!re.test(l)) return l;
    if (replaced) return null;          // a duplicate assignment: drop the rest
    replaced = true;
    return `${key}=${value}`;
  }).filter((l): l is string => l !== null);

  if (!replaced) {
    while (out.length && out[out.length - 1].trim() === "") out.pop();
    out.push(`${key}=${value}`, "");
  }

  fs.writeFileSync(ENV_PATH, out.join("\n"));
  fs.chmodSync(ENV_PATH, 0o600);
}

/** Read a key straight from `.env`, bypassing a stale `process.env`. */
export function envRead(key: string): string | undefined {
  if (!fs.existsSync(ENV_PATH)) return undefined;
  const m = new RegExp(`^\\s*${key}\\s*=(.*)$`, "m").exec(fs.readFileSync(ENV_PATH, "utf8"));
  const v = m?.[1]?.trim();
  return v ? v : undefined;
}
