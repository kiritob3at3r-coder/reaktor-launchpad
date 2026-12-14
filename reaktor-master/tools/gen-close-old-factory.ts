import { ethers } from "ethers";
import * as fs from "fs";
import * as path from "path";

/**
 * GENERATE THE SAFE BATCHES THAT CLOSE THE v1.0.0 FACTORY.  (REDEPLOY step 7)
 *
 *   npx ts-node tools/gen-close-old-factory.ts
 *
 * Writes `deployments/archive/v1.0.0/close-old-factory.json`: two Safe
 * Transaction Builder batches that raise the OLD factory's creation fee to
 * 100 ETH, which closes it to new launches.
 *
 * WHY A FEE AND NOT A PAUSE. The factory has no pause, and adding one would
 * mean an upgrade — a new implementation, a storage-layout check, and a second
 * 48-hour proposal — to retire a contract we are walking away from. The
 * creation fee is already owner-settable through the timelock, it is enforced
 * on the one function that matters (`createToken` reverts with
 * `InsufficientCreationFee` when `msg.value < fee + initialBuyETH`), and it
 * touches nothing else: every token already launched keeps trading, every
 * curve keeps quoting, every vault keeps paying, and graduation still works.
 * 100 ETH is not a price anyone pays by accident and not a number that needs
 * explaining.
 *
 * NOTHING HERE IS SENT, AND NOTHING HERE CAN BE SENT BY THIS SCRIPT. It emits
 * JSON. The Safe owners import it, and the timelock makes them wait 48 hours
 * in between.
 *
 * Offline: no RPC, no key, no network.
 */

const OLD_TIMELOCK = "0xe3F8549d973Af3871CA24fE0965e46a45D8C6af6";
const OLD_FACTORY  = "0x82845cD7b831254222F713794D4D955068D73cf5";
const OWNER_SAFE   = "0x1104D42AeCFbc518AB94136069F4f5E2C5D9f492";
const CHAIN_ID     = 4663;
const MIN_DELAY    = 172_800;                      // 48h, read back on the fork
const NEW_FEE      = ethers.parseEther("100");

/**
 * A DETERMINISTIC SALT, DERIVED FROM WHAT THIS OPERATION IS.
 *
 * `schedule` and `execute` must be given the identical (target, value, data,
 * predecessor, salt) tuple — the timelock hashes them into the operation id,
 * so a salt that differed between the two batches would make the execute
 * revert 48 hours later with `TimelockUnexpectedOperationState`, which is the
 * worst possible moment to discover a typo. Deriving it means the two batches
 * below cannot disagree, and that re-running this script reproduces exactly
 * the same calldata.
 */
const SALT = ethers.id("reaktor.v1.0.0.close-old-factory.creationFee=100ETH");

const factory = new ethers.Interface(["function setCreationFee(uint256 next)"]);
const timelock = new ethers.Interface([
  "function schedule(address target, uint256 value, bytes data, bytes32 predecessor, bytes32 salt, uint256 delay)",
  "function execute(address target, uint256 value, bytes payload, bytes32 predecessor, bytes32 salt)",
]);

const innerCall = factory.encodeFunctionData("setCreationFee", [NEW_FEE]);
const PREDECESSOR = ethers.ZeroHash;

const scheduleData = timelock.encodeFunctionData("schedule", [
  OLD_FACTORY, 0n, innerCall, PREDECESSOR, SALT, MIN_DELAY,
]);
const executeData = timelock.encodeFunctionData("execute", [
  OLD_FACTORY, 0n, innerCall, PREDECESSOR, SALT,
]);

/** The operation id the timelock will compute, so it can be checked on chain. */
const operationId = ethers.keccak256(
  ethers.AbiCoder.defaultAbiCoder().encode(
    ["address", "uint256", "bytes", "bytes32", "bytes32"],
    [OLD_FACTORY, 0n, innerCall, PREDECESSOR, SALT]
  )
);

/** One Safe Transaction Builder batch. Imports as-is. */
function batch(name: string, description: string, data: string) {
  return {
    version: "1.0",
    chainId: String(CHAIN_ID),
    createdAt: 0,
    meta: {
      name,
      description,
      txBuilderVersion: "1.16.5",
      createdFromSafeAddress: OWNER_SAFE,
      createdFromOwnerAddress: "",
    },
    transactions: [
      {
        to: OLD_TIMELOCK,
        value: "0",
        data,
        contractMethod: null,
        contractInputsValues: null,
      },
    ],
  };
}

const out = {
  what: "Close the v1.0.0 Reaktor factory to new launches by raising its creation fee to 100 ETH.",
  status: "PREPARED, NOT SENT. Proven on a fork of chain 4663; see test/redeploy-close-old-factory.test.ts.",
  chainId: CHAIN_ID,
  version: "v1.0.0",

  contracts: {
    oldFactory: OLD_FACTORY,
    oldTimelock: OLD_TIMELOCK,
    ownerSafe: OWNER_SAFE,
  },

  operation: {
    target: OLD_FACTORY,
    value: "0",
    call: "setCreationFee(100000000000000000000)",
    calldata: innerCall,
    predecessor: PREDECESSOR,
    salt: SALT,
    saltPreimage: "reaktor.v1.0.0.close-old-factory.creationFee=100ETH",
    delaySeconds: MIN_DELAY,
    operationId,
    newCreationFeeWei: NEW_FEE.toString(),
    newCreationFeeEth: "100",
  },

  howToUse: [
    "Each entry under `batches` is a COMPLETE Safe Transaction Builder payload. Save it to",
    "its own .json file and import that file — do not import this wrapper.",
    "",
    `1. Open Safe{Wallet} as ${OWNER_SAFE} on chain ${CHAIN_ID}, Apps -> Transaction Builder.`,
    "2. Import `batches.schedule`. Collect 2 of 3 signatures and execute it.",
    `3. WAIT ${MIN_DELAY} SECONDS (48 hours). The timelock will revert before that.`,
    "4. Import `batches.executeAfter48h`. Collect 2 of 3 signatures and execute it.",
    "5. Confirm: ReaktorFactory.creationFeeWei() reads 100000000000000000000.",
    "",
    "Both batches must carry the IDENTICAL target/value/data/predecessor/salt — the",
    "timelock hashes them into the operation id above. They are generated from one",
    "source here so they cannot drift; regenerate with tools/gen-close-old-factory.ts",
    "rather than hand-editing either one.",
  ],

  effect: [
    "createToken reverts with InsufficientCreationFee unless msg.value >= 100 ETH + the initial buy.",
    "NOTHING ELSE CHANGES. Tokens already launched keep trading on their curves,",
    "vaults keep accruing and paying, graduation still works, and the locker keeps",
    "its positions. This closes the front door; it does not touch the building.",
  ],

  reversible: "Yes — the same schedule/execute pair with any other amount. The fee is owner-settable and this is not a one-way door.",

  batches: {
    schedule: batch(
      "Reaktor v1.0.0 — schedule: close the old factory (creation fee -> 100 ETH)",
      `Schedules setCreationFee(100 ETH) on the retired v1.0.0 factory ${OLD_FACTORY} ` +
      `through its timelock ${OLD_TIMELOCK}. Executable after ${MIN_DELAY}s.`,
      scheduleData
    ),
    executeAfter48h: batch(
      "Reaktor v1.0.0 — execute (AFTER 48h): close the old factory",
      `Executes the scheduled setCreationFee(100 ETH). Operation id ${operationId}. ` +
      `Reverts unless the 48-hour delay has elapsed.`,
      executeData
    ),
  },
};

const dest = path.join(__dirname, "..", "deployments", "archive", "v1.0.0", "close-old-factory.json");
fs.writeFileSync(dest, JSON.stringify(out, null, 2) + "\n");

console.log(`\n  wrote ${path.relative(path.join(__dirname, ".."), dest)}\n`);
console.log(`  old factory   ${OLD_FACTORY}`);
console.log(`  old timelock  ${OLD_TIMELOCK}`);
console.log(`  owner Safe    ${OWNER_SAFE}`);
console.log(`  new fee       ${ethers.formatEther(NEW_FEE)} ETH (${NEW_FEE} wei)`);
console.log(`  delay         ${MIN_DELAY}s`);
console.log(`  salt          ${SALT}`);
console.log(`  operation id  ${operationId}`);
console.log(`\n  inner  setCreationFee  ${innerCall}`);
console.log(`  schedule  ${scheduleData.slice(0, 74)}…`);
console.log(`  execute   ${executeData.slice(0, 74)}…`);
console.log(`\n  NOTHING HAS BEEN SENT.\n`);
