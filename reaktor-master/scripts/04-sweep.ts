import { ethers } from "hardhat";
import { send } from "./lib/tx";
import { loadDeployment, deployEnv, DeployEnv, CHAIN_ID } from "./lib/deployments";

/**
 * WHICH KEY THE SWEEP BOT SIGNS WITH, chosen explicitly.
 *
 * It used to be whatever `hardhat.config.ts` put at signer 0 for the stage,
 * which on mainnet is `MAINNET_DEPLOYER_KEY` — the production deployer, and
 * under the operator ruling of 2026-10-09 also the production FEE WALLET. That
 * is the wrong key for an unattended loop, twice over:
 *
 *   1. BLAST RADIUS. This process runs every hour, forever, unattended. The
 *      key it holds should be able to pay for gas and nothing else. The fee
 *      wallet's key can move every fee the platform has ever collected.
 *   2. IT WOULD SIMPLY STOP WORKING. The runbook removes
 *      `MAINNET_DEPLOYER_KEY` from `.env` once the deploy proves the deployer
 *      holds no roles (§12). The network's account list then resolves to `[]`,
 *      `getContractAt` gets no signer, and the first write reverts with
 *      "contract runner does not support sending transactions" — an hour after
 *      go-live, in a log nobody is reading.
 *
 * So the signer is resolved here, by name, from `SWEEP_BOT_KEY`. The bot holds
 * no role on any contract and receives nothing: `migrate()` and both sweeps are
 * permissionless and pay the recorded platform wallet and creator regardless of
 * who calls. It only ever needs gas.
 *
 * `DEPLOY_ENV=dryrun` falls back to the rehearsal deployer, because the dry run
 * funds its own wallets from that key and a second funded key there is pure
 * ceremony. Mainnet has no fallback — a missing `SWEEP_BOT_KEY` is an error,
 * not an invitation to reach for the deployer.
 */
let botKeyVar = "";
async function sweepSigner(env: DeployEnv) {
  const dedicated = process.env.SWEEP_BOT_KEY?.trim();
  if (dedicated) {
    botKeyVar = "SWEEP_BOT_KEY";
    return new ethers.Wallet(dedicated, ethers.provider);
  }
  if (env === "mainnet") {
    throw new Error(
      `SWEEP_BOT_KEY is unset. The mainnet sweep bot signs with its own gas-only key —\n` +
      `  it must NOT fall back to MAINNET_DEPLOYER_KEY, which is also the fee wallet and is\n` +
      `  removed from .env after the deploy. Generate one and set SWEEP_BOT_KEY.`
    );
  }
  const stage = process.env.DRYRUN_DEPLOYER_KEY?.trim();
  if (!stage) throw new Error("neither SWEEP_BOT_KEY nor DRYRUN_DEPLOYER_KEY is set — nothing to sign with");
  botKeyVar = "DRYRUN_DEPLOYER_KEY (dryrun fallback)";
  return new ethers.Wallet(stage, ethers.provider);
}

/**
 * Batch sweep of the platform and creator slices across every vault (brief §5).
 *
 * OFF THE CRITICAL PATH, by design (spec §10 bot-risk rule): if this bot never
 * runs again, nothing breaks for any user. Funds simply keep accruing safely
 * inside each vault, and holders' own pull-based claims are unaffected.
 *
 * Safe to run at ANY frequency — sweeps are idempotent: a vault with nothing
 * owed returns 0 and costs only a view call.
 *
 * ---------------------------------------------------------------------------
 * CO4 §2 — AUTO-HEAL DEFERRED GRADUATIONS
 * ---------------------------------------------------------------------------
 * A token whose graduating buy could not seed liquidity sits `graduated &&
 * migrationPending`, waiting for anyone at all to call migrate(). That is safe
 * — invariant 8 guarantees it can never strand — but "safe" is not "good": the
 * token has no market until someone does it, and the most common cause is a
 * buyer's gas limit, which no human should have to notice.
 *
 * So the same pass that sweeps fees also heals deferrals. The bot-risk rule
 * still holds in full, because healing changes nothing about who CAN do it:
 *
 *   - migrate() stays permissionless. Any stranger, the UI's manual button, or
 *     the next run of this bot all work identically.
 *   - the bot holds no privilege the chain recognises. It is just the first
 *     caller, not an authorised one.
 *   - if this bot is dead, a deferral waits instead of healing. Nothing is
 *     lost, no funds move, and the retry is still one transaction away.
 *
 * With the bot up a deferral lasts seconds instead of until someone notices.
 *
 * The retry carries an EXPLICIT, generous gas limit. Estimating it is the one
 * thing that cannot work here: on the InsufficientGas path estimateGas would
 * have to simulate the very migration whose cost is in question, and on the
 * PoolInitFailed path it reverts outright, which would skip the token we most
 * want to retry. A flat limit above the measured 695k sidesteps both.
 */

/** Comfortably above ReaktorCurve.MIGRATION_GAS_REQUIRED (900k). */
/**
 * CO7 ruling 1 — these fixed limits are gone; send() derives the limit from a
 * live estimate. They are kept as documented FLOORS for the one case an
 * estimate cannot cover: a migrate() that is expected to revert, where
 * estimation itself throws and there is nothing to scale.
 */
const MIGRATE_GAS_FLOOR = 2_000_000n;
/** Sweeps cost ~66k; see the note at the call site for why this is not estimated. */
const SWEEP_GAS_LIMIT = 300_000n;
async function main() {
  /**
   * STAGE-AWARE, through the one resolver. (CO8 §2.1)
   *
   * This read `deployments/${chainId}.json` by name, which under CO8 is the
   * PRODUCTION slot — so a `DEPLOY_ENV=dryrun` sweep either failed with "no
   * deployments/4663.json" or, worse, once a production deploy existed, swept
   * production while the operator believed it was rehearsing. Both stages
   * report chain id 4663, so the chain id cannot select the record; only
   * `DEPLOY_ENV` can. See lib/deployments.ts.
   */
  const env = deployEnv();
  const chainId = Number((await ethers.provider.getNetwork()).chainId);
  if (chainId !== CHAIN_ID) {
    throw new Error(`connected to chain ${chainId}, expected ${CHAIN_ID} — refusing to sweep`);
  }
  // The signer FIRST. A bot with no key should say so in the first second of
  // the pass, not after reading an artifact it will never get to use.
  const bot = await sweepSigner(env);

  const deployments = loadDeployment(env);

  const factoryAddr = deployments?.reaktor?.factoryProxy;
  if (!factoryAddr) throw new Error("factoryProxy missing — run scripts/deploy-mainnet.ts first");

  const factory = await ethers.getContractAt("ReaktorFactory", factoryAddr, bot);
  const count = Number(await factory.tokenCount());
  console.log(`\n  sweeping ${count} token(s) — ${env} on chain ${chainId}`);
  console.log(`  signing as ${await bot.getAddress()} (${botKeyVar})\n`);

  let sweptPlatform = 0n;
  let sweptCreator = 0n;
  let skipped = 0;
  let failed = 0;
  let healed = 0;
  let healFailed = 0;

  for (let i = 0; i < count; i++) {
    const token = await factory.allTokens(i);
    const vaultAddr = await factory.vaultForToken(token);
    const vault = await ethers.getContractAt("ReaktorVault", vaultAddr, bot);

    // ---- auto-heal a deferred graduation ---------------------------------
    // Before the sweep, because a token whose liquidity is missing is more
    // urgent than a fee slice, and because migrate() failing must not stop the
    // vault sweep that follows it.
    try {
      const curve = await ethers.getContractAt(
        "ReaktorCurve", await factory.curveForToken(token), bot
      );
      if (await curve.graduated() && await curve.migrationPending()) {
        console.log(`  HEAL ${token} — graduation deferred, retrying migrate()`);
        const rc = (await send("curve.migrate", curve, "migrate", [])).receipt;
        // migrationPending is cleared BEFORE the external call, so a revert
        // inside migrate() rolls the flag back with it — a failed heal leaves
        // the token exactly as it was, still retryable. Re-read rather than
        // assume.
        if (await curve.migrationPending()) {
          healFailed++;
          console.error(`  HEAL INCOMPLETE ${token} — still pending after migrate()`);
        } else {
          healed++;
          console.log(`  HEALED ${token} in ${rc?.gasUsed} gas`);
        }
      }
    } catch (e: any) {
      // A genuine pool failure lands here. Loud, but NOT fatal: the sweep must
      // continue, and the next run will try again. Nothing is lost by waiting.
      healFailed++;
      console.error(`  HEAL FAILED ${token}: ${e.shortMessage ?? e.message}`);
    }

    try {
      const platformOwed = await vault.platformOwed();
      const creatorOwed = await vault.creatorOwed();

      if (platformOwed === 0n && creatorOwed === 0n) {
        skipped++;
        continue;
      }

      /**
       * EXPLICIT GAS LIMITS, for the same reason `migrate` above has one.
       *
       * Both sweeps end in `_send`, a bare `call{value:}` that forwards all
       * remaining gas. Under EIP-150's 63/64 rule an estimate taken at the
       * boundary can be a hair short of what execution actually needs, and
       * ethers adds no buffer — so an auto-estimated sweep reverts with
       * "transaction execution reverted" while the identical call with an
       * explicit limit succeeds. Reproduced on the devnet: `sweepCreator()`
       * failed on estimation and then went through for 66,471 gas when given a
       * limit.
       *
       * That matters here more than anywhere else: this bot is the ONLY thing
       * that delivers creator fees, it is unattended, and the failure is caught
       * by the try/catch below — so the money simply never arrives and the log
       * line is the only trace. 300k is ~4.5x the observed cost.
       */
      if (platformOwed > 0n) {
        await send("vault.sweepPlatform", vault, "sweepPlatform", []);
        sweptPlatform += platformOwed;
      }
      if (creatorOwed > 0n) {
        await send("vault.sweepCreator", vault, "sweepCreator", []);
        sweptCreator += creatorOwed;
      }

      console.log(
        `  ${token}  platform=${ethers.formatEther(platformOwed)}  creator=${ethers.formatEther(creatorOwed)}`
      );
    } catch (e: any) {
      failed++;
      console.error(`  FAILED ${token}: ${e.message}`);
    }
  }

  console.log(`\n  platform swept : ${ethers.formatEther(sweptPlatform)} ETH`);
  console.log(`  creator swept  : ${ethers.formatEther(sweptCreator)} ETH`);
  console.log(`  nothing owed   : ${skipped}`);
  console.log(`  failed         : ${failed}`);
  console.log(`  graduations healed : ${healed}`);
  console.log(`  heals failed       : ${healFailed}\n`);

  /**
   * ONE MACHINE-READABLE LINE, for the bot runner and the Phase 7 smoke check.
   *
   * `ops/sweep-bot.sh` records the last pass in a state file and
   * `ops/cutover-mainnet.sh` asserts the bot "reports idle" (CO8 §7.4). Both
   * need a verdict, and parsing the prose above for it would couple two shell
   * scripts to the exact wording of a log line. This is the contract instead.
   *
   * IDLE MEANS "NOTHING TO DO AND NOTHING WRONG" — not merely "no failures".
   * A pass that swept fees or healed a deferral did work, and a cutover smoke
   * check that accepted that as idle would be reporting a quiet system while
   * the bot was busy.
   */
  const idle = failed === 0 && healFailed === 0 && healed === 0
    && sweptPlatform === 0n && sweptCreator === 0n;
  console.log(`SWEEP_RESULT ${JSON.stringify({
    env, chainId, idle, tokens: count,
    platformSweptWei: sweptPlatform.toString(),
    creatorSweptWei: sweptCreator.toString(),
    nothingOwed: skipped, failed, healed, healFailed,
    at: new Date().toISOString(),
  })}`);

  // Brief §5.5 requires a non-zero exit on RPC failure so container restarts
  // are visible in the logs rather than silently looping.
  // A failed heal is worth a non-zero exit too — it is the only signal that a
  // token is sitting without liquidity for a reason the bot could not fix.
  if (failed > 0 || healFailed > 0) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
