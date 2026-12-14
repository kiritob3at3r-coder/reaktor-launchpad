import { expect } from "chai";
import * as path from "path";
import {
  assertCanWrite, deploymentPath, deployEnv, hostOf,
  PRODUCTION_RPC_HOST, RETIRED_MIRROR_HOST, CHAIN_ID,
} from "../scripts/lib/deployments";

/**
 * CO8 §4.2(8) — THE WRITE GATE, asserted in code as the order requires.
 *
 * Both stages run on the same chain through the same endpoint, so the host no
 * longer separates them and `DEPLOY_ENV` is the only thing that does. The gate
 * is the backstop for the bug that has not been written yet: `deploymentPath()`
 * already returns the right filename, so these refusals only ever fire if some
 * future code path passes an explicit path.
 *
 * Proved here rather than only in the fork campaign, because a property that
 * can only be checked by a twenty-minute fork run is a property nobody checks.
 */
describe("CO8 §4.2(8) — the deployment write gate", () => {
  const PROD = `https://${PRODUCTION_RPC_HOST}/aaaaaaaaaaaaaaaaaaaa`;
  const MAINNET_SLOT = deploymentPath("mainnet");
  const DRYRUN_SLOT = deploymentPath("dryrun");

  const refuses = (fn: () => void): string | null => {
    try { fn(); return null; } catch (e: any) { return e.message as string; }
  };

  it("a dryrun run can NEVER write 4663.json", () => {
    const why = refuses(() => assertCanWrite("dryrun", PROD, MAINNET_SLOT));
    expect(why, "dryrun was allowed to write the production slot").to.be.a("string");
    expect(why).to.contain(`${CHAIN_ID}.json`);
  });

  it("a mainnet run can NEVER write anywhere but 4663.json", () => {
    expect(refuses(() => assertCanWrite("mainnet", PROD, DRYRUN_SLOT)),
      "mainnet was allowed to write the rehearsal slot").to.be.a("string");
    expect(refuses(() => assertCanWrite("mainnet", PROD, path.join(path.dirname(MAINNET_SLOT), "whatever.json"))))
      .to.be.a("string");
  });

  it("each stage can write its own slot", () => {
    expect(refuses(() => assertCanWrite("dryrun", PROD, DRYRUN_SLOT))).to.equal(null);
    expect(refuses(() => assertCanWrite("mainnet", PROD, MAINNET_SLOT))).to.equal(null);
    // And with no explicit path at all, which is how every caller uses it.
    expect(refuses(() => assertCanWrite("dryrun", PROD))).to.equal(null);
    expect(refuses(() => assertCanWrite("mainnet", PROD))).to.equal(null);
  });

  it("the filenames are the two the order names, and they differ", () => {
    expect(path.basename(DRYRUN_SLOT)).to.equal(`dryrun-${CHAIN_ID}.json`);
    expect(path.basename(MAINNET_SLOT)).to.equal(`${CHAIN_ID}.json`);
    expect(DRYRUN_SLOT).to.not.equal(MAINNET_SLOT);
  });

  /**
   * FAIL-CLOSED ON THE HOST, in both directions. The retired mirror is rejected
   * BY NAME rather than merely failing to match, because "unrecognised
   * endpoint" is a worse message than "that tier is gone".
   */
  it("refuses the retired mirror host by name, and anything unrecognised", () => {
    const mirror = refuses(() => assertCanWrite("dryrun", `https://${RETIRED_MIRROR_HOST}/x`, DRYRUN_SLOT));
    expect(mirror).to.be.a("string");
    expect(mirror).to.contain(RETIRED_MIRROR_HOST);

    for (const bad of ["https://example.com/rpc/abc", "http://127.0.0.1:8545", "not a url", ""]) {
      expect(refuses(() => assertCanWrite("dryrun", bad, DRYRUN_SLOT)), `accepted "${bad}"`).to.be.a("string");
    }
  });

  /**
   * The host comparison is EQUALITY, never a substring: the production host and
   * the retired mirror share a registrable domain, so a suffix test is one typo
   * away from accepting the wrong one.
   */
  it("matches the production host exactly, not as a substring", () => {
    for (const bad of [
      `https://evil-${PRODUCTION_RPC_HOST}/x`,
      `https://${PRODUCTION_RPC_HOST}.attacker.net/x`,
      `https://sub.${PRODUCTION_RPC_HOST}/x`,
    ]) {
      expect(hostOf(bad)).to.not.equal(PRODUCTION_RPC_HOST);
      expect(refuses(() => assertCanWrite("dryrun", bad, DRYRUN_SLOT)), `accepted "${bad}"`).to.be.a("string");
    }
  });

  it("DEPLOY_ENV has no default, and `mirror` is refused by name", () => {
    const prev = process.env.DEPLOY_ENV;
    try {
      delete process.env.DEPLOY_ENV;
      expect(refuses(() => deployEnv()), "DEPLOY_ENV defaulted to something").to.be.a("string");
      process.env.DEPLOY_ENV = "mirror";
      expect(refuses(() => deployEnv())).to.contain("retired by CO8");
      process.env.DEPLOY_ENV = "dryrun";
      expect(deployEnv()).to.equal("dryrun");
      process.env.DEPLOY_ENV = "MAINNET";
      expect(deployEnv()).to.equal("mainnet");
    } finally {
      if (prev === undefined) delete process.env.DEPLOY_ENV; else process.env.DEPLOY_ENV = prev;
    }
  });
});
