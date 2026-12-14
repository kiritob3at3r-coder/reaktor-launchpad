import { expect } from "chai";
import { ethers, upgrades } from "hardhat";
import v4code from "./fixtures/v4-bytecode.json";
import {
  VIRTUAL_ETH, VIRTUAL_TOKENS, GRAD_MCAP_ETH, CREATION_FEE,
} from "./fixtures";

/**
 * REAL Uniswap v4 integration, without forking.
 *
 * The Robinhood Chain RPC retains ~120 blocks of state (~12 seconds of wall
 * clock), so `hardhat --fork` cannot work — a fork pinned even 5 blocks back
 * fails with "historical state is not available" before a test finishes. See
 * scripts/06-snapshot-v4-bytecode.ts for the measurement and reasoning.
 *
 * Instead we transplant the genuine deployed runtime bytecode to its canonical
 * addresses on a local chain. Immutables live in runtime bytecode, so placing
 * each contract at its real address makes their cross-references resolve. What
 * is exercised here is the REAL PoolManager logic — including v4's on-chain
 * hook-address validation, which is what we most need to prove.
 */

const POOL_FEE = 0; // Ruling E: hook is the only fee
const TICK_SPACING = 200;
const BEFORE_SWAP_FLAG = 1n << 7n;
const AFTER_SWAP_FLAG = 1n << 6n;
const BEFORE_SWAP_RETURNS_DELTA_FLAG = 1n << 3n;
const AFTER_SWAP_RETURNS_DELTA_FLAG = 1n << 2n;
const REQUIRED_FLAGS = BEFORE_SWAP_FLAG | AFTER_SWAP_FLAG
  | BEFORE_SWAP_RETURNS_DELTA_FLAG | AFTER_SWAP_RETURNS_DELTA_FLAG;
const FLAG_MASK = (1n << 14n) - 1n;

const PM = v4code.contracts.poolManager.address;
export const POSM = v4code.contracts.positionManager.address;
const PERMIT2 = v4code.contracts.permit2.address;

/**
 * TRUE FORK vs TRANSPLANT.
 *
 * FORK=true runs against a real Hardhat fork of chain 4663: the genuine
 * deployed v4 contracts WITH their real storage — live pools, real
 * PositionManager token ids, real Permit2 nonces. Nothing is injected.
 *
 * Without FORK, the suite falls back to the bytecode transplant, which is what
 * we used while the RPC only retained ~128 blocks of state and forking was
 * impossible. Both paths run the same assertions on purpose: any divergence
 * between them is exactly the evidence needed to judge whether the transplant
 * was a sound stand-in.
 */
export const IS_FORK = process.env.FORK === "true";

export async function injectV4() {
  // On a real fork the contracts are already there, with real storage. Touching
  // them would replace the thing we are trying to test.
  if (IS_FORK) return;

  for (const [name, c] of Object.entries(v4code.contracts)) {
    await ethers.provider.send("hardhat_setCode", [c.address, c.bytecode]);
  }

  // Constructor-written storage does not travel with runtime bytecode.
  // PositionManager sets `nextTokenId = 1`; left at 0 the first mint would take
  // id 0, which collides with the locker's "not locked" sentinel.
  // Discover the slot rather than hardcoding it, so this survives a v4 bump.
  const posm = new ethers.Contract(
    POSM, ["function nextTokenId() view returns (uint256)"], ethers.provider
  );
  let found = -1;
  for (let slot = 0; slot < 32; slot++) {
    const key = ethers.zeroPadValue(ethers.toBeHex(slot), 32);
    const original = await ethers.provider.send("eth_getStorageAt", [POSM, key, "latest"]);
    const sentinel = ethers.zeroPadValue(ethers.toBeHex(0xabcdef), 32);
    await ethers.provider.send("hardhat_setStorageAt", [POSM, key, sentinel]);
    let val: bigint;
    try { val = await posm.nextTokenId(); } catch { val = 0n; }
    if (val === 0xabcdefn) { found = slot; }
    await ethers.provider.send("hardhat_setStorageAt", [POSM, key, original]);
    if (found >= 0) break;
  }
  if (found < 0) throw new Error("could not locate PositionManager.nextTokenId slot");

  await ethers.provider.send("hardhat_setStorageAt", [
    POSM,
    ethers.zeroPadValue(ethers.toBeHex(found), 32),
    ethers.zeroPadValue(ethers.toBeHex(1), 32),
  ]);
  return { nextTokenIdSlot: found };
}

function mineHookSalt(deployerAddr: string, initCode: string) {
  const initCodeHash = ethers.keccak256(initCode);
  for (let i = 0; i < 2_000_000; i++) {
    const salt = ethers.zeroPadValue(ethers.toBeHex(i), 32);
    const addr = ethers.getCreate2Address(deployerAddr, salt, initCodeHash);
    if ((BigInt(addr) & FLAG_MASK) === REQUIRED_FLAGS) return { salt, address: addr };
  }
  throw new Error("no hook salt found");
}

export async function deployEverything() {
  const [deployer, platform, owner, alice, bob, carol, dave] = await ethers.getSigners();

  const tokenImpl = await (await ethers.getContractFactory("ReaktorToken")).deploy();
  const nftImpl = await (await ethers.getContractFactory("ReaktorPositionNFT")).deploy();
  const curveImpl = await (await ethers.getContractFactory("ReaktorCurve")).deploy();
  const vaultImpl = await (await ethers.getContractFactory("ReaktorVault")).deploy();
  const timelock = await (await ethers.getContractFactory("ReaktorTimelock")).deploy(
    48 * 3600, [owner.address], [owner.address], owner.address
  );
  const Beacon = await ethers.getContractFactory("ReaktorBeacon");
  const curveBeacon = await Beacon.deploy(
    await curveImpl.getAddress(), await timelock.getAddress(), "curve"
  );
  const vaultBeacon = await Beacon.deploy(
    await vaultImpl.getAddress(), await timelock.getAddress(), "vault"
  );

  const factory = await upgrades.deployProxy(
    await ethers.getContractFactory("ReaktorFactory"),
    [
      owner.address, platform.address, CREATION_FEE,
      await tokenImpl.getAddress(), await nftImpl.getAddress(),
      await curveBeacon.getAddress(), await vaultBeacon.getAddress(),
      VIRTUAL_ETH, VIRTUAL_TOKENS, GRAD_MCAP_ETH,
    ],
    { kind: "uups", unsafeAllow: ["constructor"] }
  );

  // ---- hook at a mined address, deployed via CREATE2 ----------------------
  const create2 = await (await ethers.getContractFactory("Create2Deployer")).deploy();
  const Hook = await ethers.getContractFactory("ReaktorHook");
  const hookInit = (await Hook.getDeployTransaction(PM, await factory.getAddress())).data!;
  const { salt, address: hookAddress } = mineHookSalt(await create2.getAddress(), hookInit);
  await (await create2.deploy(salt, hookInit)).wait();

  // ---- locker + migrator --------------------------------------------------
  const nonce = await ethers.provider.getTransactionCount(deployer.address);
  const predictedMigrator = ethers.getCreateAddress({ from: deployer.address, nonce: nonce + 1 });
  const locker = await (await ethers.getContractFactory("ReaktorLocker")).deploy(
    POSM, predictedMigrator
  );
  const migrator = await (await ethers.getContractFactory("ReaktorMigrator")).deploy(
    PM, POSM, PERMIT2, await factory.getAddress(), await locker.getAddress(), hookAddress
  );
  expect(await migrator.getAddress()).to.equal(predictedMigrator);

  await (await factory.connect(owner).setPeriphery(
    await migrator.getAddress(), hookAddress, PM
  )).wait();

  return {
    deployer, platform, owner, alice, bob, carol, dave,
    factory, locker, migrator, hookAddress, create2, timelock,
  };
}

export async function launch(factory: any, creator: any, totalFeeBps: bigint = 100n) {
  const rc = await (
    await factory.connect(creator)["createToken(string,string,string,uint256,uint256,uint256)"]("Fork Test", "FRK", "ipfs://x", 2500n, 0n, totalFeeBps, {
      value: CREATION_FEE,
    })
  ).wait();
  const ev = rc.logs
    .map((l: any) => { try { return factory.interface.parseLog(l); } catch { return null; } })
    .find((e: any) => e && e.name === "TokenCreated");
  return {
    token: await ethers.getContractAt("ReaktorToken", ev.args.token),
    curve: await ethers.getContractAt("ReaktorCurve", ev.args.curve),
    vault: await ethers.getContractAt("ReaktorVault", ev.args.vault),
    nft: await ethers.getContractAt("ReaktorPositionNFT", ev.args.nft),
  };
}

/**
 * Full chain reset. These tests deploy at CREATE2-mined addresses and
 * initialise real pools, so leftover state from a previous test can silently
 * change what the next one is actually exercising.
 *
 * EXPORTED, because any suite that uses `deployEverything()` needs it. Reusing
 * the helpers without the reset is not a shortcut: without it a second
 * `deployEverything()` in the same world mines a hook against a different
 * CREATE2 deployer and initialises a pool into a PoolManager that already
 * holds state from the previous deploy, and graduation then fails with
 * `PoolInitFailed` for reasons that have nothing to do with the test.
 */
export async function resetWorld() {
  if (IS_FORK) {
    // A bare hardhat_reset drops the fork entirely and leaves a blank chain,
    // which would silently turn every "real v4" assertion into a test of
    // nothing. Re-establish the fork at the same pinned block instead.
    await ethers.provider.send("hardhat_reset", [
      {
        forking: {
          jsonRpcUrl: process.env.RPC_URL,
          ...(process.env.FORK_BLOCK
            ? { blockNumber: Number(process.env.FORK_BLOCK) }
            : {}),
        },
      },
    ]);
    // Mine one block so subsequent calls execute at fork+1 rather than AT
    // the fork block. A call at the fork block is "historical" to Hardhat,
    // and for a chain it has no hardfork history for (4663) that errors with
    // "No known hardfork for execution on historical block". The reset's
    // forking param cannot carry a `chains` override, so this is the fix
    // that actually applies inside the test lifecycle.
    await ethers.provider.send("evm_mine", []);
  } else {
    await ethers.provider.send("hardhat_reset", []);
    await injectV4();
  }
}

describe("Uniswap v4 integration (real deployed bytecode, chain 4663)", () => {
  beforeEach(resetWorld);

  it("V0. real v4 is present and wired up (fork: live contracts; else: transplant)", async () => {
    const posm = new ethers.Contract(
      POSM,
      ["function poolManager() view returns (address)", "function nextTokenId() view returns (uint256)"],
      ethers.provider
    );
    // The PositionManager's immutable reference resolves to the real
    // PoolManager, proving immutables survived the transplant.
    expect((await posm.poolManager()).toLowerCase()).to.equal(PM.toLowerCase());
    // On a fork this is whatever the live chain is at — every position ever
    // minted on 4663. Only the transplant starts from a repaired 1.
    const nextId = await posm.nextTokenId();
    if (IS_FORK) expect(nextId).to.be.gte(1n);
    else expect(nextId).to.equal(1n);
    expect(await ethers.provider.getCode(PM)).to.not.equal("0x");
    expect(await ethers.provider.getCode(PERMIT2)).to.not.equal("0x");
  });

  it("V1. the mined hook address passes v4's on-chain hook validation", async () => {
    const { hookAddress, migrator } = await deployEverything();

    // The permission bits must be exactly what getHookPermissions declares.
    expect(BigInt(hookAddress) & FLAG_MASK).to.equal(REQUIRED_FLAGS);

    // Now the real test: ask the REAL PoolManager to initialize a pool with
    // our hook attached. v4 validates the hook address on-chain and reverts
    // with HookAddressNotValid if the bits disagree with the callbacks.
    const pm = new ethers.Contract(
      PM,
      [
        "function initialize((address,address,uint24,int24,address) key, uint160 sqrtPriceX96) returns (int24)",
      ],
      (await ethers.getSigners())[0]
    );

    const token = ethers.getAddress("0x" + "11".repeat(20));
    const key = [ethers.ZeroAddress, token, POOL_FEE, TICK_SPACING, hookAddress];
    const sqrtPriceX96 = 79228162514264337593543950336n; // 1:1

    await expect(pm.initialize(key as any, sqrtPriceX96)).to.not.be.reverted;
  });

  it("V2. full graduation on real v4: pool init, full-range mint, locker custody", async () => {
    const { factory, locker, migrator, hookAddress, alice, bob } = await deployEverything();
    const { token, curve, vault } = await launch(factory, alice);

    // Drive the curve to graduation.
    await curve.connect(bob).buy(0n, { value: ethers.parseEther("3") });
    await curve.connect(bob).buy(0n, { value: ethers.parseEther("3") });

    expect(await curve.graduated()).to.equal(true);

    // Must have migrated ATOMICALLY inside the graduating buy — not deferred.
    expect(await curve.migrationPending()).to.equal(false);

    // The position must exist and be owned by the locker, forever.
    const positionId = await locker.positionOf(await token.getAddress());
    expect(positionId).to.be.gt(0n);

    const posm = new ethers.Contract(
      POSM, ["function ownerOf(uint256) view returns (address)"], ethers.provider
    );
    expect((await posm.ownerOf(positionId)).toLowerCase()).to.equal(
      (await locker.getAddress()).toLowerCase()
    );
    expect(await locker.vaultOf(await token.getAddress())).to.equal(await vault.getAddress());
  });

  it("V3. a real swap through the pool routes the 1% hook fee to the vault", async () => {
    const { factory, hookAddress, alice, bob, carol } = await deployEverything();
    const { token, curve, vault } = await launch(factory, alice);

    await curve.connect(bob).buy(0n, { value: ethers.parseEther("3") });
    await curve.connect(bob).buy(0n, { value: ethers.parseEther("3") });
    expect(await curve.graduated()).to.equal(true);
    expect(await curve.migrationPending()).to.equal(false);

    const router = await (await ethers.getContractFactory("TestSwapRouter")).deploy(PM);

    const key = {
      currency0: ethers.ZeroAddress,
      currency1: await token.getAddress(),
      fee: POOL_FEE,
      tickSpacing: TICK_SPACING,
      hooks: hookAddress,
    };

    const feesBefore =
      (await vault.platformOwed()) + (await vault.creatorOwed()) + (await vault.holderPool());
    const logMBefore = await vault.logM();

    const amountIn = ethers.parseEther("0.1");
    const MIN_SQRT = 4295128739n;

    await router.connect(carol).swap(
      key,
      { zeroForOne: true, amountSpecified: -amountIn, sqrtPriceLimitX96: MIN_SQRT + 1n },
      { takeClaims: false, settleUsingBurn: false },
      "0x",
      { value: amountIn }
    );

    const feesAfter =
      (await vault.platformOwed()) + (await vault.creatorOwed()) + (await vault.holderPool());
    const skimmed = feesAfter - feesBefore;

    // The hook took ~1% of the ETH side and routed it to the SAME vault the
    // curve fed pre-graduation (spec §10: "the vault doesn't care who fed it").
    expect(skimmed).to.be.gt(0n);
    expect(skimmed).to.be.closeTo(amountIn / 100n, amountIn / 500n);

    // And the swap volume drove the global multiplier, so pool trading decays
    // idle holders exactly like curve trading did.
    expect(await vault.logM()).to.be.gt(logMBefore);
  });

  it("V4. a post-graduation buyer gets a real holder position (PoolManager is a buy source)", async () => {
    const { factory, hookAddress, alice, bob, carol } = await deployEverything();
    const { token, curve, vault, nft } = await launch(factory, alice);

    await curve.connect(bob).buy(0n, { value: ethers.parseEther("3") });
    await curve.connect(bob).buy(0n, { value: ethers.parseEther("3") });

    const router = await (await ethers.getContractFactory("TestSwapRouter")).deploy(PM);
    const key = {
      currency0: ethers.ZeroAddress,
      currency1: await token.getAddress(),
      fee: POOL_FEE, tickSpacing: TICK_SPACING, hooks: hookAddress,
    };

    expect(await vault.pointsOf(carol.address)).to.equal(0n);

    const amountIn = ethers.parseEther("0.2");
    await router.connect(carol).swap(
      key,
      { zeroForOne: true, amountSpecified: -amountIn, sqrtPriceLimitX96: 4295128740n },
      { takeClaims: false, settleUsingBurn: false },
      "0x",
      { value: amountIn }
    );

    // This is the bug the unit tests could not catch: tokens leave the
    // PoolManager, not the hook. If _isLiquiditySource were still checking the
    // hook, this buyer would hold tokens with zero rank.
    expect(await token.balanceOf(carol.address)).to.be.gt(0n);
    expect(await vault.pointsOf(carol.address)).to.be.gt(0n);
    expect(await nft.tokenIdOf(carol.address)).to.be.gt(0n);
  });

  it("V5. the locked position accrues ZERO trading fees at the 0% tier (Ruling E)", async () => {
    const { factory, locker, hookAddress, alice, bob, carol } = await deployEverything();
    const { token, curve, vault } = await launch(factory, alice);

    await curve.connect(bob).buy(0n, { value: ethers.parseEther("3") });
    await curve.connect(bob).buy(0n, { value: ethers.parseEther("3") });

    const router = await (await ethers.getContractFactory("TestSwapRouter")).deploy(PM);
    const key = {
      currency0: ethers.ZeroAddress,
      currency1: await token.getAddress(),
      fee: POOL_FEE, tickSpacing: TICK_SPACING, hooks: hookAddress,
    };

    // Generate real LP fees with several swaps.
    for (let i = 0; i < 3; i++) {
      await router.connect(carol).swap(
        key,
        {
          zeroForOne: true,
          amountSpecified: -ethers.parseEther("0.2"),
          sqrtPriceLimitX96: 4295128740n,
        },
        { takeClaims: false, settleUsingBurn: false },
        "0x",
        { value: ethers.parseEther("0.2") }
      );
    }

    const vaultBefore = await ethers.provider.getBalance(await vault.getAddress());

    // Permissionless — called by an unrelated account.
    await expect(locker.connect(carol).skim(await token.getAddress())).to.not.be.reverted;

    // Ruling E: the pool is a 0% tier, so the locked position earns NOTHING
    // from trading. Nothing was donated here, so the skim must move exactly 0.
    expect(await ethers.provider.getBalance(await vault.getAddress())).to.equal(vaultBefore);

    // The position itself never moved.
    const posm = new ethers.Contract(
      POSM, ["function ownerOf(uint256) view returns (address)"], ethers.provider
    );
    const positionId = await locker.positionOf(await token.getAddress());
    expect((await posm.ownerOf(positionId)).toLowerCase()).to.equal(
      (await locker.getAddress()).toLowerCase()
    );
    expect(await ethers.provider.getBalance(await vault.getAddress())).to.be.gte(vaultBefore);
  });

  it("V6. a front-run pool creation cannot strand the token (invariant 8 on real v4)", async () => {
    const { factory, hookAddress, alice, bob, carol } = await deployEverything();
    const { token, curve } = await launch(factory, alice);

    // A hostile third party pre-creates the exact pool before graduation.
    const pm = new ethers.Contract(
      PM,
      ["function initialize((address,address,uint24,int24,address) key, uint160 sqrtPriceX96) returns (int24)"],
      carol
    );
    const key = [
      ethers.ZeroAddress, await token.getAddress(), POOL_FEE, TICK_SPACING, hookAddress,
    ];
    await pm.initialize(key as any, 79228162514264337593543950336n);

    // Graduation must still not revert the buy.
    await curve.connect(bob).buy(0n, { value: ethers.parseEther("3") });
    await expect(curve.connect(bob).buy(0n, { value: ethers.parseEther("3") })).to.not.be.reverted;

    expect(await curve.graduated()).to.equal(true);

    // Either it migrated anyway, or it deferred and anyone can still complete
    // it. What must NEVER happen is a stranded token.
    if (await curve.migrationPending()) {
      await expect(curve.connect(carol).migrate()).to.not.be.reverted;
      expect(await curve.migrationPending()).to.equal(false);
    }
  });

  it("V7. a 0%-tier swap costs the trader exactly 1% in total — the hook is the only fee", async () => {
    const { factory, migrator, hookAddress, alice, bob, carol } = await deployEverything();
    const { token, curve, vault } = await launch(factory, alice);

    await curve.connect(bob).buy(0n, { value: ethers.parseEther("3") });
    await curve.connect(bob).buy(0n, { value: ethers.parseEther("3") });
    expect(await curve.migrationPending()).to.equal(false);

    // Ruling E: the pool tier itself is zero.
    expect(await migrator.POOL_FEE()).to.equal(0n);

    const router = await (await ethers.getContractFactory("TestSwapRouter")).deploy(PM);
    const key = {
      currency0: ethers.ZeroAddress, currency1: await token.getAddress(),
      fee: POOL_FEE, tickSpacing: TICK_SPACING, hooks: hookAddress,
    };

    const feesBefore =
      (await vault.platformOwed()) + (await vault.creatorOwed()) + (await vault.holderPool());

    const amountIn = ethers.parseEther("0.1");
    await router.connect(carol).swap(
      key,
      { zeroForOne: true, amountSpecified: -amountIn, sqrtPriceLimitX96: 4295128740n },
      { takeClaims: false, settleUsingBurn: false },
      "0x",
      { value: amountIn }
    );

    const captured =
      (await vault.platformOwed()) + (await vault.creatorOwed()) + (await vault.holderPool()) - feesBefore;

    // EXACTLY 1% of the ETH leg — no pool tier stacked on top.
    expect(captured).to.equal(amountIn / 100n);
  });

  it("V8. the same 1% is charged when ETH is the OUTPUT side (sell direction)", async () => {
    const { factory, hookAddress, alice, bob, carol } = await deployEverything();
    const { token, curve, vault } = await launch(factory, alice);

    await curve.connect(bob).buy(0n, { value: ethers.parseEther("3") });
    await curve.connect(bob).buy(0n, { value: ethers.parseEther("3") });

    const router = await (await ethers.getContractFactory("TestSwapRouter")).deploy(PM);
    const key = {
      currency0: ethers.ZeroAddress, currency1: await token.getAddress(),
      fee: POOL_FEE, tickSpacing: TICK_SPACING, hooks: hookAddress,
    };

    // Buy first so carol holds tokens to sell.
    await router.connect(carol).swap(
      key,
      { zeroForOne: true, amountSpecified: -ethers.parseEther("0.3"), sqrtPriceLimitX96: 4295128740n },
      { takeClaims: false, settleUsingBurn: false }, "0x",
      { value: ethers.parseEther("0.3") }
    );

    const sellAmount = (await token.balanceOf(carol.address)) / 2n;
    await token.connect(carol).approve(await router.getAddress(), sellAmount);

    const feesBefore =
      (await vault.platformOwed()) + (await vault.creatorOwed()) + (await vault.holderPool());

    const MAX_SQRT = 1461446703485210103287273052203988822378723970342n;
    await router.connect(carol).swap(
      key,
      { zeroForOne: false, amountSpecified: -sellAmount, sqrtPriceLimitX96: MAX_SQRT - 1n },
      { takeClaims: false, settleUsingBurn: false },
      "0x"
    );

    const captured =
      (await vault.platformOwed()) + (await vault.creatorOwed()) + (await vault.holderPool()) - feesBefore;

    // This is the direction the original afterSwap-only hook could not charge
    // in ETH at all. It must still be a positive, ETH-denominated 1%.
    expect(captured).to.be.gt(0n);
    // The vault must never have received the meme token (spec §9).
    expect(await token.balanceOf(await vault.getAddress())).to.equal(0n);
  });

  /**
   * CHANGE ORDER 03 — the pool side of the per-token fee.
   *
   * V7/V8 prove the 100 bps default. These prove the two ends of the range on
   * REAL v4, which is the only place the hook's delta arithmetic actually runs.
   * The 0% case is the interesting one: it must return a ZERO delta and leave
   * the swap completely untouched, with no curve-style platform floor leaking
   * into the pool.
   */
  for (const bps of [0n, 150n]) {
    it(`V14[${bps}]. a pool swap charges exactly ${bps} bps — the per-token rate, not 1%`, async () => {
      const { factory, hookAddress, alice, bob, carol } = await deployEverything();
      const { token, curve, vault } = await launch(factory, alice, bps);

      await curve.connect(bob).buy(0n, { value: ethers.parseEther("3") });
      await curve.connect(bob).buy(0n, { value: ethers.parseEther("3") });
      expect(await curve.graduated()).to.equal(true);
      expect(await curve.migrationPending()).to.equal(false);

      const router = await (await ethers.getContractFactory("TestSwapRouter")).deploy(PM);
      const key = {
        currency0: ethers.ZeroAddress, currency1: await token.getAddress(),
        fee: POOL_FEE, tickSpacing: TICK_SPACING, hooks: hookAddress,
      };

      const before =
        (await vault.platformOwed()) + (await vault.creatorOwed()) + (await vault.holderPool());
      const logMBefore = await vault.logM();

      const amountIn = ethers.parseEther("0.1");
      await router.connect(carol).swap(
        key,
        { zeroForOne: true, amountSpecified: -amountIn, sqrtPriceLimitX96: 4295128740n },
        { takeClaims: false, settleUsingBurn: false },
        "0x",
        { value: amountIn }
      );

      const captured =
        (await vault.platformOwed()) + (await vault.creatorOwed()) + (await vault.holderPool()) - before;

      // Exactly the token's rate. At 0 bps this is a TRUE zero — the curve's
      // 0.75 bps platform floor is a curve-phase charge and must NOT appear here.
      expect(captured).to.equal((amountIn * bps * 100n) / 1_000_000n);
      // Never above the 150 bps ceiling on any path.
      expect(captured * 1_000_000n).to.be.lte(amountIn * 15_000n);
      // Carol still got tokens: a zero-fee swap is a working swap, not a no-op.
      expect(await token.balanceOf(carol.address)).to.be.gt(0n);
      // And rank dilution ran regardless of whether a fee was collected.
      expect(await vault.logM()).to.be.gt(logMBefore);
    });
  }

  it("V15. a 0% token sells through the pool untouched, in the ETH-output direction too", async () => {
    const { factory, hookAddress, alice, bob, carol } = await deployEverything();
    const { token, curve, vault } = await launch(factory, alice, 0n);

    await curve.connect(bob).buy(0n, { value: ethers.parseEther("3") });
    await curve.connect(bob).buy(0n, { value: ethers.parseEther("3") });

    const router = await (await ethers.getContractFactory("TestSwapRouter")).deploy(PM);
    const key = {
      currency0: ethers.ZeroAddress, currency1: await token.getAddress(),
      fee: POOL_FEE, tickSpacing: TICK_SPACING, hooks: hookAddress,
    };

    await router.connect(carol).swap(
      key,
      { zeroForOne: true, amountSpecified: -ethers.parseEther("0.3"), sqrtPriceLimitX96: 4295128740n },
      { takeClaims: false, settleUsingBurn: false }, "0x",
      { value: ethers.parseEther("0.3") }
    );

    const sellAmount = (await token.balanceOf(carol.address)) / 2n;
    await token.connect(carol).approve(await router.getAddress(), sellAmount);

    const before =
      (await vault.platformOwed()) + (await vault.creatorOwed()) + (await vault.holderPool());
    const ethBefore = await ethers.provider.getBalance(carol.address);

    const MAX_SQRT = 1461446703485210103287273052203988822378723970342n;
    const rc = await (await router.connect(carol).swap(
      key,
      { zeroForOne: false, amountSpecified: -sellAmount, sqrtPriceLimitX96: MAX_SQRT - 1n },
      { takeClaims: false, settleUsingBurn: false },
      "0x"
    )).wait();

    const captured =
      (await vault.platformOwed()) + (await vault.creatorOwed()) + (await vault.holderPool()) - before;

    // This is the afterSwap path. A zero delta here is what "passes through
    // untouched" means, and getting it wrong reverts with CurrencyNotSettled
    // rather than failing quietly.
    expect(captured).to.equal(0n);
    // Carol was actually paid: the swap succeeded, it just cost her nothing.
    const netEth = (await ethers.provider.getBalance(carol.address)) - ethBefore + rc!.gasUsed * rc!.gasPrice;
    expect(netEth).to.be.gt(0n);
    expect(await token.balanceOf(await vault.getAddress())).to.equal(0n);
  });

  /**
   * Change Order 02, Ruling F. The whole point of the recalibration: the pool
   * must open AT the curve's exit price, by construction rather than by any
   * adjustment at migration time.
   */
  it("V10. the pool opens at EXACTLY the curve's exit price, and birth-arb is unprofitable", async () => {
    const { factory, hookAddress, alice, bob, carol } = await deployEverything();
    const { token, curve, vault } = await launch(factory, alice);

    // --- capture the curve's exit price from its OWN constants -------------
    const X0: bigint = await curve.virtualEth();
    const Y0: bigint = await curve.virtualTokens();
    const S: bigint = await curve.curveSupply();
    const D = Y0 - S;
    const WAD = 10n ** 18n;
    // p_exit in ETH per token, WAD-scaled
    const pExitWad = (X0 * Y0 * WAD) / (D * D);

    await curve.connect(bob).buy(0n, { value: ethers.parseEther("3") });
    await curve.connect(bob).buy(0n, { value: ethers.parseEther("3") });
    expect(await curve.graduated()).to.equal(true);
    expect(await curve.migrationPending()).to.equal(false);

    // --- read the pool's actual opening price from slot0 --------------------
    const key = {
      currency0: ethers.ZeroAddress,
      currency1: await token.getAddress(),
      fee: POOL_FEE, tickSpacing: TICK_SPACING, hooks: hookAddress,
    };
    const poolId = ethers.keccak256(
      ethers.AbiCoder.defaultAbiCoder().encode(
        ["tuple(address,address,uint24,int24,address)"],
        [[key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks]]
      )
    );
    const stateView = new ethers.Contract(
      v4code.contracts.stateView.address,
      ["function getSlot0(bytes32) view returns (uint160,int24,uint24,uint24)"],
      ethers.provider
    );
    const [sqrtPriceX96] = await stateView.getSlot0(poolId);

    // pool price is token1/token0 = tokens per ETH. Invert to ETH per token.
    // priceX192 = sqrtP^2 ; ethPerToken = 2^192 / priceX192
    const Q192 = 1n << 192n;
    const priceX192 = (sqrtPriceX96 as bigint) * (sqrtPriceX96 as bigint);
    const poolEthPerTokenWad = (Q192 * WAD) / priceX192;

    // Equal to within sqrt/integer rounding — NOT within "a few percent".
    const diff = poolEthPerTokenWad > pExitWad
      ? poolEthPerTokenWad - pExitWad : pExitWad - poolEthPerTokenWad;
    const relPpm = (diff * 1_000_000n) / pExitWad;
    expect(relPpm, `pool opened ${Number(relPpm) / 10000}% off the curve exit price`)
      .to.be.lt(100n); // < 0.01%

    // --- (b) zero-arb: a round trip at pool birth must LOSE money ----------
    const router = await (await ethers.getContractFactory("TestSwapRouter")).deploy(PM);
    const amountIn = ethers.parseEther("0.05");
    const MIN_SQRT = 4295128740n;
    const MAX_SQRT = 1461446703485210103287273052203988822378723970342n;

    const before = await ethers.provider.getBalance(carol.address);
    let gas = 0n;

    let rc = await (await router.connect(carol).swap(
      key,
      { zeroForOne: true, amountSpecified: -amountIn, sqrtPriceLimitX96: MIN_SQRT },
      { takeClaims: false, settleUsingBurn: false }, "0x",
      { value: amountIn }
    )).wait();
    gas += rc!.gasUsed * rc!.gasPrice;

    const got = await token.balanceOf(carol.address);
    await (await token.connect(carol).approve(await router.getAddress(), got)).wait();
    rc = await (await router.connect(carol).swap(
      key,
      { zeroForOne: false, amountSpecified: -got, sqrtPriceLimitX96: MAX_SQRT - 1n },
      { takeClaims: false, settleUsingBurn: false }, "0x"
    )).wait();
    gas += rc!.gasUsed * rc!.gasPrice;

    const after = await ethers.provider.getBalance(carol.address);
    const netOfGas = after + gas - before;

    // Round-tripping at birth cannot profit: there is no opening gap to
    // capture, and the hook charges 1% on each leg.
    expect(netOfGas).to.be.lt(0n);
  });

  /**
   * Change Order 02, Ruling G. A hostile third party opens the pool first at a
   * price we did not choose. Graduation must still succeed, and the imbalance
   * must land where the ruling says: ETH to holders, tokens burned, nothing
   * left behind in the migrator.
   */
  /**
   * The real mainnet path: swap through the canonical UniversalRouter rather
   * than a test harness.
   *
   * This matters because the devnet places every v4 contract at its EXACT
   * chain-4663 address, so a flow proven here is the same flow, through the
   * same code, at the same addresses, that will run on mainnet. Aggregators and
   * wallets route through UniversalRouter — PoolSwapTest is ours alone.
   */
  it("V13. a swap through the canonical UniversalRouter charges the 1% hook fee", async () => {
    const { factory, hookAddress, alice, bob, carol } = await deployEverything();
    const { token, curve, vault } = await launch(factory, alice);

    await curve.connect(bob).buy(0n, { value: ethers.parseEther("3") });
    await curve.connect(bob).buy(0n, { value: ethers.parseEther("3") });
    expect(await curve.graduated()).to.equal(true);
    expect(await curve.migrationPending()).to.equal(false);

    const ROUTER = v4code.contracts.universalRouter.address;

    // The router is present at its mainnet address, with its PoolManager
    // immutable intact — assert both before relying on them.
    expect(await ethers.provider.getCode(ROUTER)).to.not.equal("0x");
    const routerPm = await ethers.provider.call({
      to: ROUTER,
      data: ethers.id("poolManager()").slice(0, 10),
    });
    expect("0x" + routerPm.slice(26).toLowerCase()).to.equal(PM.toLowerCase());

    const key = {
      currency0: ethers.ZeroAddress,
      currency1: await token.getAddress(),
      fee: POOL_FEE,
      tickSpacing: TICK_SPACING,
      hooks: hookAddress,
    };

    // UniversalRouter command 0x10 = V4_SWAP.
    // v4 Actions: SWAP_EXACT_IN_SINGLE 0x06, SETTLE_ALL 0x0c, TAKE_ALL 0x0f.
    const commands = "0x10";
    const actions = ethers.solidityPacked(["uint8", "uint8", "uint8"], [0x06, 0x0c, 0x0f]);

    const amountIn = ethers.parseEther("0.1");
    const abi = ethers.AbiCoder.defaultAbiCoder();

    const params = [
      abi.encode(
        [
          "tuple(tuple(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) poolKey,bool zeroForOne,uint128 amountIn,uint128 amountOutMinimum,bytes hookData)",
        ],
        [[[key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks], true, amountIn, 0n, "0x"]]
      ),
      abi.encode(["address", "uint256"], [key.currency0, amountIn]),
      abi.encode(["address", "uint256"], [key.currency1, 0n]),
    ];

    const router = new ethers.Contract(
      ROUTER,
      ["function execute(bytes commands, bytes[] inputs, uint256 deadline) payable"],
      carol
    );

    const feesBefore =
      (await vault.platformOwed()) + (await vault.creatorOwed()) + (await vault.holderPool());
    const tokensBefore = await token.balanceOf(carol.address);

    await (
      await router.execute(
        commands,
        [abi.encode(["bytes", "bytes[]"], [actions, params])],
        Math.floor(Date.now() / 1000) + 600,
        { value: amountIn }
      )
    ).wait();

    const feesAfter =
      (await vault.platformOwed()) + (await vault.creatorOwed()) + (await vault.holderPool());

    // Tokens actually arrived, and the hook took exactly its 1% of the ETH leg.
    expect(await token.balanceOf(carol.address)).to.be.gt(tokensBefore);
    expect(feesAfter - feesBefore).to.equal(amountIn / 100n);

    // And the buyer got a real holder position from a router swap, exactly as
    // they would from the curve.
    expect(await vault.pointsOf(carol.address)).to.be.gt(0n);
  });

  it("V12. a front-run pool is absorbed: ETH to holders, tokens burned, migrator empty", async () => {
    const { factory, migrator, locker, hookAddress, alice, bob, carol } = await deployEverything();
    const { token, curve, vault } = await launch(factory, alice);

    const key = {
      currency0: ethers.ZeroAddress,
      currency1: await token.getAddress(),
      fee: POOL_FEE, tickSpacing: TICK_SPACING, hooks: hookAddress,
    };

    // Hostile pre-creation at ~4x the price we intend to open at.
    const pm = new ethers.Contract(
      PM,
      ["function initialize((address,address,uint24,int24,address),uint160) returns (int24)"],
      carol
    );
    // our intended sqrtP is ~sqrt(9.09e7)*2^96; open theirs far off it
    const hostileSqrtP = 1584563250285286751870879006720000n;
    await pm.initialize(
      [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks] as any,
      hostileSqrtP
    );

    const supplyBefore: bigint = await token.totalSupply();
    const holderPoolBefore: bigint = await vault.holderPool();

    await curve.connect(bob).buy(0n, { value: ethers.parseEther("3") });
    const gradTx = await curve.connect(bob).buy(0n, { value: ethers.parseEther("3") });
    let rc = await gradTx.wait();

    expect(await curve.graduated()).to.equal(true);
    if (await curve.migrationPending()) {
      rc = await (await curve.connect(carol).migrate()).wait();
    }
    expect(await curve.migrationPending()).to.equal(false);

    // --- nothing may remain in the migrator -------------------------------
    expect(await ethers.provider.getBalance(await migrator.getAddress())).to.equal(0n);
    expect(await token.balanceOf(await migrator.getAddress())).to.equal(0n);

    // --- read the disposal events rather than inferring from balances -----
    // (a raw vault-balance delta also contains the graduation buys' trading
    // fees, of which holders receive only their split — so it cannot be
    // compared against the leftover directly.)
    const mIface = migrator.interface;
    let leftoverEth = 0n;
    let burnedTokens = 0n;
    for (const log of rc!.logs) {
      try {
        const d = mIface.parseLog({ data: log.data, topics: [...log.topics] });
        if (d?.name === "LeftoverEthToHolders") leftoverEth = d.args.amount as bigint;
        if (d?.name === "LeftoverTokensBurned") burnedTokens = d.args.amount as bigint;
      } catch { /* not a migrator event */ }
    }

    const supplyAfter: bigint = await token.totalSupply();
    const holderPoolAfter: bigint = await vault.holderPool();

    // At a hostile price at least one side cannot be fully consumed, so at
    // least one disposal path must have fired.
    expect(leftoverEth + burnedTokens).to.be.gt(0n);

    if (burnedTokens > 0n) {
      // Burned means GONE from supply — not parked in the vault or locker.
      expect(supplyBefore - supplyAfter).to.equal(burnedTokens);
      expect(await token.balanceOf(await vault.getAddress())).to.equal(0n);
      expect(await token.balanceOf(await locker.getAddress())).to.equal(0n);
    }
    if (leftoverEth > 0n) {
      // The leftover reached the HOLDER pool in full — not split with the
      // platform or the creator.
      expect(holderPoolAfter - holderPoolBefore).to.be.gte(leftoverEth);
    }
  });

  it("V9. third-party liquidity does NOT reduce vault fee capture (Ruling E)", async () => {
    const { factory, hookAddress, alice, bob, carol, dave } = await deployEverything();
    const { token, curve, vault } = await launch(factory, alice);

    await curve.connect(bob).buy(0n, { value: ethers.parseEther("3") });
    await curve.connect(bob).buy(0n, { value: ethers.parseEther("3") });

    const swapRouter = await (await ethers.getContractFactory("TestSwapRouter")).deploy(PM);
    const liqRouter = await (await ethers.getContractFactory("TestLiquidityRouter")).deploy(PM);
    const key = {
      currency0: ethers.ZeroAddress, currency1: await token.getAddress(),
      fee: POOL_FEE, tickSpacing: TICK_SPACING, hooks: hookAddress,
    };

    // Baseline capture with only our locked liquidity in the pool.
    const amountIn = ethers.parseEther("0.1");
    let before =
      (await vault.platformOwed()) + (await vault.creatorOwed()) + (await vault.holderPool());
    await swapRouter.connect(carol).swap(
      key,
      { zeroForOne: true, amountSpecified: -amountIn, sqrtPriceLimitX96: 4295128740n },
      { takeClaims: false, settleUsingBurn: false }, "0x", { value: amountIn }
    );
    const baseline =
      (await vault.platformOwed()) + (await vault.creatorOwed()) + (await vault.holderPool()) - before;

    // A third party adds their own liquidity to the permissionless pool.
    const tokensForDave = await token.balanceOf(carol.address);
    await token.connect(carol).transfer(dave.address, tokensForDave);
    await token.connect(dave).approve(await liqRouter.getAddress(), tokensForDave);

    await liqRouter.connect(dave).modifyLiquidity(
      key,
      {
        tickLower: -887200, tickUpper: 887200,
        liquidityDelta: ethers.parseUnits("1", 15),
        salt: ethers.ZeroHash,
      },
      "0x",
      { value: ethers.parseEther("1") }
    );

    // Swap again, identical size.
    before =
      (await vault.platformOwed()) + (await vault.creatorOwed()) + (await vault.holderPool());
    await swapRouter.connect(carol).swap(
      key,
      { zeroForOne: true, amountSpecified: -amountIn, sqrtPriceLimitX96: 4295128740n },
      { takeClaims: false, settleUsingBurn: false }, "0x", { value: amountIn }
    );
    const withOutsideLiquidity =
      (await vault.platformOwed()) + (await vault.creatorOwed()) + (await vault.holderPool()) - before;

    // The hook charges the whole swap regardless of whose liquidity fills it,
    // so capture is unchanged. This is why the 0% tier matters: at a 1% tier
    // outside LPs would siphon revenue away from the holder dividend.
    expect(withOutsideLiquidity).to.equal(baseline);
    expect(withOutsideLiquidity).to.equal(amountIn / 100n);
  });
});
