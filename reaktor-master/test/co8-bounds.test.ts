import { expect } from "chai";
import hre from "hardhat";
import { ethers } from "ethers";
import {
  readFactoryBounds, checkInitArgs, FactoryBounds, InitArgs,
} from "../scripts/lib/bounds";

/**
 * CO8 §4.2 operator addition — THE BOUNDS PROOF.
 *
 * Phase 4 proved these three cases by hand. The Phase 4 amendment moved the
 * bounds from a regex over `ReaktorFactory.sol` to the compiled bytecode, so
 * the proof is now a test: a hand-run proof proves the code that existed on the
 * day it was run, and this one has already been rewritten once.
 *
 * What is under test is NOT the contract's arithmetic (that is covered by
 * co5-remediation and fuzz). It is the preflight guard: that the numbers come
 * from the bytes being deployed, and that the three anchors the order names
 * land the way the order says they must.
 */
describe("CO8 §4.2 — initialize() bounds, read from compiled bytecode", () => {
  const PLACEHOLDER = "0x" + "11".repeat(20);
  const WALLET = "0x00000000000000000000000000000000000000A1";
  const DEPLOYER = "0x00000000000000000000000000000000000000D1";
  const FEE = 530_000_000_000_000n;

  /** Mainnet's calibrated pair, as deploy-mainnet.ts holds them. */
  const V_ETH = ethers.parseEther("1.603876603876603877");
  const V_TOKENS = ethers.parseUnits("1070270270.27027027027027027", 18);

  const argsFor = (anchor: bigint): InitArgs => ({
    owner: DEPLOYER, platformWallet: WALLET, creationFeeWei: FEE,
    tokenImplementation: PLACEHOLDER, positionNFTImplementation: PLACEHOLDER,
    curveBeacon: PLACEHOLDER, vaultBeacon: PLACEHOLDER,
    virtualEth: V_ETH, virtualTokens: V_TOKENS, graduationMcapEth: anchor,
  });

  const labelled = (rows: { ok: boolean; label: string; detail: string }[], needle: string) => {
    const r = rows.find((x) => x.label.includes(needle));
    expect(r, `no check labelled "${needle}" — the preflight table changed shape`).to.exist;
    return r!;
  };

  let bounds: FactoryBounds;

  before(async () => {
    // One probe, reused: it deploys the implementation to its own in-process
    // EVM, so there is no reason to pay for it per test.
    bounds = await readFactoryBounds(hre, argsFor(ethers.parseEther("0.1")));
  });

  // ---------------------------------------------------- provenance

  it("reads every bound constant from the bytecode, not the source text", () => {
    expect(bounds.sourceParsed, "a constant fell back to the source parser").to.deep.equal([]);
    expect(bounds.source).to.contain("compiled bytecode");
    expect(bounds.source).to.contain("4/4 constants read via their getters");
  });

  it("agrees with the frozen contract's own figures", () => {
    expect(bounds.minGradMcapEth).to.equal(ethers.parseEther("0.1"));
    expect(bounds.maxGradMcapEth).to.equal(ethers.parseEther("10000"));
    expect(bounds.minVHalfMultiple).to.equal(1n);
    expect(bounds.maxVHalfMultiple).to.equal(1000n);
  });

  /**
   * The probe must never touch a real chain. `FORK=true` is set for the whole
   * Phase 6 campaign, and a forking provider reaches the production RPC on its
   * first state access — so "it was fine when I ran it" is not the property.
   */
  it("runs on the in-process chain even when FORK is set", async () => {
    const prev = process.env.FORK;
    process.env.FORK = "true";
    try {
      const b = await readFactoryBounds(hre);
      expect(b.minGradMcapEth).to.equal(ethers.parseEther("0.1"));
    } finally {
      if (prev === undefined) delete process.env.FORK; else process.env.FORK = prev;
    }
  });

  /**
   * THE PROBE'S NETWORK MUST IDENTIFY ITSELF AS 31337, not merely be offline.
   *
   * The forked config declares `chainId: 4663` so the fork can impersonate
   * Robinhood. Carrying that into the probe gave it a network that claimed to
   * be the production chain, and the probe's own guard — correctly — refused
   * to run against it. Every Phase 6 fork run died in preflight on exactly
   * that. The fix was to reset the chain id rather than relax the guard, so
   * this pins the chain id the probe runs on.
   */
  it("forces the probe's own chain id to 31337 regardless of the fork config", async () => {
    const forked = {
      ...hre,
      config: {
        ...hre.config,
        networks: {
          ...hre.config.networks,
          hardhat: {
            ...hre.config.networks.hardhat,
            chainId: 4663,
            forking: { url: "http://127.0.0.1:1/never-reached", enabled: true },
          },
        },
      },
    };
    const b = await readFactoryBounds(forked, argsFor(ethers.parseEther("0.1")));
    expect(b.minGradMcapEth).to.equal(ethers.parseEther("0.1"));
    expect(b.initWrote!.vHalfMultiple).to.equal(20n);
  });

  // ------------------------------------------- the three cases the order names

  it("0.011 ETH FAILS the floor — the order's original dry-run figure", () => {
    const anchor = ethers.parseEther("0.011");
    const rows = checkInitArgs(argsFor(anchor), "dryrun", bounds);
    const r = labelled(rows, "anchor within [MIN,MAX]");
    expect(r.ok, "0.011 ETH was accepted — the floor is not being enforced").to.equal(false);
    expect(r.detail).to.contain("0.011");
    expect(anchor).to.be.lessThan(bounds.minGradMcapEth);
  });

  it("0.1 ETH PASSES — the operator ruling, which is the floor exactly", () => {
    const rows = checkInitArgs(argsFor(ethers.parseEther("0.1")), "dryrun", bounds);
    expect(labelled(rows, "anchor within [MIN,MAX]").ok).to.equal(true);
    expect(rows.filter((r) => !r.ok), "a dryrun check failed at the ruled anchor").to.deep.equal([]);
  });

  it("mainnet passes only at EXACTLY 23.5 ETH", () => {
    const ok = checkInitArgs(argsFor(ethers.parseEther("23.5")), "mainnet", bounds);
    expect(labelled(ok, "EXACTLY 23.5").ok).to.equal(true);
    expect(labelled(ok, "anchor within [MIN,MAX]").ok).to.equal(true);

    // In range, and still refused — the range is not the production rule.
    for (const near of ["20", "23.4", "23.6", "100"]) {
      const rows = checkInitArgs(argsFor(ethers.parseEther(near)), "mainnet", bounds);
      expect(labelled(rows, "anchor within [MIN,MAX]").ok, `${near} should be in range`).to.equal(true);
      expect(labelled(rows, "EXACTLY 23.5").ok, `${near} ETH was accepted as production`).to.equal(false);
    }

    // And the dryrun anchor is refused on mainnet for both reasons at once.
    const dry = checkInitArgs(argsFor(ethers.parseEther("0.1")), "mainnet", bounds);
    expect(labelled(dry, "EXACTLY 23.5").ok).to.equal(false);
  });

  it("the ceiling is enforced too", () => {
    const rows = checkInitArgs(argsFor(ethers.parseEther("10001")), "dryrun", bounds);
    expect(labelled(rows, "anchor within [MIN,MAX]").ok).to.equal(false);
  });

  // ---------------------------------------------------- the dry fire

  it("dry-fires initialize() and reads back exactly what was configured", () => {
    expect(bounds.initWrote, `dry fire did not run: ${bounds.dryFireSkipped}`).to.exist;
    const w = bounds.initWrote!;
    expect(w.graduationMcapEth).to.equal(ethers.parseEther("0.1"));
    expect(w.virtualEth).to.equal(V_ETH);
    expect(w.virtualTokens).to.equal(V_TOKENS);
    expect(w.creationFeeWei).to.equal(FEE);
    expect(w.platformWallet.toLowerCase()).to.equal(WALLET.toLowerCase());
    expect(w.owner.toLowerCase()).to.equal(DEPLOYER.toLowerCase());

    const rows = checkInitArgs(argsFor(ethers.parseEther("0.1")), "dryrun", bounds);
    expect(labelled(rows, "dry fire stores exactly").ok).to.equal(true);
  });

  /**
   * `vHalfMultiple = 20` is a literal inside `initialize()` that no argument
   * controls, bounded only by `setVHalfMultiple`. Reading it back is the only
   * way the preflight can see it at all.
   */
  it("checks the vHalfMultiple literal initialize() writes against its setter's range", () => {
    const w = bounds.initWrote!;
    expect(w.vHalfMultiple).to.equal(20n);
    const rows = checkInitArgs(argsFor(ethers.parseEther("0.1")), "dryrun", bounds);
    expect(labelled(rows, "vHalfMultiple written by initialize()").ok).to.equal(true);
  });

  /**
   * THE ASYMMETRY, DEMONSTRATED RATHER THAN ASSERTED.
   *
   * This is why the guard exists: `initialize()` accepts 0.011 ETH without
   * complaint and stores it, producing a live factory whose own
   * `setCurveParams` could never reproduce the value it holds. The script-side
   * check is the only thing standing between that and a deploy.
   */
  it("proves initialize() itself accepts an anchor setCurveParams would reject", async () => {
    const belowFloor = ethers.parseEther("0.011");
    const b = await readFactoryBounds(hre, argsFor(belowFloor));

    expect(b.initWrote!.graduationMcapEth,
      "initialize() refused 0.011 — the asymmetry is gone and this guard can be reconsidered"
    ).to.equal(belowFloor);

    expect(labelled(checkInitArgs(argsFor(belowFloor), "dryrun", b), "anchor within [MIN,MAX]").ok)
      .to.equal(false);
  });

  // ---------------------------------------------------- the other arguments

  it("rejects zero reserves, which setCurveParams would revert on", () => {
    for (const k of ["virtualEth", "virtualTokens"] as const) {
      const a = { ...argsFor(ethers.parseEther("0.1")), [k]: 0n };
      expect(labelled(checkInitArgs(a, "dryrun", bounds), `${k} non-zero`).ok).to.equal(false);
    }
  });

  it("rejects a zero platform wallet, which initialize() would revert on", () => {
    const a = { ...argsFor(ethers.parseEther("0.1")), platformWallet: ethers.ZeroAddress };
    expect(labelled(checkInitArgs(a, "dryrun", bounds), "platformWallet set").ok).to.equal(false);
  });

  it("sanity-rails the creation fee, which has no on-chain bound at all", () => {
    for (const fee of [0n, ethers.parseEther("10")]) {
      const a = { ...argsFor(ethers.parseEther("0.1")), creationFeeWei: fee };
      const r = labelled(checkInitArgs(a, "dryrun", bounds), "creation fee is sane");
      expect(r.ok).to.equal(false);
      expect(r.detail).to.contain("script-side sanity rail");
    }
  });
});
