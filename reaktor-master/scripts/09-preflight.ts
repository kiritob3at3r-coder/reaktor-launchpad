import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";
import {
  anvilAddressesIn, deployEnv, deploymentPath, RPC_HOSTS, hostOf,
} from "./lib/deployments";
import { V4_ADDRESSES, v4Record } from "./lib/v4";
import { gasLimitFor } from "./lib/tx";
import { runNoVerifyCheck } from "../tools/no-verify-check";

/**
 * DEPLOY-READINESS CHECK for chain 4663.
 *
 * Reports exactly what is present and what is missing, so that the moment the
 * deployer key lands in `.env` the next command really is `make deploy` with
 * no surprises.
 *
 * READ-ONLY. It never sends a transaction, and it never submits anything
 * anywhere — including source. One of the things it now checks is that
 * nothing in this repo CAN submit source; see `tools/no-verify-check.ts`.
 */


/**
 * ---------------------------------------------------------------------------
 * CO5 L7 — the well-known test accounts.
 * ---------------------------------------------------------------------------
 * Every address derivable from the standard Anvil/Hardhat mnemonic
 * "test test test test test test test test test test test junk". Their private
 * keys ship inside every Foundry and Hardhat install on earth, and bots watch
 * them on every public network — funds sent to one are gone in seconds.
 *
 * CO7 REMOVED THE EXEMPTION, because it removed the thing it existed for.
 * This check used to pass on chain 46631 — the anvil devnet legitimately used
 * these accounts and its ETH was worthless. There is no devnet any more: both
 * remaining worlds are MirrorChain and production, and neither has any reason
 * to hold a key whose secret is printed in every Foundry install.
 *
 * Some of these addresses also carry inherited EIP-7702 delegations on
 * mainnet, so a plain ETH transfer to one executes a delegate contract and can
 * revert. That failure surfaces as a chain error, which reads like an outage
 * rather than a key mistake — so this check earns its place by naming the cause
 * before the chain gets a chance to mislabel it.
 *
 * Compared by ADDRESS, not by key, so it catches an owner or platform wallet
 * that was pasted from a devnet log without its key ever being present.
 */
const WELL_KNOWN = new Set([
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


const OK = "  OK   ";
const NO = "  MISS ";
const WARN = "  WARN ";
const INFO = "       ";

async function main() {
  let blocking = 0;
  const line = (mark: string, msg: string) => console.log(`${mark} ${msg}`);
  // Resolved once, up front: everything below picks its variables by stage.
  const env = deployEnv();

  console.log("\n  Reaktor deploy-readiness preflight — chain 4663\n");

  // --- rpc ----------------------------------------------------------------
  const rpc = process.env.RPC_URL;
  if (!rpc) { line(NO, "RPC_URL unset"); blocking++; }
  else {
    try {
      const p = new ethers.JsonRpcProvider(rpc, undefined, { staticNetwork: true });
      const net = await p.getNetwork();
      const head = await p.getBlockNumber();
      if (Number(net.chainId) !== 4663) {
        line(NO, `RPC is chain ${net.chainId}, expected 4663`); blocking++;
      } else {
        line(OK, `RPC reachable — chain 4663, head ${head}`);
      }

      // State depth matters for fork testing, not deployment; report it.
      try {
        await p.getBalance("0x8366a39cc670b4001a1121b8f6a443a643e40951", head - 200_000);
        line(OK, "state history ≥200k blocks (fork testing available)");
      } catch {
        line(WARN, "state history <200k blocks — fork tests may not be runnable");
      }
    } catch (e: any) {
      line(NO, `RPC unreachable: ${e.message}`); blocking++;
    }
  }

  // --- deployer -----------------------------------------------------------
  /**
   * THE KEY IS RESOLVED EXACTLY AS `hardhat.config.ts` RESOLVES IT.
   *
   * This used to read `DEPLOYER_PRIVATE_KEY` unconditionally, while the
   * network config picks the variable from `DEPLOY_ENV`:
   * `mainnet` -> MAINNET_DEPLOYER_KEY, `dryrun` -> DRYRUN_DEPLOYER_KEY,
   * otherwise DEPLOYER_PRIVATE_KEY. A preflight that checks a different key
   * from the one the deploy will sign with is worse than no check — it
   * reports a funded deployer that the deploy then cannot use, or demands a
   * variable the deploy does not read. Named, so the output says which.
   */
  const stage = (process.env.DEPLOY_ENV ?? "").trim().toLowerCase();
  const keyVar =
    stage === "mainnet" ? "MAINNET_DEPLOYER_KEY"
    : stage === "dryrun" ? "DRYRUN_DEPLOYER_KEY"
    : "DEPLOYER_PRIVATE_KEY";
  line(OK, `DEPLOY_ENV=${stage || "(unset)"} — signing key comes from ${keyVar}`);

  // Hoisted so the CO5 L7 well-known-account check below can see it.
  let deployerAddress: string | undefined;
  const key = process.env[keyVar];
  if (!key) {
    line(NO, `${keyVar} unset  <-- the one thing still awaited`);
    blocking++;
  } else {
    try {
      const p = new ethers.JsonRpcProvider(rpc);
      const w = new ethers.Wallet(key, p);
      const bal = await p.getBalance(w.address);
      deployerAddress = w.address;
      line(OK, `deployer ${w.address}`);

      /**
       * THE FLOOR IS DERIVED FROM LIVE GAS, NOT HARDCODED.
       *
       * This used to read `if (eth < 0.05)` with the message "a full core
       * deploy needs roughly 0.05+ ETH". That number was never measured and is
       * not true on this chain: the deploy is 14,000,000 gas (21,000,000 with
       * the headroom rule) and chain 4663 prices gas in hundredths of a gwei,
       * so the real cost is under a thousandth of an ETH. The repo's own
       * record funded the v1.0.0 deployer with 0.00129 ETH and it completed.
       *
       * The old constant never fired, which is why it survived: the check read
       * `DEPLOYER_PRIVATE_KEY`, which no stage sets, so this branch reported
       * "unset" and never reached the comparison. Fixing the variable name
       * exposed the constant, and a gate that demands ~38x what the deploy
       * costs is not caution — it is a number nobody can justify, which is
       * exactly the kind that gets worked around rather than met.
       *
       * So it is computed the same way `deploy-mainnet.ts` computes its own
       * gate, and to the same rule: measured gas, the shared headroom formula,
       * the live price, x1.5. That is the rule v1.0.0 deployed under, and the
       * two gates now agree instead of one demanding 38x the other.
       *
       * NO GAS-SPIKE MULTIPLIER. An earlier version of this multiplied the
       * requirement by a further 10 to cover the price moving between the
       * check and the deploy. Removed by operator decision: x1.5 is the rule
       * the deploy itself enforces, and a preflight that refuses balances the
       * deploy would accept is the same defect as the 0.05 constant it
       * replaced, just in the other direction.
       *
       * The exposure that leaves is real but small and recoverable: if gas
       * rises more than ~1.5x mid-deploy the run aborts partway, and the
       * journal makes it resumable — top the deployer up and re-run. The
       * failure is a pause, not a loss.
       */
      const MEASURED_TOTAL_GAS = 14_000_000n;   // same figure deploy-mainnet.ts uses
      const fee = await p.getFeeData();
      const price = fee.maxFeePerGas ?? fee.gasPrice ?? ethers.parseUnits("1", "gwei");
      const point = gasLimitFor(MEASURED_TOTAL_GAS) * price;
      const need = (point * 15n) / 10n;

      line(INFO, `gas ${ethers.formatUnits(price, "gwei")} gwei -> deploy costs ~${ethers.formatEther(point)} ETH`);
      if (bal < need) {
        line(NO, `balance ${ethers.formatEther(bal)} ETH — need ${ethers.formatEther(need)} ETH (cost x1.5)`);
        blocking++;
      } else {
        line(OK, `balance ${ethers.formatEther(bal)} ETH  (>= ${ethers.formatEther(need)} ETH required, cost x1.5)`);
      }
    } catch (e: any) {
      line(NO, `${keyVar} invalid: ${e.message}`); blocking++;
    }
  }

  // --- fee wallet / owner Safe -------------------------------------------
  /**
   * THE SAME VARIABLES THE DEPLOY READS, resolved by stage.
   *
   * This used to report `PLATFORM_WALLET_ADDRESS` and `PLATFORM_OWNER_ADDRESS`.
   * Neither has any role in a CO8 deploy: `deploy-mainnet.ts` reads
   * `OWNER_SAFE_ADDRESS` and `MAINNET_PLATFORM_WALLET` (or the `DRYRUN_*`
   * pair). So the preflight was printing two addresses with green OKs next to
   * them that the deploy would never use — in this repo they still hold a
   * single legacy EOA, so it reported an EOA as the owner while the deploy was
   * going to hand ownership to a 2-of-3 Safe.
   *
   * A check that reads different configuration from the thing it is checking
   * does not just fail to catch mistakes, it manufactures confidence. Same
   * defect as the deployer-key variable above, same fix.
   */
  const feeWalletVar = env === "dryrun" ? "DRYRUN_PLATFORM_WALLET" : "MAINNET_PLATFORM_WALLET";
  const safeVar = env === "dryrun" ? "DRYRUN_OWNER_SAFE" : "OWNER_SAFE_ADDRESS";
  const feeWallet = process.env[feeWalletVar];
  const safeAddr = process.env[safeVar];

  if (!feeWallet) {
    line(NO, `${feeWalletVar} unset — the deploy reads this one`); blocking++;
  } else {
    line(OK, `fee wallet ${feeWallet}`);
    if (rpc) {
      const p = new ethers.JsonRpcProvider(rpc);
      if ((await p.getCode(feeWallet)) !== "0x") {
        line(NO, `the fee wallet has CODE — a contract can reject a fee transfer`); blocking++;
      }
    }
  }

  if (!safeAddr) {
    line(NO, `${safeVar} unset — ownership has nowhere to go`); blocking++;
  } else if (rpc) {
    const p = new ethers.JsonRpcProvider(rpc);
    if ((await p.getCode(safeAddr)) === "0x") {
      line(NO, `owner Safe ${safeAddr} has NO CODE — not a Safe`); blocking++;
    } else {
      try {
        const safe = new ethers.Contract(safeAddr,
          ["function getOwners() view returns (address[])",
           "function getThreshold() view returns (uint256)"], p);
        const owners: string[] = await safe.getOwners();
        const threshold: bigint = await safe.getThreshold();
        line(OK, `owner Safe ${safeAddr}`);
        line(INFO, `threshold ${threshold} of ${owners.length} — read on chain, not from .env`);
        if (threshold < 2n) {
          line(NO, `threshold ${threshold} — a 1-of-n Safe is a single key with extra steps`);
          blocking++;
        }
        if (feeWallet && owners.some((o) => o.toLowerCase() === feeWallet.toLowerCase())) {
          line(WARN, `the fee wallet is also a Safe owner — one key, two roles (not blocking: threshold is ${threshold})`);
        }
        if (deployerAddress && owners.some((o) => o.toLowerCase() === deployerAddress!.toLowerCase())) {
          line(NO, `the DEPLOYER is a Safe owner — it must be a throwaway`); blocking++;
        }
      } catch (e: any) {
        line(NO, `could not read the Safe's owners/threshold: ${e.message}`); blocking++;
      }
    }
  }

  if (deployerAddress) {
    if (feeWallet && deployerAddress.toLowerCase() === feeWallet.toLowerCase()) {
      line(NO, "the deployer IS the fee wallet — it must be separate so it can be swept and discarded");
      blocking++;
    }
    if (safeAddr && deployerAddress.toLowerCase() === safeAddr.toLowerCase()) {
      line(NO, "the deployer IS the owner Safe"); blocking++;
    }
  }

  // --- no verification ----------------------------------------------------
  /**
   * v1.1.0 SHIPS UNVERIFIED. This used to check that a verifier's API was
   * reachable, and it BLOCKED the deploy when it was not — a preflight whose
   * job was to confirm we could publish source. The decision is now the
   * opposite, so the check is too: it confirms no verification path exists.
   *
   * Embedded rather than shelled out. The preflight is the report a human
   * reads immediately before deploying, so this result has to be in it.
   */
  const verifyFindings = runNoVerifyCheck("  ");
  if (verifyFindings > 0) {
    blocking += verifyFindings;
    line(NO, `${verifyFindings} verification finding(s) above — see tools/no-verify-check.ts`);
  } else {
    line(OK, "no source-verification path in the repo (tools/no-verify-check.ts)");
  }

  // --- v4 dependencies ----------------------------------------------------
  /**
   * CO6 O-1 — resolved by chain id, and the mainnet slot is allowed to be
   * empty. This used to read `deployments/4663.json` unconditionally, which was
   * the devnet's record living under mainnet's name.
   */
  const targetChain = Number((await ethers.provider.getNetwork()).chainId);
  const depFile = deploymentPath(env);
  const d: any = fs.existsSync(depFile)
    ? JSON.parse(fs.readFileSync(depFile, "utf8"))
    : { uniswapV4: v4Record(), reaktor: undefined };

  if (!fs.existsSync(depFile)) {
    line(OK, `deployments/${path.basename(depFile)} absent — nothing deployed to this chain yet`);
  }

  /**
   * CO6 O-1 — the L7 key check, extended from env-configured roles to the
   * DEPLOYMENT ARTIFACT itself.
   *
   * The env check below catches a test account passed in as owner or platform
   * wallet. It cannot catch one that is merely RECORDED in the file the
   * deploy and sweep scripts then read, which is exactly what happened:
   * `4663.json` carried anvil #1 as platformWallet and anvil #2 as owner.
   * Blocking on mainnet, informational elsewhere.
   */
  if (fs.existsSync(depFile)) {
    const hits = anvilAddressesIn(d);
    if (hits.length === 0) {
      line(OK, `deployments/${path.basename(depFile)} has no well-known test addresses`);
    } else if (env === "mainnet") {
      blocking += hits.length;
      for (const [p, a] of hits) {
        line(NO, `deployments/${path.basename(depFile)} ${p} = ${a} is a WELL-KNOWN TEST ACCOUNT. REFUSING.`);
      }
    } else {
      blocking += hits.length;
      for (const [pth, a] of hits) {
        line(NO, `deployments/${path.basename(depFile)} ${pth} = ${a} is a WELL-KNOWN TEST ACCOUNT. REFUSING.`);
      }
    }
  }
  if (rpc) {
    const p = new ethers.JsonRpcProvider(rpc);
    let allCode = true;
    for (const [name, e] of Object.entries<any>(d.uniswapV4)) {
      const code = await p.getCode(e.address);
      if (code === "0x") { line(NO, `${name} has no code at ${e.address}`); allCode = false; blocking++; }
    }
    if (allCode) line(OK, `all six Uniswap v4 contracts present on ${targetChain}`);
  }

  // --- artifacts ----------------------------------------------------------
  const art = path.join(__dirname, "..", "artifacts", "contracts", "ReaktorFactory.sol");
  if (!fs.existsSync(art)) { line(NO, "contracts not compiled — run `make build`"); blocking++; }
  else line(OK, "contracts compiled");

  if (d.reaktor?.factoryProxy) {
    line(WARN, `deployments/${path.basename(depFile)} ALREADY has a factory (${d.reaktor.factoryProxy}) — deploying again overwrites it`);
  } else {
    line(OK, `deployments/${path.basename(depFile)} is empty — ready for a first deploy`);
  }

  /**
   * CO5 L7 — refuse to deploy with a publicly-known account. On ANY chain now
   * (CO7 §1 removed the devnet that was the sole exemption). Blocking, not a
   * warning: there is no legitimate reason to hold one of these anywhere the
   * stack still runs, and the cost of being wrong is the whole deployment.
   */
  const chainId = Number((await ethers.provider.getNetwork()).chainId);
  {
    const roles: Array<[string, string | undefined]> = [
      ["deployer", deployerAddress],
      ["platform wallet", process.env.PLATFORM_WALLET_ADDRESS],
      ["owner", process.env.PLATFORM_OWNER_ADDRESS],
    ];
    let anyKnown = false;
    for (const [role, addr] of roles) {
      if (addr && WELL_KNOWN.has(addr.toLowerCase())) {
        anyKnown = true;
        blocking++;
        line(NO, `${role} ${addr} is a WELL-KNOWN TEST ACCOUNT — its private key is public. REFUSING.`);
      }
    }
    if (!anyKnown) line(OK, `no well-known test accounts configured (chain ${chainId})`);
  }

  /**
   * CO5 C1 — the hook the factory authorises must be the hook the migrator
   * encodes into every PoolKey. If they ever disagree, every swap on every
   * graduated token reverts. Checked here so it is caught before a deploy
   * rather than by traders.
   */
  if (d.reaktor?.factoryProxy) {
    try {
      const f = await ethers.getContractAt("ReaktorFactory", d.reaktor.factoryProxy);
      if (await f.peripheryConsistent()) {
        line(OK, "periphery consistent — hook matches migrator, migrator matches locker");
      } else {
        blocking++;
        line(NO, "PERIPHERY INCONSISTENT — hook/migrator/locker disagree. Trading would break.");
      }
    } catch {
      line(WARN, "could not read peripheryConsistent() — factory may predate CO5");
    }
  }

  /**
   * CO5 dry-run addendum — MIGRATION_GAS_REQUIRED was MEASURED ON ANVIL.
   * Chain 4663 is Arbitrum Nitro; ArbOS folds L1 data cost into gas, so the
   * number will not be the same. This cannot be checked automatically before a
   * deploy exists, so it is surfaced as an unmissable step instead.
   */
  /**
   * RE-MEASURED FOR v1.1.0, so this is no longer an open action.
   *
   * It used to read "the current 900,000 was measured on anvil" — stale twice
   * over: the constant is 1,200,000, and v1.1.0 re-measured the whole
   * relationship on a true fork of 4663 after the optimizer change moved both
   * sides of it (`test/redeploy-graduation-gas.test.ts`).
   *
   * Still a WARN rather than silence, because the measurement is EVM gas and
   * chain 4663 is Arbitrum Nitro — ArbOS folds L1 data cost into the gas
   * number, so the fork figure is a lower bound on what the chain charges.
   * That is what the headroom is for, and it is worth restating before a
   * deploy rather than assumed.
   */
  line(WARN, "MIGRATION_GAS_REQUIRED is 1,200,000. Re-measured on a true fork of 4663:");
  line(WARN, "  301,409 gas is spent before the check; a 3,000,000 limit leaves 2,670,466");
  line(WARN, "  at it (223% of the floor) and migrates atomically using 927,967.");
  line(WARN, "  Those are EVM numbers — ArbOS charges more, which the headroom covers.");

  console.log("");
  if (blocking === 0) {
    console.log("  READY — run:  make deploy\n");
  } else {
    console.log(`  NOT READY — ${blocking} blocking item(s) above.\n`);
    process.exit(1);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
