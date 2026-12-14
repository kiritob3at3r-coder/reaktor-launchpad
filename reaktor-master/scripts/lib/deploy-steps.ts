import { ethers, upgrades } from "hardhat";
import { send } from "./tx";
import { mineHookSalt, assertHookFlags } from "./hook";
import { gasLimitFor } from "./tx";

/**
 * The deploy steps. THE ONLY implementation of them.
 * (CO8 §4: "Do not fork that logic; refactor shared steps into lib/.")
 *
 * WHY EXTRACTION AND NOT A SECOND SCRIPT
 * --------------------------------------
 * `01-deploy-core.ts` was the only code that had ever produced a correct
 * Reaktor deployment, and it carried three fixes that each took a failed
 * mainnet-path run to find (CO7 B-2, B-3, B-4: the factory must be initialised
 * owned by the deployer; the timelock's bootstrap admin must be the deployer so
 * it can renounce itself; every send needs gas headroom). A forked orchestrator
 * would have started by silently losing those.
 *
 * So the steps live here and `deploy-mainnet.ts` is their one caller.
 * `01-deploy-core.ts` is archived under `graveyard/superseded/`: leaving it in
 * `scripts/` left a SECOND deploy path to chain 4663 that ran no preflight, did
 * not check the Safe, did not check the parameter bounds, did not require a
 * `v1.*` tag, kept no resume journal, and handed the timelock to
 * `PLATFORM_OWNER_ADDRESS` — an EOA — rather than to the Safe (CO8 ground rule
 * 6). See the Phase 5 report.
 *
 * The ONLY difference between the two CO8 stages is the config passed in —
 * which is what §4 requires.
 */


/**
 * Deploy a contract WITH GAS HEADROOM.
 *
 * `ContractFactory.deploy()` uses the provider's estimate directly, and on
 * Arbitrum Nitro that estimate carries no headroom — the same property that made
 * `timelock.renounceRole` revert having consumed exactly its estimate (CO7 B-4).
 * A contract creation is a transaction like any other, so ground rule 4's
 * formula applies to it too: `max(est x 1.5, est + 100_000)`.
 *
 * This was missed in the first draft of this file and caught by
 * `scripts/lint-tx-paths.ts`, which flagged the bare `.wait()` below. Twelve
 * singletons deployed with zero headroom on a chain that gives none is the kind
 * of thing that fails on the eleventh.
 */
async function deployWithHeadroom(signer: any, name: string, args: any[] = []): Promise<any> {
  const f = await ethers.getContractFactory(name, signer);
  const tx = await f.getDeployTransaction(...args);
  let limit: bigint;
  try {
    limit = gasLimitFor(await ethers.provider.estimateGas({ ...tx, from: await signer.getAddress() }));
  } catch {
    // A creation whose estimate reverts cannot be rescued by more gas, but
    // letting deploy() surface the real reason beats masking it here.
    limit = 0n;
  }
  const c = limit > 0n ? await f.deploy(...args, { gasLimit: limit }) : await f.deploy(...args);
  await c.waitForDeployment();
  const rc = await c.deploymentTransaction()?.wait();
  if (rc && rc.status !== 1) {
    const oog = rc.gasUsed === limit;
    throw new Error(
      `deploy ${name} REVERTED (tx ${rc.hash}) limit ${limit} used ${rc.gasUsed}` +
      (oog ? " — OUT OF GAS, raise the formula" : " — genuine revert")
    );
  }
  return c;
}

export interface DeployConfig {
  /**
   * WHO ACTUALLY SIGNS. Not the network's default account.
   *
   * This used to be implicit: every deployment went through
   * `ethers.getContractFactory(name)`, which binds `(await
   * ethers.getSigners())[0]` — and the only reason that worked is that the
   * `robinhood` network's `accounts` list resolves to the same stage key the
   * orchestrator loads. Two independent places had to agree, and nothing
   * checked that they did.
   *
   * They stopped agreeing the first time the deploy ran on a fork through
   * `--network localhost`, where account 0 is one of the node's prefunded dev
   * keys. The contracts were created by that account while `initialize()` was
   * handed `cfg.deployer` as the owner — so the factory ended up owned by an
   * address this process could not sign for, and the migrator's
   * nonce-prediction failed because the nonce belonged to someone else. That
   * is the CO7 B-2 failure mode, reached by a different road.
   *
   * So the signer is passed in, every creation and every call uses it, and the
   * network's account list is irrelevant to correctness.
   */
  signer: any;
  /** The signer's address. Owns nothing by the end. */
  deployer: string;
  /** Safe that becomes the timelock's proposer + bootstrap-admin successor. */
  ownerSafe: string;
  /** Fee recipient, set directly at `initialize()` — see Phase 0.3. */
  platformWallet: string;
  creationFeeWei: bigint;
  virtualEth: bigint;
  virtualTokens: bigint;
  graduationMcapEth: bigint;
  /** Canonical v4 addresses for this chain. */
  v4: { poolManager: string; positionManager: string; permit2: string };
}

export interface Singletons {
  tokenImplementation: string;
  positionNFTImplementation: string;
  curveImplementation: string;
  vaultImplementation: string;
  timelock: string;
  curveBeacon: string;
  vaultBeacon: string;
  factoryProxy: string;
  factoryImplementation: string;
  create2Deployer: string;
  hook: string;
  locker: string;
  migrator: string;
}

export type StepLog = (step: string, detail: string) => void;

/**
 * Step 1 — every singleton plus the mined hook.
 *
 * Order matters and is not cosmetic:
 *   - the hook's initcode embeds the FACTORY address, so the factory must exist
 *     before the hook can be mined;
 *   - the mined address depends on the CREATE2 DEPLOYER, so that must exist
 *     before the search;
 *   - the locker hardcodes the migrator as `immutable` and the migrator needs
 *     the locker, so the migrator's address is PREDICTED from the deployer's
 *     nonce and then asserted after deployment.
 */
export async function deploySingletons(
  cfg: DeployConfig,
  log: StepLog,
  onDeployed?: (key: keyof Singletons, address: string, txHash?: string, block?: number) => Promise<void>
): Promise<Singletons> {
  /**
   * Hand each address to the caller THE MOMENT its receipt lands, with the tx
   * hash and the block — §4.3(1). The receipt is already cached by
   * `deployWithHeadroom`'s own `wait()`, so this costs nothing and the journal
   * gets a real block number instead of `undefined`.
   */
  const record = async (k: keyof Singletons, c: any) => {
    const addr = await c.getAddress();
    const t = c.deploymentTransaction();
    const rc = t ? await t.wait() : null;
    await onDeployed?.(k, addr, t?.hash, rc?.blockNumber);
    return addr;
  };

  const tokenImplementation = await deployWithHeadroom(cfg.signer, "ReaktorToken");
  const positionNFTImplementation = await deployWithHeadroom(cfg.signer, "ReaktorPositionNFT");
  const curveImplementation = await deployWithHeadroom(cfg.signer, "ReaktorCurve");
  const vaultImplementation = await deployWithHeadroom(cfg.signer, "ReaktorVault");
  const s: Partial<Singletons> = {};
  s.tokenImplementation = await record("tokenImplementation", tokenImplementation);
  s.positionNFTImplementation = await record("positionNFTImplementation", positionNFTImplementation);
  s.curveImplementation = await record("curveImplementation", curveImplementation);
  s.vaultImplementation = await record("vaultImplementation", vaultImplementation);
  log("implementations", `${s.tokenImplementation} ${s.positionNFTImplementation} ${s.curveImplementation} ${s.vaultImplementation}`);

  /**
   * The timelock's bootstrap admin is the DEPLOYER, not the Safe (CO7 B-3).
   * OZ's `renounceRole(role, account)` requires `account == _msgSender()`, so an
   * admin role granted to the Safe could only ever be renounced by the Safe —
   * and this process cannot sign for it. The deployer holds it between here and
   * step 5 and holds no proposer or executor role at any point.
   */
  const timelock = await deployWithHeadroom(cfg.signer, "ReaktorTimelock", [48 * 60 * 60, [cfg.ownerSafe], [cfg.ownerSafe], cfg.deployer]);
  s.timelock = await record("timelock", timelock);
  log("timelock", `${s.timelock} (48h, proposer+executor ${cfg.ownerSafe}, bootstrap admin ${cfg.deployer})`);

  const curveBeacon = await deployWithHeadroom(cfg.signer, "ReaktorBeacon", [s.curveImplementation, s.timelock, "curve"]);
  s.curveBeacon = await record("curveBeacon", curveBeacon);
  const vaultBeacon = await deployWithHeadroom(cfg.signer, "ReaktorBeacon", [s.vaultImplementation, s.timelock, "vault"]);
  s.vaultBeacon = await record("vaultBeacon", vaultBeacon);
  log("beacons", `curve ${s.curveBeacon} vault ${s.vaultBeacon} (both owned by the timelock)`);

  /**
   * The factory is initialised owned by the DEPLOYER (CO7 B-2). `setPeriphery`
   * is `onlyOwner` and the deploy holds one key; initialising it as the Safe
   * hands it to an address this process cannot sign for, and the wiring call
   * in step 2 reverts with OwnableUnauthorizedAccount leaving a half-built
   * system. Step 4 transfers ownership to the timelock.
   */
  const factory = await upgrades.deployProxy(
    await ethers.getContractFactory("ReaktorFactory", cfg.signer),
    [
      cfg.deployer, cfg.platformWallet, cfg.creationFeeWei,
      s.tokenImplementation, s.positionNFTImplementation, s.curveBeacon, s.vaultBeacon,
      cfg.virtualEth, cfg.virtualTokens, cfg.graduationMcapEth,
    ],
    { kind: "uups", unsafeAllow: ["constructor"] }
  );
  await factory.waitForDeployment();
  s.factoryProxy = await factory.getAddress();
  s.factoryImplementation = await upgrades.erc1967.getImplementationAddress(s.factoryProxy);
  const frc = await factory.deploymentTransaction()?.wait();
  await onDeployed?.("factoryProxy", s.factoryProxy, frc?.hash, frc?.blockNumber);
  // The implementation is deployed by the plugin in its own transaction, which
  // it does not hand back. Address only, which is all any consumer reads.
  await onDeployed?.("factoryImplementation", s.factoryImplementation!);
  log("factory", `proxy ${s.factoryProxy} impl ${s.factoryImplementation}`);

  // ---- hook, at a mined address -------------------------------------------
  const Hook = await ethers.getContractFactory("ReaktorHook", cfg.signer);
  const hookInit = (await Hook.getDeployTransaction(cfg.v4.poolManager, s.factoryProxy)).data!;
  const create2 = await deployWithHeadroom(cfg.signer, "Create2Deployer");
  s.create2Deployer = await record("create2Deployer", create2);

  const { salt, address: hookAddress } = mineHookSalt(s.create2Deployer!, hookInit);

  // §4.3.1 — verify the permission bits BEFORE continuing.
  const flags = assertHookFlags(hookAddress);
  if (!flags.ok) throw new Error(`mined hook address is invalid: ${flags.detail}`);
  log("hook mined", `${hookAddress} salt ${salt} — ${flags.detail}`);

  const hrc = await send("create2.deploy(hook)", create2, "deploy", [salt, hookInit]);
  if ((await ethers.provider.getCode(hookAddress)) === "0x") {
    throw new Error(`hook did not land at ${hookAddress}`);
  }
  s.hook = hookAddress;
  await onDeployed?.("hook", hookAddress, hrc.hash, hrc.blockNumber);

  // ---- locker + migrator (mutually referential) ---------------------------
  const nonce = await ethers.provider.getTransactionCount(cfg.deployer);
  const predictedMigrator = ethers.getCreateAddress({ from: cfg.deployer, nonce: nonce + 1 });

  const locker = await deployWithHeadroom(cfg.signer, "ReaktorLocker", [cfg.v4.positionManager, predictedMigrator]);
  s.locker = await record("locker", locker);

  const migrator = await deployWithHeadroom(cfg.signer, "ReaktorMigrator", [cfg.v4.poolManager, cfg.v4.positionManager, cfg.v4.permit2, s.factoryProxy, s.locker, s.hook]);
  s.migrator = await record("migrator", migrator);

  if (s.migrator!.toLowerCase() !== predictedMigrator.toLowerCase()) {
    throw new Error(`migrator prediction failed: expected ${predictedMigrator}, got ${s.migrator}`);
  }
  log("locker+migrator", `locker ${s.locker} migrator ${s.migrator} (prediction matched)`);

  return s as Singletons;
}

/** Step 2 — wire the periphery atomically. */
export async function wirePeriphery(s: Singletons, poolManager: string, log: StepLog, signer: any) {
  const factory = await ethers.getContractAt("ReaktorFactory", s.factoryProxy, signer);
  const rc = await send("setPeriphery", factory, "setPeriphery", [s.migrator, s.hook, poolManager]);
  if (!(await factory.peripheryConsistent())) {
    throw new Error("periphery is inconsistent after wiring — refusing to continue");
  }
  log("periphery", `consistent (hook matches migrator, migrator matches locker) tx ${rc.hash}`);
  return rc;
}

/** Step 4 — ownership to the timelock. */
export async function moveOwnership(s: Singletons, log: StepLog, signer: any) {
  const factory = await ethers.getContractAt("ReaktorFactory", s.factoryProxy, signer);
  const rc = await send("transferOwnership", factory, "transferOwnership", [s.timelock]);
  const owner = await factory.owner();
  if (owner.toLowerCase() !== s.timelock.toLowerCase()) {
    throw new Error(`ownership transfer failed: factory owner is ${owner}`);
  }
  log("ownership", `factory owner -> ${owner} (timelock, 48h on every owner action) tx ${rc.hash}`);
  return rc;
}

/**
 * Step 5 — the deployer gives up its bootstrap admin.
 *
 * Checked FIRST that the Safe really holds proposer and executor: renouncing
 * before that is confirmed would leave a timelock nobody can drive, which is
 * unrecoverable because fixing it would itself need the admin role.
 */
export async function renounceDeployerRoles(
  s: Singletons, ownerSafe: string, deployer: string, log: StepLog, signer: any
) {
  const timelock = await ethers.getContractAt("ReaktorTimelock", s.timelock, signer);
  const ADMIN = await timelock.DEFAULT_ADMIN_ROLE();
  const PROPOSER = await timelock.PROPOSER_ROLE();
  const EXECUTOR = await timelock.EXECUTOR_ROLE();

  for (const [name, role] of [["proposer", PROPOSER], ["executor", EXECUTOR]] as const) {
    if (!(await timelock.hasRole(role, ownerSafe))) {
      throw new Error(
        `refusing to renounce admin: ${ownerSafe} does not hold ${name} — ` +
        `renouncing now would leave the timelock permanently undrivable`
      );
    }
  }

  const rc = await send("renounceRole(admin)", timelock, "renounceRole", [ADMIN, deployer]);
  if (await timelock.hasRole(ADMIN, deployer)) {
    throw new Error(`admin renounce failed: ${deployer} still holds DEFAULT_ADMIN_ROLE`);
  }
  log("renounce", `deployer gave up DEFAULT_ADMIN_ROLE — sole admin is now the timelock itself, tx ${rc.hash}`);
  return rc;
}
