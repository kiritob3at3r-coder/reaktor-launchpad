import { HardhatUserConfig, task } from "hardhat/config";
import "@nomicfoundation/hardhat-ethers";
import "@nomicfoundation/hardhat-chai-matchers";
import "@nomicfoundation/hardhat-network-helpers";
import "@openzeppelin/hardhat-upgrades";
import "hardhat-gas-reporter";
import "solidity-coverage";
import * as dotenv from "dotenv";

dotenv.config();

const RPC_URL = process.env.RPC_URL ?? "";
const CHAIN_ID = Number(process.env.CHAIN_ID ?? 4663);
const DEPLOYER_PRIVATE_KEY = process.env.DEPLOYER_PRIVATE_KEY ?? "";

/**
 * Robinhood Chain is an Arbitrum Orbit L2 running nitro v3.11.x.
 *
 * evmVersion is pinned to "cancun" deliberately.  Uniswap v4's PoolManager is
 * deployed and active on this chain and depends on transient storage
 * (TSTORE/TLOAD), so the chain demonstrably supports Cancun opcodes.  Our hook
 * must be able to interoperate with it.
 *
 * Compiler profiles — and why there are two of them — are documented on the
 * `solidity` block below.
 */
/**
 * THE `verify` TASK IS KILLED HERE, UNCONDITIONALLY.
 *
 * Removing the plugin import from this file is NOT enough on its own, and the
 * reason is worth writing down. `@openzeppelin/hardhat-upgrades` ends its
 * entrypoint with a guarded `tryRequire` of the verification plugin and wires
 * its proxy-aware subtask overrides if that require succeeds. That plugin is
 * an OPTIONAL PEER dependency of hardhat-upgrades, and npm installs optional
 * peers by default — so it stays in `node_modules` and keeps registering its
 * tasks even after `npm uninstall`, purely because upgrades asks for it.
 *
 * Worse, its own config extender defaults the explorer-API verifier to
 * `enabled: true`. Deleting our config block does not disable that path; it
 * only empties the per-chain table it reads. Chain 4663 is not one of the 36
 * chains the plugin knows, so the lookup would throw before any HTTP client
 * was built — but "it throws a bit later for an unrelated reason" is not a
 * guarantee, it is a coincidence we would be relying on.
 *
 * So: override the task and throw. `verify` is the only entry point the CLI
 * exposes — Hardhat will not run a `subtask` from the command line — and this
 * action runs before the task reads the network, resolves a chain or builds a
 * request. The throw happens on the local machine, with no socket opened.
 */
task("verify", "DISABLED — Reaktor v1.1.0 ships unverified by decision")
  .setAction(async () => {
    throw new Error(
      "The verify task is disabled in this repo. Reaktor v1.1.0 ships with its " +
      "source unpublished, deliberately. Do not re-enable it, and do not submit " +
      "sources, metadata, build-info or standard-json anywhere by hand either. " +
      "See the note above this task in hardhat.config.ts, and " +
      "`npx ts-node tools/no-verify-check.ts`, which fails the build if the " +
      "configuration comes back."
    );
  });

const config: HardhatUserConfig = {
  solidity: {
    /**
     * TWO COMPILATION PROFILES, ON PURPOSE. (REDEPLOY steps 2 and 2b)
     *
     * Everything except the token template is built with the settings below.
     * `contracts/ReaktorToken.sol` is overridden to a separate profile and is
     * therefore compiled as its OWN solc job, with its own standard-json input
     * and its own build-info.
     *
     * WHY THE SPLIT. v1.0.0's sources are published. v1.1.0's are not, and
     * will not be — except the token template, which is to be published later
     * under its own rule. A single shared profile would make that publication
     * leak: a standard-json input names the exact compiler settings it was
     * built with, so publishing the token would hand over the settings used
     * for the factory, curve, vault, hook, migrator and locker as well, and
     * those contracts' sources are ALREADY PUBLIC from v1.0.0. Anyone could
     * then recompile the old sources with the disclosed settings and
     * reproduce the new bytecode.
     *
     * Splitting the profiles breaks that chain. The token's settings are
     * deliberately ORDINARY — the values a default project would use — and
     * share no optimizer run count and no codegen pipeline with the profile
     * the rest of the tree uses, so they confirm nothing about it.
     *
     * The run count below is intentionally not a round or conventional number
     * and is not recorded anywhere outside this file. Do not copy it into a
     * doc, a report, a commit message or a handover.
     */
    compilers: [
      {
        version: "0.8.26",
        settings: {
          optimizer: { enabled: true, runs: 367 },
          /**
           * viaIR is enabled because the vault's fixed-point math is
           * stack-heavy and trips "stack too deep" under the legacy pipeline.
           */
          viaIR: true,
          evmVersion: "cancun",
          metadata: { bytecodeHash: "none" },
        },
      },
    ],

    overrides: {
      /**
       * THE TOKEN TEMPLATE — standard settings, nothing shared.
       *
       * Every value here is a stock default rather than a tuned one, and each
       * differs from the profile above on an axis that matters for
       * reproducing bytecode:
       *
       *   optimizer runs  200   — the solc/Hardhat default. Not the value above.
       *   viaIR           false — the default legacy pipeline, not the IR one.
       *                           Different codegen entirely, so even an
       *                           identical run count would not transfer.
       *   bytecodeHash    ipfs  — the default. The profile above sets "none",
       *                           so the two builds are distinguishable at a
       *                           glance and the token can reach a full match
       *                           when it is published.
       *
       * evmVersion stays cancun. It is 0.8.26's own default, it is forced by
       * the chain's transient-storage dependency, and it is already evident
       * from any deployed bytecode — it is not a secret and sharing it
       * discloses nothing. Reproducing bytecode needs the run count and the
       * pipeline, and the token discloses neither.
       *
       * NOT VERIFIED BY THIS CHANGE. The override prepares the token to be
       * publishable on its own later. Nothing here submits anything.
       */
      "contracts/ReaktorToken.sol": {
        version: "0.8.26",
        settings: {
          optimizer: { enabled: true, runs: 200 },
          viaIR: false,
          evmVersion: "cancun",
        },
      },
    },
  },

  networks: {
    // Local in-process chain. Used for fast unit tests of the math core.
    hardhat: {
      allowUnlimitedContractSize: false,
      // Fork config is applied at runtime by the fork test helper when
      // RPC_URL is set, so `npm test` still works with no network access.
      // True fork of chain 4663. FORK_BLOCK pins the block, which is what
      // enables Hardhat's on-disk fork cache — without a pin every run
      // re-fetches every slot, and against a rate-limited RPC that is the
      // difference between a 2-minute run and a 20-minute one.
      ...(process.env.FORK === "true" && RPC_URL
        ? {
            forking: {
              url: RPC_URL,
              ...(process.env.FORK_BLOCK
                ? { blockNumber: Number(process.env.FORK_BLOCK) }
                : {}),
            },
            chainId: CHAIN_ID,
            /**
             * Hardhat ships hardfork activation histories for the chains it
             * knows. 4663 is not one of them, so any call executed at a
             * HISTORICAL block (including the fork block itself) fails with
             * "No known hardfork for execution on historical block".
             *
             * Chain 4663 runs Arbitrum Nitro with Cancun opcodes active from
             * genesis — the deployed Uniswap v4 PoolManager depends on
             * transient storage, which is proof enough. Declaring that here is
             * a statement of fact about the chain, not a workaround.
             */
            chains: {
              [CHAIN_ID]: { hardforkHistory: { cancun: 0 } },
            },
          }
        : {}),
    },

    /**
     * Robinhood Chain mainnet — the ONLY real network after CO8.
     *
     * Both stages use it. `DEPLOY_ENV` selects which deployer key is loaded:
     * dryrun signs with a throwaway, mainnet with the production key. Listing
     * both and letting the stage choose keeps a single network entry, so there
     * is no second `--network` anyone could point at the wrong chain.
     */
    robinhood: {
      url: RPC_URL,
      chainId: CHAIN_ID,
      accounts: (() => {
        const stage = (process.env.DEPLOY_ENV ?? "").trim().toLowerCase();
        const key =
          stage === "dryrun" ? process.env.DRYRUN_DEPLOYER_KEY
          : stage === "mainnet" ? process.env.MAINNET_DEPLOYER_KEY
          : DEPLOYER_PRIVATE_KEY;
        return key ? [key] : [];
      })(),
      timeout: 600000,
    },
  },

  /**
   * THERE IS NO SOURCE-VERIFICATION CONFIG HERE, AND THAT IS THE POINT.
   *
   * v1.1.0 ships UNVERIFIED by decision. The verification plugin import, the
   * explorer-API block with its per-chain API key and `customChains` entry,
   * and the verifier block that made publishing the default are all gone —
   * not disabled, REMOVED. A disabled flag is one edit away from being turned
   * back on by someone who does not know why it was set; an absent plugin
   * cannot be re-enabled by a flag at all, because the config keys it would
   * read no longer typecheck and the `verify` task no longer exists.
   *
   * `tools/no-verify-check.ts` fails if any verifier name, plugin name or
   * submission path comes back into this file, `scripts/`, `lib/` or `ops/`.
   * Run it with `make no-verify-check`; `make preflight` runs it first.
   *
   * The explorer base URL still exists, but only as a LINK target and only in
   * `scripts/lib/explorer.ts`, read from `EXPLORER_BASE_URL` in the
   * environment. No verifier host and no submission path is written down
   * anywhere in this repo.
   */

  gasReporter: {
    enabled: process.env.REPORT_GAS === "true",
    currency: "USD",
    excludeContracts: ["mocks/"],
  },

  mocha: { timeout: 200000 },
};

export default config;
