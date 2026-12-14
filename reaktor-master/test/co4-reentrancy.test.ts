import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import fs from "fs";
import path from "path";
import { deployCore, launchToken } from "./fixtures";

/**
 * CHANGE ORDER 04 §8 — adversarial reentrancy proof pass.
 *
 * NO NEW GUARDS ARE ADDED BY THIS WORK, and that is the point. The security
 * review already concluded that ReentrancyGuardTransient plus
 * checks-effects-interactions covers every path that moves ETH. A guard nobody
 * has attacked is a belief; these tests try to break in.
 *
 * THE ASSERTION IS ABOUT MONEY, NOT ABOUT REVERTS
 * -----------------------------------------------
 * "The attack reverted" is a weak result — an attacker who gets a second payout
 * and then reverts on the third has still stolen from the pool. So every test
 * below measures the same two things instead:
 *
 *   1. the attacker's ETH balance moved by AT MOST the single legitimate payout
 *   2. the vault is still solvent — it holds at least everything it owes
 *
 * Solvency is the invariant that actually matters. A vault that pays twice is
 * paying the second holder with the third holder's dividend, and the shortfall
 * only surfaces when the last claimant finds nothing there.
 */

/** The vault must always hold at least what it has promised. */
async function assertSolvent(vault: any, label: string) {
  const balance = await ethers.provider.getBalance(await vault.getAddress());
  const owed =
    (await vault.holderPool()) + (await vault.platformOwed()) + (await vault.creatorOwed());
  expect(balance, `${label}: vault holds less than it owes`).to.be.gte(owed);
}

describe("CO4 §8 — reentrancy, attacked rather than assumed", () => {
  async function setup() {
    const base = await loadFixture(deployCore);
    const mock = await (await ethers.getContractFactory("MockMigrator")).deploy();
    await base.factory.connect(base.owner).setPeriphery(
      await mock.getAddress(), ethers.ZeroAddress, ethers.ZeroAddress
    );
    const t = await launchToken(base.factory, base.alice, 2500n, 0n);
    return { ...base, ...t, mock };
  }

  /**
   * Give the attacker a real position and real accrued dividends.
   *
   * An attacker with nothing pending proves nothing: claim() would revert on
   * NothingToClaim before reaching a single line of the guarded path, and the
   * test would pass without ever touching the code it claims to test.
   */
  async function armedAttacker(f: any, Mode: number) {
    const A = await ethers.getContractFactory("ClaimReenterer");
    const atk = await A.deploy(
      await f.vault.getAddress(), await f.curve.getAddress(), await f.token.getAddress()
    );

    await f.bob.sendTransaction({ to: await atk.getAddress(), value: ethers.parseEther("2") });
    await atk.buyIn(ethers.parseEther("1"));

    // Someone else trades, so fees accrue and the attacker has a dividend.
    await f.curve.connect(f.carol).buy(0n, { value: ethers.parseEther("1") });
    expect(await f.vault.pendingOf(await atk.getAddress()), "attacker must have something to steal")
      .to.be.gt(0n);

    await atk.setMode(Mode);
    return atk;
  }

  const MODE = { None: 0, Claim: 1, Sell: 2, Buy: 3, SweepPlatform: 4, SweepCreator: 5 };

  it("claim -> claim: the re-entrant claim cannot produce a second payout", async () => {
    const f = await setup();
    const atk = await armedAttacker(f, MODE.Claim);
    const owed = await f.vault.pendingOf(await atk.getAddress());

    const before = await ethers.provider.getBalance(await atk.getAddress());
    await (await atk.startClaim()).wait();
    const gained = (await ethers.provider.getBalance(await atk.getAddress())) - before;

    expect(await atk.reentries(), "the attack must actually have run").to.be.gt(0n);
    expect(await atk.succeeded(), "no re-entrant claim may succeed").to.equal(0n);
    expect(gained, "paid exactly once").to.equal(owed);
    expect(await f.vault.pendingOf(await atk.getAddress())).to.equal(0n);
    await assertSolvent(f.vault, "claim->claim");
  });

  /**
   * ------------------------------------------------------------------------
   * FINDING — cross-CONTRACT reentry is possible, and is not a hole.
   * ------------------------------------------------------------------------
   * These two attacks SUCCEED in the sense that the inner call goes through.
   * ReentrancyGuardTransient is per-contract: holding the vault's latch says
   * nothing about the curve's, so a claim receiver really can call
   * curve.sell()/buy() from its receive().
   *
   * That is not a defect, and blocking it would be the wrong fix — a global
   * cross-contract latch would also block every honest contract that trades on
   * receiving ETH. What makes it safe is checks-effects-interactions: by the
   * time claim() sends anything, `pending` is already zero and `holderPool` is
   * already debited, so the re-entrant call observes a FINISHED claim. Nothing
   * is written after the interaction returns.
   *
   * CO4 §8 asked for "revert or exactly the single-entry outcome". This is the
   * second one, so the tests assert the outcome rather than the revert: one
   * dividend, a legitimately-priced trade, and a solvent vault.
   *
   * The first version of these two tests asserted `succeeded == 0` and failed.
   * The tests were wrong about what safety looks like here, not the contracts.
   */

  it("claim -> sell: the re-entrant sell is a NORMAL sell, and pays no second dividend", async () => {
    const f = await setup();
    const atk = await armedAttacker(f, MODE.Sell);
    await atk.approveCurve(ethers.MaxUint256);

    const owed = await f.vault.pendingOf(await atk.getAddress());
    const held = await f.token.balanceOf(await atk.getAddress());

    await (await atk.startClaim()).wait();

    expect(await atk.reentries(), "the attack must actually have run").to.be.gt(0n);
    expect(await atk.succeeded(), "cross-contract reentry is expected to go through").to.equal(1n);

    // The decisive properties. The dividend was paid ONCE and cannot be
    // re-claimed, and the sell moved the attacker's own tokens at the curve's
    // own price — which is simply a sell, whenever it happens to be called.
    expect(await f.vault.pendingOf(await atk.getAddress()), "no dividend left to claim again")
      .to.equal(0n);
    expect(await f.token.balanceOf(await atk.getAddress()), "the tokens really were sold")
      .to.equal(0n);
    expect(owed).to.be.gt(0n);
    expect(held).to.be.gt(0n);
    await assertSolvent(f.vault, "claim->sell");
  });

  it("...and the seller cannot earn from the fee their own re-entrant sell generates", async () => {
    const f = await setup();
    const atk = await armedAttacker(f, MODE.Sell);
    await atk.approveCurve(ethers.MaxUint256);

    await (await atk.startClaim()).wait();

    /**
     * The ordering inside sell() is what makes this true, and it is subtle
     * enough to be worth pinning: the token transferFrom fires the balance hook
     * — which exits the seller's position — BEFORE _routeFee runs. So the fee
     * from a sell is shared among the holders who REMAIN, never with the seller
     * who just left. Reversing those two lines would let a holder pay
     * themselves a slice of their own exit fee, once per re-entry.
     */
    expect(await f.vault.pendingOf(await atk.getAddress()))
      .to.equal(0n, "a seller must not accrue from their own exit fee");
    await assertSolvent(f.vault, "self-fee");
  });

  it("claim -> buy: reentry produces EXACTLY the sequential outcome, to the wei", async () => {
    /**
     * The strongest form of "the single-entry outcome": run the same two
     * actions twice — once with the buy re-entered from inside the claim, once
     * with it as an ordinary second transaction afterwards — and require the
     * attacker to end up in an identical position both times. If reentrancy
     * bought anything at all, the two runs would diverge.
     *
     * An earlier version of this test asserted the re-entrant buy left the
     * attacker with zero pending, and it failed: the buy routes a fee, the
     * attacker is still a holder, and holders receive a share of every fee
     * INCLUDING one they generated themselves. That is how the system works for
     * everybody, on every buy, reentrancy or not — which is exactly what this
     * comparison demonstrates rather than asserting a number nobody can check.
     */
    const spend = ethers.parseEther("0.01");

    async function run(reenter: boolean) {
      const f = await setup();
      const atk = await armedAttacker(f, reenter ? MODE.Buy : MODE.None);
      const owed = await f.vault.pendingOf(await atk.getAddress());
      const before = await ethers.provider.getBalance(await atk.getAddress());

      await (await atk.startClaim()).wait();
      if (!reenter) await (await atk.buyIn(spend)).wait();

      return {
        owed,
        net: (await ethers.provider.getBalance(await atk.getAddress())) - before,
        tokens: await f.token.balanceOf(await atk.getAddress()),
        pending: await f.vault.pendingOf(await atk.getAddress()),
        reentries: await atk.reentries(),
        succeeded: await atk.succeeded(),
        vault: f.vault,
      };
    }

    const inner = await run(true);
    const outer = await run(false);

    // The attack really happened, and really went through — cross-contract
    // reentry is not blocked, and does not need to be.
    expect(inner.reentries).to.be.gt(0n);
    expect(inner.succeeded).to.equal(1n);
    expect(outer.reentries).to.equal(0n);

    expect(inner.net, "identical ETH outcome").to.equal(outer.net);
    expect(inner.tokens, "identical token outcome").to.equal(outer.tokens);
    expect(inner.pending, "identical accrual").to.equal(outer.pending);

    // And the dividend itself was paid once: net is the dividend minus what
    // they spent buying, with nothing extra.
    expect(inner.net).to.equal(inner.owed - spend);
    await assertSolvent(inner.vault, "claim->buy (reentrant)");
    await assertSolvent(outer.vault, "claim->buy (sequential)");
  });

  it("claim -> sweepPlatform / sweepCreator: the sweeps are guarded on the same latch", async () => {
    for (const mode of [MODE.SweepPlatform, MODE.SweepCreator]) {
      const f = await setup();
      const atk = await armedAttacker(f, mode);
      const platformBefore = await f.vault.platformOwed();
      const creatorBefore = await f.vault.creatorOwed();

      await (await atk.startClaim()).wait();

      expect(await atk.reentries()).to.be.gt(0n);
      expect(await atk.succeeded(), `mode ${mode} must not sweep from inside a claim`).to.equal(0n);
      expect(await f.vault.platformOwed()).to.equal(platformBefore);
      expect(await f.vault.creatorOwed()).to.equal(creatorBefore);
      await assertSolvent(f.vault, `claim->sweep ${mode}`);
    }
  });

  it("sell -> sell: a seller re-entering during the curve's ETH send gets nothing extra", async () => {
    const f = await setup();
    const A = await ethers.getContractFactory("SellReenterer");
    const atk = await A.deploy(await f.curve.getAddress(), await f.token.getAddress());

    await atk.buyIn({ value: ethers.parseEther("1") });
    const held = await f.token.balanceOf(await atk.getAddress());
    expect(held).to.be.gt(0n);

    await atk.arm(true);
    const curveEthBefore = await ethers.provider.getBalance(await f.curve.getAddress());
    const atkBefore = await ethers.provider.getBalance(await atk.getAddress());

    // Sell HALF, so a successful re-entrant sell of the remainder would be
    // visible as both extra ETH and a second token movement.
    await (await atk.sell(held / 2n)).wait();

    expect(await atk.reentries(), "the re-entrant sell must have been attempted").to.be.gt(0n);
    expect(await atk.succeeded(), "no re-entrant sell may succeed").to.equal(0n);
    expect(await f.token.balanceOf(await atk.getAddress()), "the second half is still held")
      .to.equal(held - held / 2n);

    const drained = curveEthBefore - (await ethers.provider.getBalance(await f.curve.getAddress()));
    const gained = (await ethers.provider.getBalance(await atk.getAddress())) - atkBefore;
    // Everything that left the curve, minus the fee, is what the attacker got.
    // If a second sell had landed, the curve would be down by more than one.
    expect(gained).to.be.lte(drained);
    expect(await f.curve.tokensSold()).to.be.gt(0n);
    await assertSolvent(f.vault, "sell->sell");
  });

  it("migrate -> migrate: re-entering mid-graduation cannot hand over the LP twice", async () => {
    const base = await loadFixture(deployCore);
    const attacker = await (await ethers.getContractFactory("MigrateReenterer")).deploy();
    await base.factory.connect(base.owner).setPeriphery(
      await attacker.getAddress(), ethers.ZeroAddress, ethers.ZeroAddress
    );
    const t = await launchToken(base.factory, base.alice, 2500n, 0n);
    await attacker.setCurve(await t.curve.getAddress());
    await attacker.arm(true);

    await t.curve.connect(base.bob).buy(0n, { value: ethers.parseEther("3") });
    await (await t.curve.connect(base.bob).buy(0n, {
      value: ethers.parseEther("3"), gasLimit: 3_000_000,
    })).wait();

    expect(await attacker.reentries(), "the re-entrant migrate must have been attempted")
      .to.be.gt(0n);
    expect(await attacker.succeeded(), "migrate() must refuse a re-entrant call").to.equal(0n);

    /**
     * The decisive check. The curve holds exactly 200M tokens for the LP; a
     * second successful handover would move more than that, or would leave the
     * curve's accounting claiming it still has a raise it has already sent.
     */
    expect(await t.token.balanceOf(await attacker.getAddress()))
      .to.be.lte(ethers.parseUnits("200000000", 18));
    expect(await ethers.provider.getBalance(await t.curve.getAddress()))
      .to.be.gte(await t.curve.ethRaised());
  });

  it("transfer hook: reaching vault accounting from inside a claim changes nothing", async () => {
    const f = await setup();
    const A = await ethers.getContractFactory("HookReenterer");
    const atk = await A.deploy(
      await f.vault.getAddress(), await f.curve.getAddress(),
      await f.token.getAddress(), f.dave.address
    );

    await f.bob.sendTransaction({ to: await atk.getAddress(), value: ethers.parseEther("2") });
    await atk.buyIn({ value: ethers.parseEther("1") });
    await f.curve.connect(f.carol).buy(0n, { value: ethers.parseEther("1") });

    const owed = await f.vault.pendingOf(await atk.getAddress());
    expect(owed).to.be.gt(0n);

    await atk.arm(true);
    const before = await ethers.provider.getBalance(await atk.getAddress());
    await (await atk.startClaim()).wait();

    expect(await atk.reentries(), "the hook attack must have been attempted").to.be.gt(0n);
    expect((await ethers.provider.getBalance(await atk.getAddress())) - before).to.equal(owed);
    expect(await f.vault.pendingOf(await atk.getAddress())).to.equal(0n);

    /**
     * Whether the transfer itself went through is NOT the assertion. A token
     * transfer during a claim is not inherently an exploit — moving tokens is
     * what the hook is for. What must hold is that it produced no second
     * payout and left the vault solvent, which is what is checked.
     */
    await assertSolvent(f.vault, "hook reentry");
  });

  it("a reverted attack indexes NOTHING — no phantom events survive", async () => {
    const f = await setup();
    const atk = await armedAttacker(f, MODE.Claim);

    const rc = await (await atk.startClaim()).wait();

    /**
     * The inner claim reverted inside a try/catch, so the transaction as a
     * whole succeeded. Any Claimed event the failed inner call had emitted
     * would be rolled back with its frame — but "would be" is exactly the kind
     * of thing worth checking, because the indexer trusts logs completely and
     * a duplicate Claimed would double-count a payout that never happened.
     */
    const claims = rc!.logs
      .map((l: any) => { try { return f.vault.interface.parseLog(l); } catch { return null; } })
      .filter((e: any) => e && e.name === "Claimed");
    expect(claims.length, "exactly one Claimed event reaches the indexer").to.equal(1);
  });
});

/**
 * THE STATIC CHECK — CO4 §8's build-time half.
 *
 * The tests above prove today's functions are safe. This proves TOMORROW'S is:
 * it enumerates every external/public function in the vault and curve that
 * sends ETH or mutates vault accounting, and fails if one appears without a
 * guard and without being on the reviewed exemption list.
 *
 * It reads the source rather than the ABI on purpose — the property being
 * checked ("carries nonReentrant") is a source-level fact that no artifact
 * records. It is a lint, not a proof: it cannot tell a genuinely CEI-safe
 * function from an unsafe one. What it CAN do is make adding an unguarded
 * money-moving function a deliberate act that edits this list, rather than an
 * oversight that ships.
 */
describe("CO4 §8 — no unguarded money-moving function can be added silently", () => {
  /**
   * Functions that move value or vault state WITHOUT nonReentrant, each with
   * the reason it is safe. Anything not on this list must carry the guard.
   */
  const REVIEWED_EXEMPT: Record<string, string> = {
    "ReaktorVault.routeFee":
      "callable only by the curve/hook/migrator (_isAuthorisedSource); takes ETH in, sends none out",
    "ReaktorVault.routePlatformFee":
      "same authorised-source restriction; inbound only",
    "ReaktorVault.onBalanceChange":
      "token-only hook; mutates accounting but moves no ETH, and the token has no reentrant path into it",
    "ReaktorVault.lowerCreatorFee":
      "creator-only, one-way ratchet, moves no ETH",
    "ReaktorCurve.buyFor":
      "factory-only, and carries nonReentrant anyway",
  };

  /**
   * The scanner, as a pure function over source text, so it can be pointed at a
   * deliberately-broken sample and PROVED to fail. A lint that has never been
   * seen to reject anything is indistinguishable from one that always passes.
   */
  function unguarded(src: string, unit: string, exempt: Record<string, string>): string[] {
    const out: string[] = [];
    // Non-backtracking: one bounded character class, not a nested star. The
    // first draft used (?:[\w:.\[\]]+\s*)* which made this take 58 seconds on
    // two files — catastrophic backtracking, not slow I/O.
    const re = /function\s+(\w+)\s*\([^)]*\)([^{;]*)\{/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(src))) {
      const [, fn, modifiers] = m;
      if (!/\b(external|public)\b/.test(modifiers)) continue;
      if (/\bview\b|\bpure\b/.test(modifiers)) continue;

      const bodyStart = m.index + m[0].length;
      const next = src.indexOf("\n    function ", bodyStart);
      const body = src.slice(bodyStart, next === -1 ? src.length : next);

      const movesEth = /_send\(|\.call\{\s*value|\{\s*value:/.test(body);
      const mutatesAccounting =
        /holderPool\s*[-+]?=|platformOwed\s*[-+]?=|creatorOwed\s*[-+]?=|\.pending\s*=/.test(body);
      if (!movesEth && !mutatesAccounting) continue;
      if (/\bnonReentrant\b/.test(modifiers)) continue;
      if (`${unit}.${fn}` in exempt) continue;

      out.push(
        `${unit}.${fn} moves value or vault accounting without nonReentrant and is not on the reviewed list`
      );
    }
    return out;
  }

  it("the check REJECTS a newly-added unguarded payout — it is not vacuous", () => {
    const hostile = `
    function stealth() external returns (uint256 amount) {
        amount = holderPool;
        holderPool = 0;
        _send(msg.sender, amount);
    }
`;
    expect(unguarded(hostile, "ReaktorVault", REVIEWED_EXEMPT)).to.have.lengthOf(1);

    // The same function WITH the guard passes, so the check keys on the guard
    // and not on something incidental about the text.
    expect(
      unguarded(hostile.replace("external returns", "external nonReentrant returns"),
                "ReaktorVault", REVIEWED_EXEMPT)
    ).to.deep.equal([]);

    // A view function that reads the same state is not a finding.
    expect(unguarded(`
    function look() external view returns (uint256) { return holderPool; }
`, "ReaktorVault", REVIEWED_EXEMPT)).to.deep.equal([]);
  });

  it("every ETH-sending or vault-mutating external function is guarded or explicitly exempt", () => {
    const findings: string[] = [];
    for (const name of ["ReaktorVault", "ReaktorCurve"]) {
      const src = fs.readFileSync(
        path.join(__dirname, "..", "contracts", `${name}.sol`), "utf8"
      );
      findings.push(...unguarded(src, name, REVIEWED_EXEMPT));
    }
    expect(findings, findings.join("\n")).to.deep.equal([]);
  });

  it("the exemption list has no stale entries — every name still exists", () => {
    // An exemption for a function that has been renamed or deleted is worse
    // than none: it silently covers whatever takes that name next.
    for (const key of Object.keys(REVIEWED_EXEMPT)) {
      const [file, fn] = key.split(".");
      const src = fs.readFileSync(
        path.join(__dirname, "..", "contracts", `${file}.sol`), "utf8"
      );
      expect(src, `${key} is exempted but no longer exists`).to.match(
        new RegExp(`function\\s+${fn}\\s*\\(`)
      );
    }
  });
});
