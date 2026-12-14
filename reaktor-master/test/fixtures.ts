import { ethers, upgrades } from "hardhat";
import type { Signer } from "ethers";

/**
 * Deploys the full Reaktor core exactly the way scripts/01-deploy-core.ts does,
 * minus the two v4-dependent contracts (hook + migrator), which need a fork of
 * chain 4663 to be meaningful.
 *
 * Curve calibration (see ReaktorCurve NatSpec for the closed-form derivation).
 * Change Order 02, Ruling F: reserves are chosen so the pool opens at EXACTLY
 * the curve's exit price.
 *   virtualEth    = 1.603876603876603877 ETH   (5875/3663)
 *   virtualTokens = 1,070,270,270.27027… tokens   (UNCHANGED by re-anchoring —
 *                   it depends only on the 800M/200M split and the 1% migration
 *                   fee, never on the price anchor)
 */
export const VIRTUAL_ETH = ethers.parseEther("1.603876603876603877");
export const VIRTUAL_TOKENS = ethers.parseUnits("1070270270.27027027027027027", 18);

/**
 * Graduation FDV in ETH. 23.5 ETH ~= $44k at $1,880/ETH.
 *
 * This is a USD target expressed in ETH, so it moves when ETH does. It was 11
 * while ETH was assumed to be $4,000; at today's ~$1,880 that graduated at
 * ~$20.7k, half the chain's ~$44k convention.
 */
export const GRAD_MCAP_ETH = ethers.parseEther("23.5");

/**
 * Creation fee: ~$1 at the CURRENT ETH price.
 *
 * This is a dollar target denominated in ETH, exactly like the graduation
 * anchor, so it drifts whenever ETH does. 0.00025 ETH was $1 at the $4,000/ETH
 * the spec originally assumed; at ~$1,880 it had quietly become $0.47.
 *
 * It is OWNER-SETTABLE on chain — `ReaktorFactory.setCreationFee(uint256)`,
 * onlyOwner, emitting `CreationFeeChanged` — so correcting the drift on a live
 * deployment needs no redeploy and no upgrade. This constant only seeds a fresh
 * deploy.
 */
export const CREATION_FEE = ethers.parseEther("0.00053");

export async function deployCore() {
  const [deployer, platform, owner, alice, bob, carol, dave] = await ethers.getSigners();

  // ---- implementations ----------------------------------------------------
  const Token = await ethers.getContractFactory("ReaktorToken");
  const tokenImpl = await Token.deploy();

  const NFT = await ethers.getContractFactory("ReaktorPositionNFT");
  const nftImpl = await NFT.deploy();

  const Curve = await ethers.getContractFactory("ReaktorCurve");
  const curveImpl = await Curve.deploy();

  const Vault = await ethers.getContractFactory("ReaktorVault");
  const vaultImpl = await Vault.deploy();

  // ---- timelock: 48h minimum delay on beacon upgrades (brief §0.5) --------
  const Timelock = await ethers.getContractFactory("ReaktorTimelock");
  const timelock = await Timelock.deploy(
    48 * 60 * 60,
    [await owner.getAddress()],
    [await owner.getAddress()],
    await owner.getAddress()
  );

  // ---- beacons owned by the timelock --------------------------------------
  const Beacon = await ethers.getContractFactory("ReaktorBeacon");
  const curveBeacon = await Beacon.deploy(
    await curveImpl.getAddress(),
    await timelock.getAddress(),
    "curve"
  );
  const vaultBeacon = await Beacon.deploy(
    await vaultImpl.getAddress(),
    await timelock.getAddress(),
    "vault"
  );

  // ---- factory behind a UUPS proxy ----------------------------------------
  const Factory = await ethers.getContractFactory("ReaktorFactory");
  const factory = await upgrades.deployProxy(
    Factory,
    [
      await owner.getAddress(),
      await platform.getAddress(),
      CREATION_FEE,
      await tokenImpl.getAddress(),
      await nftImpl.getAddress(),
      await curveBeacon.getAddress(),
      await vaultBeacon.getAddress(),
      VIRTUAL_ETH,
      VIRTUAL_TOKENS,
      GRAD_MCAP_ETH,
    ],
    { kind: "uups", unsafeAllow: ["constructor"] }
  );

  return {
    deployer, platform, owner, alice, bob, carol, dave,
    tokenImpl, nftImpl, curveImpl, vaultImpl,
    timelock, curveBeacon, vaultBeacon, factory,
  };
}

/** Launch one token and return its wired trio. */
export async function launchToken(
  factory: any,
  creator: Signer,
  creatorFeeBps = 2500n,
  initialBuyETH = 0n,
  totalFeeBps = 100n
) {
  // CO3 made createToken an overloaded pair, so ethers cannot resolve it by
  // bare name any more — every JS caller must name the full signature.
  const tx = await factory
    .connect(creator)
    ["createToken(string,string,string,uint256,uint256,uint256)"]("Test", "TST", "ipfs://meta", creatorFeeBps, initialBuyETH, totalFeeBps, {
      value: CREATION_FEE + initialBuyETH,
    });
  const rc = await tx.wait();

  const ev = rc!.logs
    .map((l: any) => {
      try { return factory.interface.parseLog(l); } catch { return null; }
    })
    .find((e: any) => e && e.name === "TokenCreated");

  const token = await ethers.getContractAt("ReaktorToken", ev!.args.token);
  const curve = await ethers.getContractAt("ReaktorCurve", ev!.args.curve);
  const vault = await ethers.getContractAt("ReaktorVault", ev!.args.vault);
  const nft = await ethers.getContractAt("ReaktorPositionNFT", ev!.args.nft);

  return { token, curve, vault, nft };
}


/**
 * Buy enough to graduate, whatever the calibration currently is.
 *
 * Tests used to hardcode "two buys of 2 ETH", which worked only while the raise
 * happened to be 2.2222 ETH. Re-anchoring graduation from 11 to 23.5 ETH
 * doubled the raise and broke fourteen tests at once — none of which were
 * actually about the amount.
 *
 * The curve refunds whatever a graduating buy does not need (the exact-fill
 * path), so sending a deliberately oversized amount is exact, not wasteful:
 * the buyer is charged only what filled the curve.
 */
export async function fillCurve(curve: any, buyer: Signer) {
  if (await curve.graduated()) return;
  await curve.connect(buyer).buy(0n, { value: ethers.parseEther("50") });
}

/**
 * An amount that comfortably clears the gross raise (R / 0.99) in TWO buys,
 * for tests that need two distinct holders rather than one.
 */
export const HALF_FILL = ethers.parseEther("3");
