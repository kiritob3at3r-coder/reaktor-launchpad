import * as fs from "fs";
import * as path from "path";

/**
 * The one place a deployment record is resolved. CO6 O-1, extended by CO7 §2.
 *
 * WHY THIS EXISTS
 * ---------------
 * Nine scripts used to reach for `deployments/4663.json` by name, and that file
 * was not the mainnet deployment — it was the devnet "re-served under chain id
 * 4663 so the devnet is indistinguishable from Robinhood Chain to a wallet",
 * recording anvil accounts #1 and #2 as platformWallet and owner. Two addresses
 * whose private keys are printed in anvil's banner, sitting in the file named
 * after the chain that will hold real money.
 *
 * CO8 REPLACED THE MIRROR TIER WITH TWO STAGES ON THE SAME CHAIN
 * --------------------------------------------------------------
 * The anvil devnet is gone, and so is MirrorChain. Both stages now run against
 * REAL Robinhood mainnet, chain 4663, through the same production RPC:
 *
 *     DEPLOY_ENV=dryrun   -> deployments/dryrun-4663.json   scaled anchors, throwaway deployer
 *     DEPLOY_ENV=mainnet  -> deployments/4663.json          production anchors, Safe-owned
 *
 * SO THE RPC HOST NO LONGER DISCRIMINATES — both stages use the same endpoint.
 * That is a deliberate change of threat model: under CO7 the danger was writing
 * one chain's addresses into another chain's file, and the host told them
 * apart. Now both stages are the same chain, and the danger is a throwaway
 * rehearsal overwriting the production artifact.
 *
 * The host check therefore becomes a check that we are on PRODUCTION at all
 * (never the retired mirror), and the separation between stages is carried by
 * `DEPLOY_ENV` plus a hard, asserted-in-code refusal: a dryrun run can never
 * write `4663.json`, under any code path. See `assertCanWrite`.
 */

/**
 * Anvil's default accounts, derived from the public `test test … junk`
 * mnemonic. Compared by ADDRESS rather than key, so this catches an address
 * pasted out of a log even when no key is present anywhere.
 *
 * CO7 §1 removed the anvil devnet and required that no dev-key references
 * survive the sweep. CO7 §4 requires this guard to STAY, and the two are not in
 * conflict: what died is the wiring that USED these accounts. This list is the
 * check that they never come back, and it is more load-bearing now, not less —
 * MirrorChain rejects them for its own reasons (they carry inherited mainnet
 * 7702 delegations), which means a paste of one fails in a way that looks like
 * a chain problem rather than a key problem. This names it correctly.
 *
 * Kept in step with the same list in `09-preflight.ts` (CO5 L7); that check
 * covers env-configured roles, this one covers what is written in artifacts.
 */
export const WELL_KNOWN_ANVIL = new Set([
  "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266",
  "0x70997970c51812dc3a010c7d01b50e0d17dc79c8",
  "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc",
  "0x90f79bf6eb2c4f870365e785982e1f101e93b906",
  "0x15d34aaf54267db7d7c367839aaf71a00a2c6a65",
  "0x9965507d1a55bcc2695c58ba16fb37d819b0a4dc",
  "0x976ea74026e726554db657fa54763abd0c3a0aa9",
  "0x14dc79964da2c08b23698b3d3cc7ca32193d9955",
  "0x23618e81e3f5cdf7f54c3d65f7fbc0abf5b21e8f",
  "0xa0ee7a142d267c1f36714e4a8f75612f20a79720",
]);

/** Both worlds report this. It is not a discriminator — see DEPLOY_ENV. */
export const CHAIN_ID = 4663;

/** Retained under its old name; several scripts import it. */
export const MAINNET_CHAIN_ID = CHAIN_ID;

export type DeployEnv = "dryrun" | "mainnet";

/**
 * The production endpoint, exact — never a substring.
 *
 * `robin.nexus-aio.com` and the retired `rpc-mirror.nexus-aio.com` share a
 * registrable domain, so any `includes()` or suffix test is one typo away from
 * accepting the wrong host. Equality is the only comparison used here.
 *
 * BOTH STAGES REQUIRE THIS SAME HOST (CO8): dryrun is real mainnet too, just
 * with scaled anchors and a throwaway deployer.
 */
export const PRODUCTION_RPC_HOST = "robin.nexus-aio.com";

/** Retired. Kept named so the write gate can reject it explicitly. */
export const RETIRED_MIRROR_HOST = "rpc-mirror.nexus-aio.com";

export const RPC_HOSTS: Record<DeployEnv, string> = {
  dryrun: PRODUCTION_RPC_HOST,
  mainnet: PRODUCTION_RPC_HOST,
};

const DIR = path.join(__dirname, "..", "..", "deployments");

/**
 * The target world. DELIBERATELY HAS NO DEFAULT.
 *
 * A default here is a loaded gun: whichever value it took, some script run with
 * a forgotten env var would one day act on the wrong chain while reporting the
 * other. Making it explicit costs one env var per invocation and removes the
 * entire class of mistake.
 */
export function deployEnv(): DeployEnv {
  const raw = (process.env.DEPLOY_ENV ?? "").trim().toLowerCase();
  if (raw === "dryrun" || raw === "mainnet") return raw;
  if (raw === "mirror") {
    throw new Error(
      `DEPLOY_ENV="mirror" was retired by CO8. The MirrorChain tier is gone;\n` +
      `  both stages now run on real chain ${CHAIN_ID}. Use "dryrun" or "mainnet".`
    );
  }
  throw new Error(
    raw
      ? `DEPLOY_ENV="${raw}" is not valid. Use "dryrun" or "mainnet".`
      : `DEPLOY_ENV is unset. Set it to "dryrun" or "mainnet" — there is no default,\n` +
        `  because both stages write to the SAME chain and only this tells them apart.`
  );
}

/** `dryrun-4663.json` or `4663.json`. */
export function deploymentPath(env: DeployEnv = deployEnv()): string {
  return path.join(DIR, env === "dryrun" ? `dryrun-${CHAIN_ID}.json` : `${CHAIN_ID}.json`);
}

/** Hostname of a URL, or null when it cannot be parsed. Never the path. */
export function hostOf(url: string | undefined): string | null {
  if (!url) return null;
  try { return new URL(url).hostname.toLowerCase(); } catch { return null; }
}

/**
 * The write gate. Call before persisting any deployment record.
 *
 * TWO INDEPENDENT CHECKS, because under CO8 the host no longer separates the
 * stages — both run on production chain 4663.
 *
 *   1. THE HOST MUST BE PRODUCTION. Not the retired mirror, not an unrecognised
 *      endpoint. Fail-closed: a new endpoint has to be added here deliberately.
 *
 *   2. A DRYRUN RUN CAN NEVER WRITE `4663.json`. CO8 §4.2(8) requires this
 *      asserted in code rather than relied upon from the filename logic, and
 *      that distinction is the whole point: `deploymentPath()` already returns
 *      the right name, so this check only ever fires if some other code path
 *      passes an explicit path. It is the backstop for the bug that has not
 *      been written yet.
 */
export function assertCanWrite(env: DeployEnv, rpcUrl: string | undefined, targetPath?: string): void {
  const host = hostOf(rpcUrl);

  if (!host) {
    throw new Error(`REFUSING to write a ${env} deployment: RPC URL is unset or unparseable.`);
  }
  if (host === RETIRED_MIRROR_HOST) {
    throw new Error(
      `REFUSING: the RPC host is ${RETIRED_MIRROR_HOST}, the MirrorChain endpoint retired by CO8.\n` +
      `  Both stages now target production (${PRODUCTION_RPC_HOST}).`
    );
  }
  if (host !== PRODUCTION_RPC_HOST) {
    throw new Error(
      `REFUSING to write a ${env} deployment.\n` +
      `    required RPC host ${PRODUCTION_RPC_HOST}\n` +
      `    actual   RPC host ${host}\n` +
      `  Unrecognised endpoint. Add it to this gate deliberately if it is legitimate.`
    );
  }

  // (2) The hard separation between the two stages.
  const target = targetPath ?? deploymentPath(env);
  const mainnetSlot = path.join(DIR, `${CHAIN_ID}.json`);
  if (env === "dryrun" && path.resolve(target) === path.resolve(mainnetSlot)) {
    throw new Error(
      `REFUSING: DEPLOY_ENV=dryrun attempted to write deployments/${CHAIN_ID}.json.\n` +
      `  That slot is reserved for a genuine production deploy. A rehearsal must never\n` +
      `  occupy it — see CO8 §4.2(8).`
    );
  }
  if (env === "mainnet" && path.resolve(target) !== path.resolve(mainnetSlot)) {
    throw new Error(
      `REFUSING: DEPLOY_ENV=mainnet attempted to write ${path.relative(process.cwd(), target)}\n` +
      `  instead of deployments/${CHAIN_ID}.json. A production deploy writes the production slot.`
    );
  }
}

/**
 * Every address-shaped string in a deployment record, with the JSON path that
 * led to it — so a hit can be reported as `reaktor.owner`, not just "somewhere".
 */
export function addressesIn(obj: any, prefix = ""): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  if (obj === null || obj === undefined) return out;
  if (typeof obj === "string") {
    if (/^0x[0-9a-fA-F]{40}$/.test(obj)) out.push([prefix || "(root)", obj]);
    return out;
  }
  if (typeof obj !== "object") return out;
  for (const [k, v] of Object.entries(obj)) {
    out.push(...addressesIn(v, prefix ? `${prefix}.${k}` : k));
  }
  return out;
}

/** Well-known anvil addresses present anywhere in a record. */
export function anvilAddressesIn(record: any): Array<[string, string]> {
  return addressesIn(record).filter(([, a]) => WELL_KNOWN_ANVIL.has(a.toLowerCase()));
}

/**
 * Load the deployment record for the selected world.
 *
 * On MAINNET this refuses to return a record containing any well-known anvil
 * address. It is a throw rather than a warning for the same reason the L7 key
 * check blocks: there is no legitimate reason for one of those addresses to
 * appear in a mainnet artifact, and every caller goes on to send transactions
 * to whatever this returns.
 */
export function loadDeployment(env: DeployEnv = deployEnv()): any {
  const file = deploymentPath(env);

  if (!fs.existsSync(file)) {
    const other: DeployEnv = env === "dryrun" ? "mainnet" : "dryrun";
    const otherFile = deploymentPath(other);
    throw new Error(
      `no ${env} deployment (expected ${path.relative(process.cwd(), file)}).\n` +
      (fs.existsSync(otherFile)
        ? `  A ${other.toUpperCase()} record exists at ${path.relative(process.cwd(), otherFile)}.\n` +
          `  It is deliberately not loaded for DEPLOY_ENV=${env}. Set DEPLOY_ENV=${other} if that\n` +
          `  is the stage you meant.`
        : `  Nothing has been deployed for ${env} yet — deploy first, or check DEPLOY_ENV.`)
    );
  }

  const record = JSON.parse(fs.readFileSync(file, "utf8"));

  if (env === "mainnet") {
    const hits = anvilAddressesIn(record);
    if (hits.length > 0) {
      throw new Error(
        `REFUSING: deployments/${CHAIN_ID}.json contains well-known anvil test addresses.\n` +
        hits.map(([p, a]) => `    ${p} = ${a}`).join("\n") +
        `\n  Their private keys are public. This record cannot describe a real mainnet\n` +
        `  deployment; it is almost certainly a rehearsal artifact in the mainnet slot.`
      );
    }
  }

  return record;
}

/**
 * The v4 addresses, which are chain-level facts rather than Reaktor state.
 *
 * NO CROSS-WORLD FALLBACK. Before CO7 this fell back to the devnet record,
 * which was safe only because the devnet's v4 was a byte-for-byte transplant of
 * production's at identical addresses. MirrorChain is a different chain that we
 * do not control, so the same assumption is no longer ours to make — CO7 §3
 * requires the canonical v4 contracts to be CONFIRMED on the mirror through the
 * proxy-view layer rather than presumed. A silent fallback would let a deploy
 * proceed against addresses nobody verified.
 *
 * So: a world's v4 addresses come from that world's own record, or this throws.
 */
export function loadV4(env: DeployEnv = deployEnv()): any {
  const file = deploymentPath(env);
  if (fs.existsSync(file)) {
    const r = JSON.parse(fs.readFileSync(file, "utf8"));
    if (r.uniswapV4) return r.uniswapV4;
  }
  throw new Error(
    `no uniswapV4 addresses recorded for ${env} (${path.relative(process.cwd(), file)}).\n` +
    `  Run the ${env} preflight first — it confirms the canonical v4 contracts on chain\n` +
    `  and records them. They are never inherited from the other stage.`
  );
}
