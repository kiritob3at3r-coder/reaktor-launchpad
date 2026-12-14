/**
 * Uniswap v4 on Robinhood Chain (4663).
 *
 * WHY THESE ARE A CHECKED-IN CONSTANT (CO7 §3)
 * --------------------------------------------
 * These are CHAIN facts, not Reaktor state: v4 was deployed by Uniswap, not by
 * us, and the addresses are the same for everyone on the chain. Before CO7 they
 * were read out of the anvil devnet's deployment record, which worked only
 * because that devnet was a byte-for-byte transplant of production's v4 at
 * identical addresses. That record is now archived, and inheriting addresses
 * from an archived artifact is precisely the failure mode CO6 O-1 was about.
 *
 * So they live here, and every one was re-verified against the LIVE production
 * RPC on 2026-09-15 before being written down:
 *
 *     chainId 4663
 *     poolManager      0x8366…0951   24,009 bytes
 *     positionManager  0x58da…4fA7   23,877 bytes
 *     permit2          0x0000…8BA3    9,152 bytes
 *     stateView        0xF333…673b    3,531 bytes
 *     universalRouter  0x8876…0904   24,546 bytes
 *     quoter           0x8Dc1…8F94    6,118 bytes
 *
 * MIRRORCHAIN MIRRORS ROBINHOOD, so the same addresses are expected there —
 * but "expected" is not "confirmed", which is why `assertV4Present` exists and
 * why preflight calls it rather than trusting this file. A constant says where
 * to look; only the chain says what is there.
 */
export const V4_ADDRESSES: Record<string, string> = {
  poolManager:     "0x8366a39CC670B4001A1121B8F6A443A643e40951",
  positionManager: "0x58daec3116aae6D93017bAAea7749052E8a04fA7",
  permit2:         "0x000000000022D473030F116dDEE9F6B43aC78BA3",
  stateView:       "0xF3334192D15450CdD385c8B70e03f9A6bD9E673b",
  universalRouter: "0x8876789976dEcBfCbBbe364623C63652db8C0904",
  quoter:          "0x8Dc178eFB8111BB0973Dd9d722ebeFF267c98F94",
};

/** The four CO7 §3 names in the shape a deployment record stores. */
export const v4Record = () =>
  Object.fromEntries(Object.entries(V4_ADDRESSES).map(([k, address]) => [k, { address }]));

/**
 * Confirm every v4 contract is really there, with real code.
 *
 * Returns the ones that are missing rather than throwing, so a caller can
 * report all six at once instead of one per run.
 */
export async function missingV4(
  getCode: (addr: string) => Promise<string>
): Promise<Array<[string, string]>> {
  const missing: Array<[string, string]> = [];
  for (const [name, addr] of Object.entries(V4_ADDRESSES)) {
    const code = await getCode(addr).catch(() => "0x");
    if (!code || code === "0x") missing.push([name, addr]);
  }
  return missing;
}
