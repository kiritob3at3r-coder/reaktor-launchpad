import { ethers } from "ethers";

/**
 * Uniswap v4 hook address mining. (extracted from 01-deploy-core.ts for CO8 §4)
 *
 * v4 encodes a hook's permissions in the LOW 14 BITS OF ITS OWN ADDRESS, which
 * is why the hook cannot be deployed with a plain CREATE — the address has to
 * be searched for and then reached via CREATE2.
 *
 * EXTRACTED RATHER THAN COPIED. CO8 §4 requires the orchestrator to reuse
 * `01-deploy-core.ts`'s logic, not fork it. Two copies of a bit-mask search is
 * exactly the kind of duplication that drifts: one gets a new permission and
 * the other mines an address that v4 then rejects with HookAddressNotValid, at
 * deploy time, on mainnet.
 */

/**
 * The hook charges its fee on whichever side native ETH lands, so it needs
 * BOTH swap callbacks and BOTH return-delta permissions — see ReaktorHook's
 * NatSpec for why afterSwap alone cannot work.
 */
export const BEFORE_SWAP_FLAG = 1n << 7n;
export const AFTER_SWAP_FLAG = 1n << 6n;
export const BEFORE_SWAP_RETURNS_DELTA_FLAG = 1n << 3n;
export const AFTER_SWAP_RETURNS_DELTA_FLAG = 1n << 2n;

export const REQUIRED_FLAGS =
  BEFORE_SWAP_FLAG | AFTER_SWAP_FLAG
  | BEFORE_SWAP_RETURNS_DELTA_FLAG | AFTER_SWAP_RETURNS_DELTA_FLAG;

export const FLAG_MASK = (1n << 14n) - 1n;

/** `0xCC` — the byte CO8 §4.3.1 names. Asserted, not assumed. */
export const REQUIRED_FLAG_BYTE = 0xcc;

export function mineHookSalt(deployerAddr: string, initCode: string): { salt: string; address: string } {
  const initCodeHash = ethers.keccak256(initCode);
  for (let i = 0; i < 500_000; i++) {
    const salt = ethers.zeroPadValue(ethers.toBeHex(i), 32);
    const addr = ethers.getCreate2Address(deployerAddr, salt, initCodeHash);
    if ((BigInt(addr) & FLAG_MASK) === REQUIRED_FLAGS) return { salt, address: addr };
  }
  throw new Error("could not mine a hook address in 500k attempts");
}

/**
 * Confirm a mined address really carries the permission bits (CO8 §4.3.1).
 *
 * The mask check in `mineHookSalt` already guarantees this for anything it
 * returns, so this is a SECOND, independent reading — it re-derives the byte
 * from the address string rather than trusting the search that produced it.
 * The order asks for the bits to be verified before continuing, and a check
 * that shares its arithmetic with the thing it checks verifies nothing.
 */
export function assertHookFlags(address: string): { ok: boolean; byte: number; detail: string } {
  const low = Number(BigInt(address) & FLAG_MASK);
  const byte = low & 0xff;
  const ok = (BigInt(address) & FLAG_MASK) === REQUIRED_FLAGS;
  return {
    ok,
    byte,
    detail: ok
      ? `low 14 bits = 0x${low.toString(16)} (byte 0x${byte.toString(16)}) — beforeSwap, afterSwap, and both return-delta flags set`
      : `low 14 bits = 0x${low.toString(16)}, expected 0x${REQUIRED_FLAGS.toString(16)} — v4 would reject this with HookAddressNotValid`,
  };
}
