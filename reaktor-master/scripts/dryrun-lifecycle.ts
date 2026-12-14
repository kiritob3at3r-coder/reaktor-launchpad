import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";
import { execFileSync } from "child_process";
import {
  deployEnv, loadDeployment, deploymentPath, hostOf,
  PRODUCTION_RPC_HOST, CHAIN_ID,
} from "./lib/deployments";
import { V4_ADDRESSES } from "./lib/v4";
import { send, transfer, gasLimitFor, SendResult } from "./lib/tx";
import { buy, GRADUATION_GAS_PIN } from "./lib/buy";
import { envUpsert, envRead } from "./lib/env";

/**
 * THE DRY-RUN LIFECYCLE — real Robinhood mainnet, scaled anchors. (CO8 §5)
 *
 *   DEPLOY_ENV=dryrun npx hardhat run scripts/dryrun-lifecycle.ts --network robinhood
 *
 * WHAT THIS IS FOR
 * ----------------
 * The orchestrator proves we can DEPLOY. This proves the deployment WORKS: a
 * token launched, traded, graduated, migrated into a real Uniswap v4 pool,
 * swapped through the canonical UniversalRouter with the hook taking its fee,
 * and swept — on real ArbOS metering, against the real v4, at real gas prices.
 * Nothing here is simulated and nothing here is a fork.
 *
 * DRYRUN ONLY, AND IT REFUSES ANYTHING ELSE. §5 says "runs only with
 * DEPLOY_ENV=dryrun", and this is a script that spends money, sells tokens and
 * deliberately under-gasses a transaction to force a failure path. Pointed at
 * production it would do all of that to real users' market. The refusal is the
 * first thing it does.
 *
 * TWO TOKENS, TWO PURPOSES
 * ------------------------
 *   Token A  the happy path, end to end, every step measured.
 *   Token B  the DEFERRAL path: a crossing buy deliberately sent with
 *            `gas: 1_200_000` so `MIGRATION_GAS_REQUIRED` cannot be satisfied,
 *            then the questions §5 asks about that state — can a holder sell,
 *            and is the token still migratable afterwards.
 *
 * THE SECOND IS THE ONE WORTH RUNNING. The happy path has been proven on three
 * chains. "What happens to a token parked in `graduated && migrationPending`
 * when somebody sells" has only ever been reasoned about.
 *
 * KEYS LIVE IN `.env`, NEVER IN A FILE AND NEVER IN A LOG. §5 is explicit:
 * `DRYRUN_TEST_KEY_1..3`. They are generated on first run, reused on every run
 * after, and this script prints addresses only. The evidence JSON it writes
 * holds addresses, gas and verdicts — no key, ever.
 */

// ------------------------------------------------------------------ reporting

const PASS = "  PASS ", FAIL = "  FAIL ", INFO = "       ", WARN = "  NOTE ";
let failures = 0;
const transcript: string[] = [];

function say(line: string) { console.log(line); transcript.push(line); }
function check(ok: boolean, what: string, detail = ""): boolean {
  if (!ok) failures++;
  say(`${ok ? PASS : FAIL} ${what}${detail ? `  ${detail}` : ""}`);
  return ok;
}
function note(s: string) { say(`${INFO} ${s}`); }
function warn(s: string) { say(`${WARN} ${s}`); }
function head(s: string) { say(`\n  ${s}\n`); }

const E = (v: bigint) => ethers.formatEther(v);

/** Every transaction this run sent, with its gas. §5 "record gasUsed for every tx". */
interface GasRow { step: string; txHash: string; gasUsed: string; gasLimit: string; pinned?: boolean }
const gas: GasRow[] = [];
function record<T extends SendResult & { pinned?: boolean }>(step: string, r: T): T {
  gas.push({
    step, txHash: r.hash,
    gasUsed: r.gasUsed.toString(), gasLimit: r.gasLimit.toString(),
    ...(r.pinned === undefined ? {} : { pinned: r.pinned }),
  });
  note(`${step}: gas used ${r.gasUsed} of ${r.gasLimit}${r.pinned ? " (PINNED)" : ""}`);
  return r;
}

// ----------------------------------------------------------------- the stage

const REPO = path.join(__dirname, "..");
const SWEEP_BOT = path.join(REPO, "ops", "sweep-bot.sh");

/** Curve supply split, read from the token implementation rather than restated. */
let CURVE_SUPPLY = 0n;

/**
 * The sweep bot, driven rather than assumed. §5 Token B steps 1 and 8.
 *
 * `ops/sweep-bot.sh` is the process; this is the only thing that touches it, so
 * a failure to stop it is a hard failure here. Running the bot during the
 * deferral window would heal the token before the sell can be attempted, and
 * the sell is the whole question.
 */
function sweepBot(cmd: "start" | "stop" | "status" | "state"): string {
  try {
    return execFileSync("bash", [SWEEP_BOT, cmd], {
      cwd: REPO, encoding: "utf8", timeout: 180_000,
      env: { ...process.env, DEPLOY_ENV: "dryrun" },
    }).trim();
  } catch (e: any) {
    return `${(e.stdout ?? "").toString().trim()}${(e.stderr ?? "").toString().trim()}`.trim()
      || `sweep-bot ${cmd} failed: ${e.message}`;
  }
}

// --------------------------------------------------------------- the wallets

interface Actor { label: string; wallet: any; address: string }

/**
 * Three fresh wallets, persisted to `.env` and reused.
 *
 * Fresh because both stages are real mainnet and a published key is drained on
 * sight; persisted because a run that dies halfway must not orphan its ETH in
 * three addresses nobody recorded. On the second run the same three wallets
 * come back, already funded, and the end-of-run sweep can still reach them.
 */
function actors(): Actor[] {
  const out: Actor[] = [];
  for (let i = 1; i <= 3; i++) {
    const name = `DRYRUN_TEST_KEY_${i}`;
    let key = process.env[name]?.trim() || envRead(name);
    if (!key) {
      key = ethers.Wallet.createRandom().privateKey;
      envUpsert(name, key);
      note(`${name}: generated and written to .env (mode 600) — not printed`);
    }
    const wallet = new ethers.Wallet(key, ethers.provider);
    out.push({ label: ["creator", "buyerA", "buyerB"][i - 1], wallet, address: wallet.address });
  }
  return out;
}

// ------------------------------------------------------------------ funding

let deployer: any;
let gasBuffer = 0n;
let funded = 0n;

/**
 * Top a wallet up to `needWei` of spendable ETH plus a gas allowance.
 *
 * TOPPED UP ON DEMAND RATHER THAN BUDGETED UP FRONT. A single opening transfer
 * needs the whole run's cost predicted in advance, and the one number that is
 * hard to predict is gas on a chain whose L1 component moves. Asking "does this
 * wallet have enough for the next step" is cheap (a balance read, and a
 * transfer only when short) and cannot be wrong.
 */
async function ensureBalance(a: Actor, needWei: bigint): Promise<void> {
  const need = needWei + gasBuffer;
  const have = await ethers.provider.getBalance(a.address);
  if (have >= need) return;
  const top = need - have;
  const deployerBal = await ethers.provider.getBalance(deployer.address);
  if (deployerBal < top + gasBuffer) {
    throw new Error(
      `the dry-run deployer cannot fund ${a.label}: needs ${E(top)} ETH more, holds ${E(deployerBal)} ETH.\n` +
      `  Fund ${deployer.address} and re-run — the wallets persist in .env, so nothing is lost.`
    );
  }
  record(`fund ${a.label}`, await transfer(`fund ${a.label}`, deployer, a.address, top));
  funded += top;
  note(`${a.label} ${a.address} topped up by ${E(top)} ETH`);
}

// ------------------------------------------------------------------- curve maths

/**
 * Net (post-fee) ETH that buys exactly the rest of the curve.
 *
 * `ReaktorCurve._netInToExhaust` is `internal`, so this re-derives it from the
 * curve's own public state using the same identity its NatSpec documents:
 * `virtualTokens - curveSupply` is a constant reserve floor, so the exhaustion
 * point is a fixed `x` and the distance to it is the answer. Read from chain,
 * never from a constant here — the dry run's reserves are scaled.
 */
async function netToExhaust(curve: any): Promise<bigint> {
  /**
   * EVERY READ IS ANNOTATED `bigint`, and that is not decoration. Without
   * typechain these calls are `any`, and TypeScript types `any - any` as
   * NUMBER — so the whole calculation would silently leave bigint arithmetic
   * and start losing precision above 2^53 on wei quantities.
   */
  const [vEth, vTok, k, raised, supply]: bigint[] = await Promise.all([
    curve.virtualEth(), curve.virtualTokens(), curve.k(),
    curve.ethRaised(), curve.curveSupply(),
  ]);
  const endX: bigint = k / (vTok - supply);
  const x: bigint = vEth + raised;
  return endX > x ? endX - x : 0n;
}

/** Everything the vault currently owes anyone, in one number. */
async function vaultFees(vault: any): Promise<bigint> {
  const [p, c, h]: bigint[] = await Promise.all([
    vault.platformOwed(), vault.creatorOwed(), vault.holderPool(),
  ]);
  return p + c + h;
}

/** Gross spend whose post-fee remainder is `net`, rounded up. */
function grossFor(net: bigint, feePips: bigint): bigint {
  const denom = 1_000_000n - feePips;
  return (net * 1_000_000n + denom - 1n) / denom;
}

// ----------------------------------------------------------------- preflight

interface Stage {
  record: any;
  refund: string;
  factory: any;
  feePips: bigint;
  creationFee: bigint;
}

async function preflight(): Promise<Stage> {
  head(`PREFLIGHT — dryrun lifecycle`);

  const env = deployEnv();
  if (env !== "dryrun") {
    throw new Error(
      `DEPLOY_ENV is "${env}". This script runs ONLY with DEPLOY_ENV=dryrun (CO8 §5).\n` +
      `  It spends ETH, sells tokens, and deliberately under-gasses a transaction to force\n` +
      `  a deferral. None of that belongs anywhere near the production deployment.`
    );
  }

  const net = await ethers.provider.getNetwork();
  check(Number(net.chainId) === CHAIN_ID, "chain id is 4663", String(net.chainId));
  const host = hostOf(process.env.RPC_URL);
  check(host === PRODUCTION_RPC_HOST, "RPC host is the production robin endpoint", host ?? "(unparseable)");

  const file = deploymentPath("dryrun");
  const rec = loadDeployment("dryrun");
  check(rec.deployEnv === "dryrun", "artifact records deployEnv=dryrun", String(rec.deployEnv));
  if (!check(!!rec.completedAt, "the dryrun deploy COMPLETED",
             rec.completedAt ?? "no completedAt — finish deploy-mainnet.ts first")) {
    throw new Error(`${path.relative(process.cwd(), file)} records an incomplete deploy — resume it first.`);
  }

  const key = process.env.DRYRUN_DEPLOYER_KEY?.trim();
  if (!key) throw new Error("DRYRUN_DEPLOYER_KEY is unset — §5 funds the test wallets from it.");
  deployer = new ethers.Wallet(key, ethers.provider);

  const refund = process.env.DRYRUN_REFUND_ADDRESS?.trim();
  if (!refund) throw new Error("DRYRUN_REFUND_ADDRESS is unset — §5 sweeps every leftover to it at the end.");
  const refundAddr = ethers.getAddress(refund.toLowerCase());
  check(refundAddr.toLowerCase() !== deployer.address.toLowerCase(),
        "refund address differs from the deployer", refundAddr);

  // Periphery, confirmed on chain rather than trusted from the artifact.
  const factory = await ethers.getContractAt("ReaktorFactory", rec.reaktor.factoryProxy, deployer);
  check((await ethers.provider.getCode(rec.reaktor.factoryProxy)) !== "0x",
        "factory has code", rec.reaktor.factoryProxy);
  check(await factory.peripheryConsistent(), "factory.peripheryConsistent()");
  for (const n of ["poolManager", "positionManager", "universalRouter", "stateView"]) {
    check((await ethers.provider.getCode(V4_ADDRESSES[n])) !== "0x", `v4 ${n} has code`, V4_ADDRESSES[n]);
  }

  const creationFee: bigint = await factory.creationFeeWei();
  const anchor: bigint = await factory.graduationMcapEth();
  note(`anchor ${E(anchor)} ETH · creation fee ${E(creationFee)} ETH`);

  // The split, from the implementation the factory actually clones.
  const tokenImpl = await ethers.getContractAt("ReaktorToken", rec.reaktor.tokenImplementation);
  CURVE_SUPPLY = await tokenImpl.CURVE_SUPPLY();

  // A gas allowance per wallet, priced from the chain rather than guessed.
  const fee = await ethers.provider.getFeeData();
  const price = fee.maxFeePerGas ?? fee.gasPrice ?? ethers.parseUnits("0.1", "gwei");
  gasBuffer = price * 6_000_000n;
  note(`gas allowance per wallet ${E(gasBuffer)} ETH (6M gas at ${ethers.formatUnits(price, "gwei")} gwei)`);

  // What the whole run costs, from the curve's real numbers.
  const vEth: bigint = await factory.virtualEth();
  const vTok: bigint = await factory.virtualTokens();
  const raisePerToken = (vEth * vTok) / (vTok - CURVE_SUPPLY) - vEth;
  const feePips: bigint = 10_000n; // 100 bps, the default this run launches at
  const perToken = grossFor(raisePerToken, feePips) + creationFee;
  const required = (perToken * 2n + ethers.parseEther("0.002")) * 3n / 2n + gasBuffer * 4n;

  const bal = await ethers.provider.getBalance(deployer.address);
  note(`raise per token ${E(raisePerToken)} ETH; two tokens plus swaps and gas`);
  note(`estimated total ${E(required)} ETH (x1.5 margin included)`);
  if (!check(bal >= required, "dry-run deployer balance covers the run", `${E(bal)} ETH held`)) {
    note(`fund ${deployer.address} with at least ${E(required)} ETH`);
  }

  // The sweep bot must not be healing anything while Token B is deferred.
  note(`sweep bot: ${sweepBot("status").split("\n").join(" | ")}`);

  say("");
  if (failures > 0) {
    console.error(`  PREFLIGHT FAILED — ${failures} check(s). Nothing was sent.\n`);
    process.exit(1);
  }
  note("preflight clear");

  return { record: rec, refund: refundAddr, factory, feePips, creationFee };
}

// ---------------------------------------------------------------- launching

interface Launched { token: string; curve: string; vault: string; nft: string }

async function launch(stage: Stage, creator: Actor, label: string, tag: string): Promise<Launched> {
  await ensureBalance(creator, stage.creationFee);
  const f = await ethers.getContractAt("ReaktorFactory", stage.record.reaktor.factoryProxy, creator.wallet);

  /**
   * The SEVEN-argument overload, chosen explicitly.
   *
   * `createToken` is overloaded three ways and ethers resolves an overload by
   * argument count — which means adding an argument silently changes which
   * function is called. Naming the full signature pins it: creator fee 2500
   * (the maximum, so the creator slice is exercised), no atomic initial buy
   * (the buys are separate steps and must be measured separately), 100 bps
   * total fee (the default every production token launches at), and no slippage
   * floor on a buy of zero.
   */
  const SIG = "createToken(string,string,string,uint256,uint256,uint256,uint256)";
  const r = record(`${label} createToken`, await send(`${label} createToken`, f, SIG,
    [`Dryrun ${label} ${tag}`, `DRY${label}${tag.slice(-3)}`, "", 2500n, 0n, 100n, 0n],
    { value: stage.creationFee }));

  const ev = r.receipt.logs
    .map((l: any) => { try { return f.interface.parseLog(l); } catch { return null; } })
    .find((e: any) => e && e.name === "TokenCreated");
  if (!ev) throw new Error(`${label}: TokenCreated was not emitted`);

  const out = {
    token: ev.args.token as string, curve: ev.args.curve as string,
    vault: ev.args.vault as string, nft: ev.args.nft as string,
  };
  check(true, `${label} created`, out.token);
  note(`${label} curve ${out.curve}  vault ${out.vault}  nft ${out.nft}`);
  return out;
}

// ------------------------------------------------------------- the v4 pool

/** PoolId is keccak256 of the abi-encoded PoolKey — v4's own definition. */
function poolIdFor(token: string, hook: string, fee: number, tickSpacing: number): string {
  return ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
    ["address", "address", "uint24", "int24", "address"],
    [ethers.ZeroAddress, token, fee, tickSpacing, hook]
  ));
}

/**
 * A swap through the CANONICAL UniversalRouter — the path a real wallet takes.
 *
 * Command 0x10 is V4_SWAP; the v4 actions are SWAP_EXACT_IN_SINGLE (0x06),
 * SETTLE_ALL (0x0c), TAKE_ALL (0x0f). Encoded here rather than imported because
 * the router takes raw bytes and there is no typed client in this repo.
 *
 * `zeroForOne: true` spends native ETH (currency0) for the token, which is the
 * leg the hook charges on.
 */
async function routerSwap(
  label: string, actor: Actor, token: string, hook: string,
  fee: number, tickSpacing: number, amountIn: bigint
): Promise<SendResult> {
  const abi = ethers.AbiCoder.defaultAbiCoder();
  const actions = ethers.solidityPacked(["uint8", "uint8", "uint8"], [0x06, 0x0c, 0x0f]);
  const params = [
    abi.encode(
      ["tuple(tuple(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) poolKey,bool zeroForOne,uint128 amountIn,uint128 amountOutMinimum,bytes hookData)"],
      [[[ethers.ZeroAddress, token, fee, tickSpacing, hook], true, amountIn, 0n, "0x"]]
    ),
    abi.encode(["address", "uint256"], [ethers.ZeroAddress, amountIn]),
    abi.encode(["address", "uint256"], [token, 0n]),
  ];
  const router = new ethers.Contract(
    V4_ADDRESSES.universalRouter,
    ["function execute(bytes commands, bytes[] inputs, uint256 deadline) payable"],
    actor.wallet
  );
  const deadline = BigInt((await ethers.provider.getBlock("latest"))!.timestamp + 1800);
  return send(label, router, "execute",
    ["0x10", [abi.encode(["bytes", "bytes[]"], [actions, params])], deadline],
    { value: amountIn });
}

// --------------------------------------------------- the graduation threshold

/**
 * What the graduating transaction really needed. §5, "for the graduating tx".
 *
 * `debug_traceTransaction` would give `gasleft()` at the guard directly, which
 * is the only way to compute the real-chain tx-limit threshold. Phase 0 item 7
 * found the production RPC does not expose it — so this probes once, on the
 * actual hash, and reports the fallback the order specifies rather than
 * inventing a number.
 */
async function measureThreshold(txHash: string, gasUsed: bigint, floor: bigint) {
  head("GRADUATION GAS — measured");
  note(`MIGRATION_GAS_REQUIRED on chain: ${floor}`);
  note(`graduating tx gasUsed: ${gasUsed}`);

  let trace: any = null;
  let why = "";
  try {
    trace = await ethers.provider.send("debug_traceTransaction", [txHash, {}]);
  } catch (e: any) {
    why = e.shortMessage ?? e.message ?? String(e);
  }

  if (!trace) {
    warn(`debug_traceTransaction is UNAVAILABLE on this endpoint — ${why}`);
    warn(`THE REAL-CHAIN TX-LIMIT THRESHOLD WAS NOT MEASURED. gasUsed above is all this`);
    warn(`endpoint can tell us. The 3M pin stands on the Orbit argument in docs/GAS.md,`);
    warn(`not on a measurement, and §5 explicitly permits reporting it this way.`);
    return { traced: false, gasUsed: gasUsed.toString(), floor: floor.toString(), thresholdWei: null, why };
  }

  /**
   * The trace landed. Find the lowest `gas` the struct log reports inside the
   * migration, and the threshold is the limit that would have left exactly the
   * floor at the guard: limit = (limit - gasAtGuard) + floor.
   */
  const logs: any[] = trace.structLogs ?? [];
  const minGas = logs.length ? Math.min(...logs.map((l) => Number(l.gas))) : 0;
  const spentBeforeGuard = logs.length ? Number(logs[0].gas) - minGas : 0;
  const threshold = BigInt(spentBeforeGuard) + floor;
  note(`traced: ${logs.length} struct logs, min gasleft ${minGas}`);
  note(`consumed before the guard ~${spentBeforeGuard}`);
  check(true, "real-chain tx-limit threshold for atomic migration", `~${threshold} gas`);
  check(GRADUATION_GAS_PIN > threshold, "the 3M pin clears the measured threshold",
        `${GRADUATION_GAS_PIN} > ${threshold}`);
  return {
    traced: true, gasUsed: gasUsed.toString(), floor: floor.toString(),
    thresholdWei: threshold.toString(), why: "",
  };
}

// ------------------------------------------------------------------ Token A

async function tokenA(stage: Stage, [creator, buyerA, buyerB]: Actor[], tag: string) {
  head("TOKEN A — the full happy path");
  const L = await launch(stage, creator, "A", tag);

  const curveA = await ethers.getContractAt("ReaktorCurve", L.curve, buyerA.wallet);
  const curveB = await ethers.getContractAt("ReaktorCurve", L.curve, buyerB.wallet);
  const curveRO = await ethers.getContractAt("ReaktorCurve", L.curve);
  const vaultRO = await ethers.getContractAt("ReaktorVault", L.vault);
  const tokenRO = await ethers.getContractAt("ReaktorToken", L.token);
  const nft = await ethers.getContractAt("ReaktorPositionNFT", L.nft);
  const feePips: bigint = await curveRO.tradeFeePips();

  // ---- 2. buys from two wallets ------------------------------------------
  head("A.2 — buys from two wallets");
  const slice = grossFor(await netToExhaust(curveRO), feePips) / 5n;
  for (const [a, c] of [[buyerA, curveA], [buyerB, curveB]] as const) {
    await ensureBalance(a, slice);
    record(`A buy ${a.label}`, await buy(`A buy ${a.label}`, c as any, slice, feePips));
  }
  check((await tokenRO.balanceOf(buyerA.address)) > 0n, "buyerA holds tokens");
  check((await tokenRO.balanceOf(buyerB.address)) > 0n, "buyerB holds tokens");
  note(`ethRaised ${E(await curveRO.ethRaised())} ETH`);
  check(!(await curveRO.graduated()), "not graduated yet");

  // ---- 3. positions, NFTs, rank -------------------------------------------
  head("A.3 — positions, NFTs, rank");
  for (const a of [buyerA, buyerB]) {
    const p = await vaultRO.positionOf(a.address);
    check(p.exists, `${a.label} has a holder position`, `balance ${p.balance}`);
    check((await vaultRO.pointsOf(a.address)) > 0n, `${a.label} has points`);
    const id: bigint = await nft.tokenIdOf(a.address);
    check(id > 0n, `${a.label} holds a position NFT`, `token id ${id}`);
    check((await nft.ownerOf(id)).toLowerCase() === a.address.toLowerCase(),
          `${a.label}'s NFT ownerOf agrees`);
    check((await nft.balanceOf(a.address)) === 1n, `${a.label} holds exactly one NFT`);
    note(`${a.label} decayRatio ${E(await vaultRO.decayRatioOf(a.address))}`);
  }
  /**
   * RANK IS A COMPARISON, so it is checked as one. buyerA bought first, at a
   * lower `logM`, so its snapshot is older and its decay ratio must be at or
   * below buyerB's. Asserting each is "> 0" separately would pass for a
   * constant.
   */
  const rA: bigint = await vaultRO.decayRatioOf(buyerA.address);
  const rB: bigint = await vaultRO.decayRatioOf(buyerB.address);
  check(rA <= rB, "the earlier buyer has decayed at least as far as the later one",
        `A ${E(rA)} <= B ${E(rB)}`);
  check((await nft.totalMinted()) === 2n, "two position NFTs minted in total");

  // ---- 4. partial sell -----------------------------------------------------
  head("A.4 — partial sell");
  const heldA: bigint = await tokenRO.balanceOf(buyerA.address);
  const sellAmt = heldA / 3n;
  const tokenAsA = await ethers.getContractAt("ReaktorToken", L.token, buyerA.wallet);
  record("A approve(curve)", await send("A approve(curve)", tokenAsA, "approve", [L.curve, sellAmt]));
  const soldBefore: bigint = await curveRO.tokensSold();
  record("A partial sell", await send("A partial sell", curveA, "sell", [sellAmt, 0n]));
  check((await tokenRO.balanceOf(buyerA.address)) === heldA - sellAmt,
        "buyerA's balance fell by exactly the amount sold");
  check((await curveRO.tokensSold()) === soldBefore - sellAmt, "tokensSold fell by the same");
  const pAfter = await vaultRO.positionOf(buyerA.address);
  check(pAfter.balance < heldA, "the sell reduced buyerA's position", `balance now ${pAfter.balance}`);

  // ---- 5. claim ------------------------------------------------------------
  head("A.5 — claim");
  const pend1: bigint = await vaultRO.pendingOf(buyerA.address);
  check(pend1 > 0n, "buyerA has pending dividends", `${E(pend1)} ETH`);
  const vaultAsA = await ethers.getContractAt("ReaktorVault", L.vault, buyerA.wallet);
  record("A claim #1", await send("A claim #1", vaultAsA, "claim", []));
  check((await vaultRO.pendingOf(buyerA.address)) === 0n, "pending is zero after the claim");

  // ---- 6. crossing buy with the 3M pin ------------------------------------
  head("A.6 — the crossing buy, with the 3M pin");
  const grossToFinish = grossFor(await netToExhaust(curveRO), feePips);
  const crossSpend = grossToFinish + grossToFinish / 10n;   // deliberate overshoot; the curve refunds it
  await ensureBalance(buyerB, crossSpend);
  const balBefore = await ethers.provider.getBalance(buyerB.address);
  const rc = record("A crossing buy", await buy("A crossing buy", curveB as any, crossSpend, feePips));
  check(rc.pinned, "the crossing buy was pinned at 3,000,000", `limit ${rc.gasLimit}`);
  check(await curveRO.graduated(), "token A graduated");
  const deferred = await curveRO.migrationPending();
  check(!deferred, "graduation was ATOMIC — migrationPending is false");

  // The overshoot must have come back: §CO5 L4's refund path, observed.
  const spentNet = balBefore - (await ethers.provider.getBalance(buyerB.address));
  note(`buyerB sent ${E(crossSpend)} ETH and is out ${E(spentNet)} ETH including gas — the excess refunded`);
  check(spentNet < crossSpend, "the graduating buy refunded the overshoot");

  const floor: bigint = await curveRO.MIGRATION_GAS_REQUIRED();
  const threshold = await measureThreshold(rc.hash, rc.gasUsed, floor);

  // ---- 7. locker custody ---------------------------------------------------
  head("A.7 — locker custody");
  const locker = await ethers.getContractAt("ReaktorLocker", stage.record.reaktor.locker);
  const posId: bigint = await locker.positionOf(L.token);
  check(posId > 0n, "the LP position is held by the locker", `position id ${posId}`);
  check((await locker.vaultOf(L.token)).toLowerCase() === L.vault.toLowerCase(),
        "the locker maps the position to this token's vault");
  const pm = new ethers.Contract(V4_ADDRESSES.positionManager,
    ["function ownerOf(uint256) view returns (address)"], ethers.provider);
  check((await pm.ownerOf(posId)).toLowerCase() === stage.record.reaktor.locker.toLowerCase(),
        "the v4 PositionManager agrees the locker owns it");

  // ---- 8. a real v4 swap, hook fee into the vault --------------------------
  head("A.8 — post-graduation swap through the canonical UniversalRouter");
  const pc = stage.record.poolConfig ?? { fee: 0, tickSpacing: 200 };
  const hook = stage.record.reaktor.hook;
  const poolId = poolIdFor(L.token, hook, pc.fee, pc.tickSpacing);
  const stateView = new ethers.Contract(V4_ADDRESSES.stateView, [
    "function getSlot0(bytes32) view returns (uint160 sqrtPriceX96,int24 tick,uint24 protocolFee,uint24 lpFee)",
    "function getLiquidity(bytes32) view returns (uint128)",
  ], ethers.provider);
  const slot0 = await stateView.getSlot0(poolId);
  check(slot0.sqrtPriceX96 > 0n, "the v4 pool is initialised", `sqrtPriceX96 ${slot0.sqrtPriceX96}`);
  const liq: bigint = await stateView.getLiquidity(poolId);
  check(liq > 0n, "the pool holds liquidity", liq.toString());

  const swapIn = ethers.parseEther("0.001");
  await ensureBalance(buyerA, swapIn);
  const feesBefore: bigint = await vaultFees(vaultRO);
  const tokensBefore: bigint = await tokenRO.balanceOf(buyerA.address);
  record("A v4 swap", await routerSwap("A v4 swap", buyerA, L.token, hook, pc.fee, pc.tickSpacing, swapIn));
  const feesAfter: bigint = await vaultFees(vaultRO);
  check((await tokenRO.balanceOf(buyerA.address)) > tokensBefore, "the swap delivered tokens");
  check(feesAfter - feesBefore === swapIn / 100n,
        "the hook's 1% landed in the vault", `${E(feesAfter - feesBefore)} ETH of ${E(swapIn)} ETH in`);

  // ---- 9. second claim ----------------------------------------------------
  head("A.9 — second claim, funded by the hook fee");
  const pend2: bigint = await vaultRO.pendingOf(buyerB.address);
  check(pend2 > 0n, "buyerB has pending dividends from the post-graduation swap", `${E(pend2)} ETH`);
  const vaultAsB = await ethers.getContractAt("ReaktorVault", L.vault, buyerB.wallet);
  record("A claim #2", await send("A claim #2", vaultAsB, "claim", []));
  check((await vaultRO.pendingOf(buyerB.address)) === 0n, "pending is zero after the second claim");

  // ---- 10. sweeps ---------------------------------------------------------
  head("A.10 — sweepPlatform and sweepCreator");
  const owedP: bigint = await vaultRO.platformOwed();
  const owedC: bigint = await vaultRO.creatorOwed();
  note(`platformOwed ${E(owedP)} · creatorOwed ${E(owedC)}`);
  /**
   * Swept BY A THIRD PARTY on purpose. Both sweeps are permissionless and pay
   * the recorded platform wallet and creator regardless of who calls — so
   * calling from buyerA, who is neither, is the stronger assertion.
   */
  if (owedP > 0n) {
    record("A sweepPlatform", await send("A sweepPlatform", vaultAsA, "sweepPlatform", []));
    check((await vaultRO.platformOwed()) === 0n, "platformOwed swept to zero (called by a third party)");
  } else { warn("nothing owed to the platform — sweepPlatform not exercised"); }
  if (owedC > 0n) {
    record("A sweepCreator", await send("A sweepCreator", vaultAsA, "sweepCreator", []));
    check((await vaultRO.creatorOwed()) < owedC, "creatorOwed swept down (called by a third party)");
  } else { warn("nothing owed to the creator — sweepCreator not exercised"); }

  return { ...L, positionId: posId.toString(), poolId, threshold };
}

// ------------------------------------------------------------------ Token B

async function tokenB(stage: Stage, [creator, buyerA, buyerB]: Actor[], tag: string) {
  head("TOKEN B — the deferral path");

  // ---- 1. stop the sweep bot ----------------------------------------------
  head("B.1 — stop the sweep bot");
  note(sweepBot("stop"));
  const st = sweepBot("status");
  for (const l of st.split("\n")) note(l.trim());
  check(/DOWN/.test(st), "the sweep bot is STOPPED",
        "it would otherwise heal the deferral before the sell can be attempted");

  const L = await launch(stage, creator, "B", tag);
  const curveB = await ethers.getContractAt("ReaktorCurve", L.curve, buyerB.wallet);
  const curveA = await ethers.getContractAt("ReaktorCurve", L.curve, buyerA.wallet);
  const curveRO = await ethers.getContractAt("ReaktorCurve", L.curve);
  const tokenRO = await ethers.getContractAt("ReaktorToken", L.token);
  const feePips: bigint = await curveRO.tradeFeePips();

  // ---- 2. fill to just below graduation -----------------------------------
  head("B.2 — fill the curve to just below graduation");
  /**
   * 90% of the exhausting spend, in one buy, from buyerA — who then holds the
   * tokens the step-6 sell needs. 90% rather than 99% because the last stretch
   * of a constant-product curve is steep: a rounding error at 99% crosses the
   * line, and crossing here would skip the entire deferral test.
   */
  const gross = grossFor(await netToExhaust(curveRO), feePips);
  const fill = (gross * 9n) / 10n;
  await ensureBalance(buyerA, fill);
  record("B fill buy", await buy("B fill buy", curveA as any, fill, feePips));
  check(!(await curveRO.graduated()), "still not graduated after the fill");
  const supplyB: bigint = await curveRO.curveSupply();
  const soldB: bigint = await curveRO.tokensSold();
  const remaining: bigint = supplyB - soldB;
  check(remaining > 0n, "curve supply remains", `${ethers.formatUnits(remaining, 18)} tokens`);
  check((await tokenRO.balanceOf(buyerA.address)) > 0n, "buyerA holds tokens to sell later");

  // ---- 3/4. the crossing buy at an explicit 1,200,000 ---------------------
  head("B.3 — the crossing buy at an explicit gas: 1,200,000");
  const finish = grossFor(await netToExhaust(curveRO), feePips);
  const spend = finish + finish / 10n;
  await ensureBalance(buyerB, spend);
  const rc = record("B crossing buy (1.2M)", await buy("B crossing buy (1.2M)", curveB as any, spend, feePips,
    { gasLimitOverride: 1_200_000n }));
  check(rc.gasLimit === 1_200_000n, "the buy carried exactly the 1,200,000 limit §5 asks for");
  check(await curveRO.graduated(), "the buy SUCCEEDED and the token graduated");

  const pending: boolean = await curveRO.migrationPending();
  const defEvents = rc.receipt.logs
    .map((l: any) => { try { return curveRO.interface.parseLog(l); } catch { return null; } })
    .filter((e: any) => e && e.name === "GraduationDeferred");
  const REASONS = ["MigratorUnset", "InsufficientGas", "PoolInitFailed"];
  const reason = defEvents.length ? REASONS[Number(defEvents[0].args.reason)] : null;
  const gasAvailable = defEvents.length ? BigInt(defEvents[0].args.gasAvailable) : null;

  const observations: any = {
    gasLimit: rc.gasLimit.toString(), gasUsed: rc.gasUsed.toString(),
    migrationPending: pending, deferralReason: reason,
    gasAvailableAtGuard: gasAvailable?.toString() ?? null,
    migrationGasRequired: (await curveRO.MIGRATION_GAS_REQUIRED()).toString(),
  };

  if (pending) {
    check(true, "graduation DEFERRED, as §5 expects");
    check(reason === "InsufficientGas", "the deferral reason is InsufficientGas", reason ?? "(no event)");
    if (gasAvailable !== null) {
      note(`gasleft() at the guard: ${gasAvailable} — the floor is ${observations.migrationGasRequired}`);
      note(`the buy consumed ~${1_200_000n - gasAvailable} gas before reaching the guard`);
      /**
       * THIS IS THE MEASUREMENT `debug_traceTransaction` WOULD HAVE GIVEN US.
       *
       * The deferral event carries `gasleft()` at the guard, so the real
       * tx-limit threshold for an ATOMIC migration is derivable from a
       * deliberately-failed buy without any tracing at all:
       *
       *     consumedBeforeGuard = limit - gasAvailable
       *     threshold           = consumedBeforeGuard + MIGRATION_GAS_REQUIRED
       *
       * Phase 0 found tracing unavailable on this endpoint; §5 permits
       * reporting gasUsed alone. This is strictly better than that fallback and
       * it comes free with the test the order already asks for.
       */
      const consumed = 1_200_000n - gasAvailable;
      const threshold = consumed + BigInt(observations.migrationGasRequired);
      observations.derivedAtomicThreshold = threshold.toString();
      check(true, "real-chain tx-limit threshold for an ATOMIC migration, derived from the deferral",
            `~${threshold} gas`);
      check(GRADUATION_GAS_PIN > threshold, "the 3M pin clears it",
            `${GRADUATION_GAS_PIN} > ${threshold}`);
    } else {
      warn("migrationPending is true but no GraduationDeferred event was decoded — investigate");
    }
  } else {
    /**
     * §5 step 5: not a failure, information. If 1.2M was enough on this chain
     * then the whole deferral question is narrower than assumed — record the
     * numbers and carry on.
     */
    warn("IT MIGRATED ATOMICALLY AT 1.2M. §5 step 5 says to report and continue, so:");
    warn(`  gasUsed ${rc.gasUsed} of a 1,200,000 limit, floor ${observations.migrationGasRequired}`);
    warn(`  the deferral path below cannot be exercised on this run.`);
    return { ...L, observations, sellDuringDeferral: null, migratableAfterSell: null, blocker: false };
  }

  // ---- 6. a sell WHILE DEFERRED -------------------------------------------
  head("B.6 — a holder sells while the token is deferred");
  const held: bigint = await tokenRO.balanceOf(buyerA.address);
  const amt = held / 4n;
  const tokenAsA = await ethers.getContractAt("ReaktorToken", L.token, buyerA.wallet);
  record("B approve(curve)", await send("B approve(curve)", tokenAsA, "approve", [L.curve, amt]));

  const soldBefore: bigint = await curveRO.tokensSold();
  const supply: bigint = await curveRO.curveSupply();
  let sellOutcome: any;
  try {
    const r = record("B sell while deferred", await send("B sell while deferred", curveA, "sell", [amt, 0n]));
    const soldAfter: bigint = await curveRO.tokensSold();
    sellOutcome = {
      result: "SUCCEEDED", txHash: r.hash,
      tokensSoldBefore: soldBefore.toString(), tokensSoldAfter: soldAfter.toString(),
      curveSupply: supply.toString(),
      lpReserve: (await curveRO.lpReserve()).toString(),
      ethRaised: (await curveRO.ethRaised()).toString(),
    };
    warn(`the sell SUCCEEDED while deferred — tokensSold ${soldBefore} -> ${soldAfter} of curveSupply ${supply}`);
  } catch (e: any) {
    const msg = e.shortMessage ?? e.message ?? String(e);
    const named = /AlreadyGraduated|NotGraduated|CurveExhausted|SlippageSell|TransferFailed|ZeroAmount/.exec(msg);
    sellOutcome = { result: "REVERTED", reason: named?.[0] ?? "(unnamed)", message: msg.slice(0, 300) };
    check(true, "the sell REVERTED while deferred", named?.[0] ?? msg.slice(0, 80));
    note(`full revert text: ${msg.slice(0, 300)}`);
  }

  // ---- 7. is migrate() still callable? ------------------------------------
  head("B.7 — is migrate() still callable after that sell?");
  let migratable = false;
  let migrateWhy = "";
  try {
    await curveRO.migrate.staticCall();
    migratable = true;
  } catch (e: any) {
    migrateWhy = e.shortMessage ?? e.message ?? String(e);
  }
  check(migratable, "migrate() is still callable after a sell during deferral",
        migratable ? "simulated clean" : migrateWhy.slice(0, 120));

  let blocker = false;
  if (!migratable) {
    /**
     * §5 step 7 — STOP, REPORT, DO NOT FIX.
     *
     * A sell that can make a token un-migratable would strand its liquidity
     * permanently, which is exactly what invariant 8 exists to prevent. The
     * order is explicit that this is to be reported as a blocker and left
     * alone: the contracts are frozen, and a script-side workaround would hide
     * a contract-level fault behind a bot.
     */
    blocker = true;
    say("");
    say(`  ======================================================================`);
    say(`  BLOCKER — A SELL DURING DEFERRAL LEFT THE TOKEN UN-MIGRATABLE`);
    say(`  ======================================================================`);
    say(`  token  ${L.token}`);
    say(`  curve  ${L.curve}`);
    say(`  migrate() reverts with: ${migrateWhy}`);
    say(`  sell outcome: ${JSON.stringify(sellOutcome)}`);
    say(`  CO8 §5 Token B step 7: STOPPED. Not fixed, by instruction. The`);
    say(`  contracts are frozen (ground rule 2) and this is a contract-level`);
    say(`  fault, not a script one.`);
    say(`  ======================================================================`);
    failures++;
    return { ...L, observations, sellDuringDeferral: sellOutcome, migratableAfterSell: false, blocker };
  }

  // ---- 8. start the bot, watch it heal ------------------------------------
  head("B.8 — start the sweep bot and watch it heal the deferral");
  note(sweepBot("start"));
  const deadline = Date.now() + 10 * 60_000;
  let healed = false;
  while (Date.now() < deadline) {
    if (!(await curveRO.migrationPending())) { healed = true; break; }
    await new Promise((r) => setTimeout(r, 15_000));
  }
  /**
   * The bot's first pass runs immediately on start, so ten minutes is many
   * passes' worth of slack rather than a guess at the interval. If it has not
   * healed by then the bot is not working, which is the thing under test.
   */
  check(healed, "the sweep bot healed the deferral", healed ? "migrationPending is false" : "still pending after 10 min");
  for (const l of sweepBot("status").split("\n")) note(l.trim());

  // ONLINE, in on-chain terms.
  //
  // "ONLINE" is the indexer's label; on chain it is exactly this conjunction,
  // so it is asserted rather than read off a service that is not running.
  const locker = await ethers.getContractAt("ReaktorLocker", stage.record.reaktor.locker);
  const pc = stage.record.poolConfig ?? { fee: 0, tickSpacing: 200 };
  const poolId = poolIdFor(L.token, stage.record.reaktor.hook, pc.fee, pc.tickSpacing);
  const stateView = new ethers.Contract(V4_ADDRESSES.stateView, [
    "function getSlot0(bytes32) view returns (uint160 sqrtPriceX96,int24 tick,uint24 protocolFee,uint24 lpFee)",
    "function getLiquidity(bytes32) view returns (uint128)",
  ], ethers.provider);
  const posId: bigint = await locker.positionOf(L.token);
  const slot0 = await stateView.getSlot0(poolId);
  const liq: bigint = await stateView.getLiquidity(poolId);
  check(await curveRO.graduated(), "ONLINE: graduated");
  check(!(await curveRO.migrationPending()), "ONLINE: migrationPending is false");
  check(posId > 0n, "ONLINE: the locker holds the LP position", posId.toString());
  check(slot0.sqrtPriceX96 > 0n && liq > 0n, "ONLINE: the pool exists and holds liquidity",
        `liquidity ${liq}`);

  return {
    ...L, observations, sellDuringDeferral: sellOutcome,
    migratableAfterSell: true, blocker: false,
    positionId: posId.toString(), poolId,
  };
}

// ----------------------------------------------------------------------- end

/**
 * Sweep every wallet, then the deployer, to `DRYRUN_REFUND_ADDRESS`. §5 End.
 *
 * `balance - gasLimit * price` rather than the whole balance: a transfer must
 * leave its own fee behind, and on Nitro the fee is taken from the limit, not
 * the estimate — so the reserve is computed from the LIMIT the formula will
 * actually send. Dust below the fee is left where it is and reported, because
 * a transfer that costs more than it moves is not a refund.
 */
async function refundAll(refund: string, wallets: Actor[]): Promise<bigint> {
  head("END — sweeping every wallet to DRYRUN_REFUND_ADDRESS");
  const feeData = await ethers.provider.getFeeData();
  const price = feeData.maxFeePerGas ?? feeData.gasPrice ?? ethers.parseUnits("0.1", "gwei");
  const reserve = gasLimitFor(21_000n) * price * 2n;

  let total = 0n;
  const all = [...wallets, { label: "dryrun deployer", wallet: deployer, address: deployer.address }];
  for (const a of all) {
    const bal = await ethers.provider.getBalance(a.address);
    if (bal <= reserve) { note(`${a.label} ${a.address}: ${E(bal)} ETH — below the fee reserve, left as dust`); continue; }
    const amount = bal - reserve;
    try {
      record(`refund ${a.label}`, await transfer(`refund ${a.label}`, a.wallet, refund, amount));
      total += amount;
      note(`${a.label} -> refund ${E(amount)} ETH`);
    } catch (e: any) {
      warn(`${a.label}: refund failed — ${e.shortMessage ?? e.message}`);
      failures++;
    }
  }
  check(total > 0n, "ETH was returned to the refund address", `${E(total)} ETH`);
  return total;
}

// ---------------------------------------------------------------------- main

async function main() {
  const stage = await preflight();
  const tag = String(await ethers.provider.getBlockNumber());
  const openingDeployerBalance = await ethers.provider.getBalance(deployer.address);

  say(`\n  REAKTOR DRY-RUN LIFECYCLE — chain ${CHAIN_ID}, run tag ${tag}`);
  const party = actors();
  for (const a of party) note(`${a.label.padEnd(8)} ${a.address}`);

  const A = await tokenA(stage, party, tag);
  const B = await tokenB(stage, party, tag);

  const refunded = await refundAll(stage.refund, party);
  const closing = await ethers.provider.getBalance(deployer.address);

  /**
   * TOTAL SPENT, measured as a balance difference rather than summed from
   * receipts. Every wei in this run originated with the dry-run deployer, so
   * "what went in, minus what came back" is the whole cost — gas, fees, the
   * ETH left in two graduated pools, and the dust below the fee reserve
   * included. Summing gasUsed would miss all of that.
   */
  const spent = openingDeployerBalance - refunded - closing;

  head("TOTALS");
  note(`dry-run deployer opening balance  ${E(openingDeployerBalance)} ETH`);
  note(`funded out to test wallets        ${E(funded)} ETH`);
  note(`refunded to ${stage.refund}  ${E(refunded)} ETH`);
  note(`TOTAL ETH SPENT                   ${E(spent)} ETH`);
  note(`transactions sent                 ${gas.length}`);

  head("GAS PER TRANSACTION");
  const w = Math.max(...gas.map((g) => g.step.length), 10);
  say(`  ${"step".padEnd(w)}  ${"gasUsed".padStart(10)}  ${"limit".padStart(10)}  tx`);
  for (const g of gas) {
    say(`  ${g.step.padEnd(w)}  ${g.gasUsed.padStart(10)}  ${g.gasLimit.padStart(10)}  ${g.txHash}`);
  }

  const evidence = {
    runTag: tag, chainId: CHAIN_ID, deployEnv: "dryrun",
    at: new Date().toISOString(),
    deployment: path.basename(deploymentPath("dryrun")),
    wallets: Object.fromEntries(party.map((a) => [a.label, a.address])),
    deployer: deployer.address, refundAddress: stage.refund,
    tokenA: A, tokenB: B,
    eth: {
      openingDeployerBalanceWei: openingDeployerBalance.toString(),
      fundedWei: funded.toString(),
      refundedWei: refunded.toString(),
      totalSpentWei: spent.toString(),
      totalSpentEth: E(spent),
    },
    gas,
    checks: transcript,
    failures,
  };
  const out = path.join(REPO, `dryrun-lifecycle-${tag}.json`);
  fs.writeFileSync(out, JSON.stringify(evidence, null, 2));

  say(failures === 0
    ? `\n  === DRY-RUN LIFECYCLE PASSED ===  evidence: ${path.basename(out)}\n`
    : `\n  === ${failures} CHECK(S) FAILED ===  evidence: ${path.basename(out)}\n`);
  if (failures) process.exit(1);
}

main().catch((e) => { console.error(`\n  dryrun-lifecycle failed: ${e.message}\n`); process.exit(1); });
