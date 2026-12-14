import { ethers } from "ethers";
import * as fs from "fs";
import * as path from "path";

/**
 * Read the factory's own parameter bounds FROM THE COMPILED BYTECODE, and
 * assert every `initialize()` argument against them.
 * (operator addition to CO8 §4.2, amended 2026-10-09.)
 *
 * WHY THIS EXISTS — AN ASYMMETRY IN THE FROZEN CONTRACT
 * ----------------------------------------------------
 * `ReaktorFactory.setCurveParams` (`:450`) enforces
 * `MIN_GRAD_MCAP_ETH <= gradMcapEth <= MAX_GRAD_MCAP_ETH` and rejects zero
 * reserves. **`initialize()` (`:158-187`) enforces none of that** — it checks
 * only for zero addresses.
 *
 * So a deploy can write an anchor the contract's own setter would refuse, and
 * the result is a live deployment holding an out-of-bounds parameter that can
 * never be reproduced or restored. Phase 0.2 found exactly this: the order's
 * original dry-run figure of 0.011 ETH is 9.09x below the 0.1 ETH floor, and
 * `initialize()` would have accepted it silently.
 *
 * The contracts are frozen (ground rule 2), so the fix is script-side: apply
 * the setter's bounds to the constructor's arguments before deploying.
 *
 * WHY BYTECODE AND NOT SOURCE TEXT — THE PHASE 4 AMENDMENT
 * -------------------------------------------------------
 * The first version of this file parsed `contracts/ReaktorFactory.sol` with a
 * regex. That was the wrong artifact to read, for two independent reasons:
 *
 *   1. **Source text is not what gets deployed.** The deploy sends
 *      `artifacts/.../ReaktorFactory.json`. If the artifacts are stale with
 *      respect to the sources — a `.sol` edited after the last compile, a
 *      different solc settings hash, a `git checkout` that did not trigger a
 *      rebuild — the parser reports a floor that is in the file but not in the
 *      bytes going to mainnet. A guard that reads a different artifact from the
 *      one under test is a guard that can pass while the real value differs.
 *
 *   2. **A regex over Solidity is a parser that does not parse.** `0.1 ether`,
 *      `10_000 ether`, a commented-out duplicate, an inherited constant, a
 *      `constant` folded from an expression — each needs another rule. The
 *      compiler already did this job correctly.
 *
 * So the bounds now come from the compiled bytecode, read the only way
 * bytecode can be read: by executing it. The implementation is deployed to the
 * **in-process Hardhat network** and its public getters are called.
 *
 * NO RPC, NO REAL CHAIN. The probe builds its own in-process EVM with
 * `forking` deliberately stripped from the config, so it cannot reach the
 * network even when `FORK=true` is set in the environment (as it is during the
 * Phase 6 fork campaign). It runs at ~31337, spends nothing, and touches
 * nothing. `hre.network` — the real one, `robinhood` — is never used here.
 *
 * ONE CONSEQUENCE WORTH STATING: because the probe executes the bytecode, a
 * constant that is NOT exposed by a public getter cannot be read this way.
 * Contracts are frozen, so adding a getter is not an option (ground rule 2).
 * Such a constant keeps the source parser, on its own, and is listed in
 * `sourceParsed` so the report can name it. As of this writing that list is
 * empty: all four bound constants are `public constant` and all four are read
 * from bytecode.
 */

// --------------------------------------------------------------- the bounds

/**
 * Every constant that `initialize()` or `setCurveParams` bounds a value
 * against, with the getter that exposes it.
 *
 * MIN/MAX_GRAD_MCAP_ETH are `setCurveParams`' range (`:452`).
 * MIN/MAX_VHALF_MULTIPLE are `setVHalfMultiple`'s range (`:462`) and belong
 * here because `initialize()` **writes** `vHalfMultiple = 20` (`:186`) without
 * consulting them — the same asymmetry, one field over. The dry fire below
 * reads back what `initialize()` actually stored and checks it against these.
 */
const BOUND_CONSTANTS = [
  "MIN_GRAD_MCAP_ETH",
  "MAX_GRAD_MCAP_ETH",
  "MIN_VHALF_MULTIPLE",
  "MAX_VHALF_MULTIPLE",
] as const;

type BoundName = (typeof BOUND_CONSTANTS)[number];

export interface FactoryBounds {
  minGradMcapEth: bigint;
  maxGradMcapEth: bigint;
  minVHalfMultiple: bigint;
  maxVHalfMultiple: bigint;
  /** Human-readable provenance, printed by preflight. */
  source: string;
  /** Constants that had no public getter and fell back to the source parser. */
  sourceParsed: BoundName[];
  /** What `initialize()` actually stored, when the dry fire ran. */
  initWrote?: InitWritten;
  /** Why the dry fire did not run, when it did not. */
  dryFireSkipped?: string;
}

/** The state `initialize()` left behind, read back from the probe. */
export interface InitWritten {
  owner: string;
  platformWallet: string;
  creationFeeWei: bigint;
  virtualEth: bigint;
  virtualTokens: bigint;
  graduationMcapEth: bigint;
  vHalfMultiple: bigint;
}

// ------------------------------------------------- the source-text fallback

/** Parse a Solidity ether literal: `0.1 ether`, `10_000 ether`, `1e18`. */
function parseSolidityAmount(raw: string): bigint {
  const t = raw.trim().replace(/_/g, "");
  const m = /^([0-9]*\.?[0-9]+)\s*ether$/.exec(t);
  if (m) return ethers.parseEther(m[1]);
  if (/^[0-9]+$/.test(t)) return BigInt(t);
  throw new Error(`cannot parse Solidity amount: "${raw}"`);
}

const FACTORY_SOURCE = path.join(__dirname, "..", "..", "contracts", "ReaktorFactory.sol");

/**
 * The per-constant fallback, for a constant with no public getter.
 *
 * RETAINED ONLY FOR THAT CASE. It is not a general fallback and must not
 * become one: if the probe itself fails, that is an error to surface, not a
 * reason to quietly read a different artifact. See `readFactoryBounds`.
 */
function parseBoundFromSource(name: BoundName): bigint {
  const src = fs.readFileSync(FACTORY_SOURCE, "utf8");
  const m = new RegExp(`${name}\\s*=\\s*([^;]+);`).exec(src);
  if (!m) throw new Error(`${name} has no public getter AND is not parseable from ReaktorFactory.sol — the contract changed shape`);
  return parseSolidityAmount(m[1]);
}

// -------------------------------------------------------- the in-process EVM

interface Probe {
  provider: ethers.BrowserProvider;
  signer: ethers.Signer;
  close: () => Promise<void>;
}

/**
 * A private, in-process Hardhat network — no RPC, no real chain.
 *
 * `hre.network` is whatever the operator selected (`robinhood` for a real
 * deploy), so the probe cannot borrow it: deploying the implementation to
 * mainnet to read a constant off it would be absurd. Hardhat's own
 * `createProvider` builds a second, independent provider from the same config.
 *
 * `forking` IS STRIPPED. The Phase 6 campaign runs with `FORK=true`, which
 * puts a `forking` block on the `hardhat` network config — and a forking
 * provider calls the production RPC on its first state access. The probe must
 * be free of that unconditionally, not "when nobody set FORK", so the config
 * is copied and the key deleted before the provider is built.
 */
async function openProbe(hre: any): Promise<Probe> {
  const { createProvider } = await import("hardhat/internal/core/providers/construction");

  const config = {
    ...hre.config,
    networks: {
      ...hre.config.networks,
      hardhat: {
        ...hre.config.networks.hardhat,
        forking: undefined,
        chains: {},
        /**
         * BACK TO 31337, and this is not cosmetic.
         *
         * With `FORK=true` the config declares `chainId: 4663` so the forked
         * network impersonates Robinhood. Carrying that into the probe would
         * give it a network claiming to be chain 4663 — which is precisely the
         * thing the assertion below exists to refuse, and it duly refused:
         * every Phase 6 fork run died in preflight with "the in-process network
         * reported chain 4663, not 31337".
         *
         * The honest fix is not to loosen the assertion. It is to make the
         * statement true: this network IS an isolated in-process EVM, so it
         * should say so. Stripping `forking` without resetting `chainId` leaves
         * a chain that lies about its identity, which is a worse thing to have
         * lying around than a failing check.
         */
        chainId: 31337,
      },
    },
  };

  const raw: any = await createProvider(config as any, "hardhat", hre.artifacts);
  const provider = new ethers.BrowserProvider(raw);
  const signer = await provider.getSigner(0);

  // Belt and braces: if this is not the in-process chain, something replaced
  // the network under us and the probe must not proceed.
  const net = await provider.getNetwork();
  if (net.chainId !== 31337n) {
    await raw.close?.();
    throw new Error(
      `bounds probe refused: the in-process network reported chain ${net.chainId}, not 31337.\n` +
      `  This probe must never run against a real chain or a fork of one.`
    );
  }

  return { provider, signer, close: async () => { await raw.close?.(); } };
}

/** The ERC1967 proxy the upgrades plugin itself deploys, used for the dry fire. */
function erc1967ProxyArtifact(): { abi: any[]; bytecode: string } | null {
  const root = path.join(__dirname, "..", "..", "node_modules");
  const candidates = [
    path.join(root, "@openzeppelin/upgrades-core/artifacts/@openzeppelin/contracts-v5/proxy/ERC1967/ERC1967Proxy.sol/ERC1967Proxy.json"),
    path.join(root, "@openzeppelin/upgrades-core/artifacts/@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol/ERC1967Proxy.json"),
    path.join(root, "@openzeppelin/contracts/build/contracts/ERC1967Proxy.json"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) {
      const a = JSON.parse(fs.readFileSync(c, "utf8"));
      if (a.bytecode && a.bytecode !== "0x") return { abi: a.abi, bytecode: a.bytecode };
    }
  }
  return null;
}

// ---------------------------------------------------------------- the probe

/**
 * Deploy the compiled `ReaktorFactory` implementation in process, read its
 * bound constants off it, and — when `initArgs` are supplied — DRY-FIRE
 * `initialize()` behind a real ERC1967 proxy and read back what it stored.
 *
 * THE DRY FIRE IS THE POINT OF THE WHOLE EXERCISE. The asymmetry this file
 * exists for is that `initialize()` writes values its own setters would
 * reject. Checking the arguments we *intend* to pass catches a bad anchor;
 * executing `initialize()` with those arguments and reading the storage back
 * catches a bad anchor AND anything else the constructor does with them —
 * including the `vHalfMultiple = 20` literal, which no argument controls and
 * which no amount of argument-checking would ever see.
 *
 * The four implementation/beacon arguments are non-zero placeholders at
 * preflight time, because the real ones do not exist until step 1. That is
 * faithful for the purpose: `initialize()` stores them without inspection, and
 * only `owner_` and `platformWallet_` are zero-checked.
 */
export async function readFactoryBounds(hre: any, initArgs?: InitArgs): Promise<FactoryBounds> {
  const probe = await openProbe(hre);
  try {
    const art = await hre.artifacts.readArtifact("ReaktorFactory");
    const impl = await new ethers.ContractFactory(art.abi, art.bytecode, probe.signer).deploy();
    await impl.waitForDeployment();
    const implAddr = await impl.getAddress();
    const c = new ethers.Contract(implAddr, art.abi, probe.provider);

    const hasGetter = (n: string) =>
      art.abi.some((e: any) => e.type === "function" && e.name === n && (e.inputs ?? []).length === 0);

    const values: Record<string, bigint> = {};
    const sourceParsed: BoundName[] = [];
    for (const n of BOUND_CONSTANTS) {
      if (hasGetter(n)) {
        values[n] = await c[n]();
      } else {
        // No public getter, and the contracts are frozen — ground rule 2
        // forbids adding one. This constant, and only this constant, keeps the
        // source parser. It is named in the report.
        values[n] = parseBoundFromSource(n);
        sourceParsed.push(n);
      }
    }

    const fromBytecode = BOUND_CONSTANTS.length - sourceParsed.length;
    const bounds: FactoryBounds = {
      minGradMcapEth: values.MIN_GRAD_MCAP_ETH,
      maxGradMcapEth: values.MAX_GRAD_MCAP_ETH,
      minVHalfMultiple: values.MIN_VHALF_MULTIPLE,
      maxVHalfMultiple: values.MAX_VHALF_MULTIPLE,
      source:
        `compiled bytecode — ReaktorFactory implementation deployed in process at ${implAddr} ` +
        `(chain 31337, no RPC); ${fromBytecode}/${BOUND_CONSTANTS.length} constants read via their getters` +
        (sourceParsed.length ? `; source-parsed (no public getter): ${sourceParsed.join(", ")}` : ""),
      sourceParsed,
    };

    if (initArgs) {
      const proxyArt = erc1967ProxyArtifact();
      if (!proxyArt) {
        bounds.dryFireSkipped =
          "no ERC1967Proxy artifact found under node_modules — initialize() was checked by argument only";
      } else {
        const iface = new ethers.Interface(art.abi);
        const data = iface.encodeFunctionData("initialize", [
          initArgs.owner, initArgs.platformWallet, initArgs.creationFeeWei,
          initArgs.tokenImplementation, initArgs.positionNFTImplementation,
          initArgs.curveBeacon, initArgs.vaultBeacon,
          initArgs.virtualEth, initArgs.virtualTokens, initArgs.graduationMcapEth,
        ]);
        const proxy = await new ethers.ContractFactory(proxyArt.abi, proxyArt.bytecode, probe.signer)
          .deploy(implAddr, data);
        await proxy.waitForDeployment();
        const f = new ethers.Contract(await proxy.getAddress(), art.abi, probe.provider);
        bounds.initWrote = {
          owner: await f.owner(),
          platformWallet: await f.platformWallet(),
          creationFeeWei: await f.creationFeeWei(),
          virtualEth: await f.virtualEth(),
          virtualTokens: await f.virtualTokens(),
          graduationMcapEth: await f.graduationMcapEth(),
          vHalfMultiple: await f.vHalfMultiple(),
        };
      }
    }

    return bounds;
  } finally {
    await probe.close();
  }
}

// ------------------------------------------------------------- the assertions

export interface InitArgs {
  owner: string;
  platformWallet: string;
  creationFeeWei: bigint;
  tokenImplementation: string;
  positionNFTImplementation: string;
  curveBeacon: string;
  vaultBeacon: string;
  virtualEth: bigint;
  virtualTokens: bigint;
  graduationMcapEth: bigint;
}

export interface BoundsCheck { ok: boolean; label: string; detail: string }

/**
 * Every `initialize()` argument, checked against what `setCurveParams` would
 * accept — plus the stage rule that mainnet's anchor must be exactly 23.5 ETH,
 * plus the dry fire's read-back when it ran.
 */
export function checkInitArgs(
  a: Partial<InitArgs>,
  env: "dryrun" | "mainnet",
  b: FactoryBounds
): BoundsCheck[] {
  const out: BoundsCheck[] = [];
  const Z = ethers.ZeroAddress;
  const fmt = (v: bigint) => `${ethers.formatEther(v)} ETH`;

  // --- the anchor, against the contract's own range ------------------------
  const g = a.graduationMcapEth;
  if (g === undefined) {
    out.push({ ok: false, label: "anchor present", detail: "graduationMcapEth is unset" });
  } else {
    const inRange = g >= b.minGradMcapEth && g <= b.maxGradMcapEth;
    out.push({
      ok: inRange,
      label: "anchor within [MIN,MAX]",
      detail: `${fmt(g)} vs [${fmt(b.minGradMcapEth)}, ${fmt(b.maxGradMcapEth)}] from compiled bytecode`,
    });
    if (env === "mainnet") {
      const exact = g === ethers.parseEther("23.5");
      out.push({
        ok: exact,
        label: "mainnet anchor is EXACTLY 23.5 ETH",
        detail: exact ? "23.5 ETH" : `${fmt(g)} — production must be exactly 23.5 ether`,
      });
    }
  }

  // --- reserves: setCurveParams rejects zero, so initialize must too -------
  for (const [k, v] of [["virtualEth", a.virtualEth], ["virtualTokens", a.virtualTokens]] as const) {
    out.push({
      ok: v !== undefined && v > 0n,
      label: `${k} non-zero`,
      detail: v === undefined ? "unset" : v > 0n ? v.toString() : "ZERO — setCurveParams would revert ParamOutOfBounds",
    });
  }

  // --- addresses: initialize() only guards owner and platformWallet --------
  for (const k of ["owner", "platformWallet", "tokenImplementation",
                   "positionNFTImplementation", "curveBeacon", "vaultBeacon"] as const) {
    const v = a[k] as string | undefined;
    const ok = !!v && v !== Z && /^0x[0-9a-fA-F]{40}$/.test(v);
    out.push({
      ok,
      label: `${k} set`,
      detail: !v ? "unset" : v === Z ? "ZERO ADDRESS" : v,
    });
  }

  // --- creation fee: no on-chain bound at all, so sanity-bound it here ----
  //
  // `setCreationFee` has no range check, so there is nothing to mirror. A fee
  // of zero is legal and a fee of 10 ETH is legal. Both are almost certainly a
  // mistake, and a deploy is the wrong place to find out.
  const f = a.creationFeeWei;
  if (f === undefined) {
    out.push({ ok: false, label: "creation fee present", detail: "unset" });
  } else {
    const sane = f > 0n && f <= ethers.parseEther("0.1");
    out.push({
      ok: sane,
      label: "creation fee is sane (0 < fee <= 0.1 ETH)",
      detail: `${fmt(f)}${sane ? "" : " — no on-chain bound exists; this is a script-side sanity rail"}`,
    });
  }

  // --- what initialize() ACTUALLY wrote, from the in-process dry fire ------
  //
  // Everything above checks arguments. This checks RESULTS, which is strictly
  // more: `vHalfMultiple` is a literal inside `initialize()` that no argument
  // controls, and `setVHalfMultiple` bounds it to [MIN,MAX]. If a future
  // recompile ever moved that literal outside the band, nothing but a read-back
  // would notice.
  if (b.initWrote) {
    const w = b.initWrote;
    const same = (x: bigint | undefined, y: bigint) => x !== undefined && x === y;
    const sameAddr = (x: string | undefined, y: string) => !!x && x.toLowerCase() === y.toLowerCase();

    out.push({
      ok: sameAddr(a.owner, w.owner) && sameAddr(a.platformWallet, w.platformWallet)
          && same(a.creationFeeWei, w.creationFeeWei) && same(a.virtualEth, w.virtualEth)
          && same(a.virtualTokens, w.virtualTokens) && same(a.graduationMcapEth, w.graduationMcapEth),
      label: "initialize() dry fire stores exactly the configured values",
      detail: `anchor ${fmt(w.graduationMcapEth)}, vEth ${w.virtualEth}, fee ${fmt(w.creationFeeWei)}, wallet ${w.platformWallet}`,
    });

    const vOk = w.vHalfMultiple >= b.minVHalfMultiple && w.vHalfMultiple <= b.maxVHalfMultiple;
    out.push({
      ok: vOk,
      label: "vHalfMultiple written by initialize() is within [MIN,MAX]",
      detail: `${w.vHalfMultiple} vs [${b.minVHalfMultiple}, ${b.maxVHalfMultiple}]` +
              (vOk ? " — a literal in initialize(), bounded only by setVHalfMultiple" : " — OUT OF BOUNDS"),
    });
  } else if (b.dryFireSkipped) {
    out.push({ ok: true, label: "initialize() dry fire", detail: `skipped — ${b.dryFireSkipped}` });
  }

  return out;
}
