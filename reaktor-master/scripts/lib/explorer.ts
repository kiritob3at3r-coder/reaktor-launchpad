/**
 * Where to send a human to LOOK AT an address. Links only.
 *
 * This is the one place in the repo that knows an explorer exists, and it
 * knows it as a base URL from the environment — never as a hostname written
 * into source, and never as an API path.
 *
 * WHY IT IS AN ENV VAR AND NOT A CONSTANT. The chain has outlived three
 * explorers already (our own, then one hosted instance, then another), and
 * each move left a hardcoded hostname behind in a different file. More to the
 * point for v1.1.0: a verifier and an explorer are usually the same vendor, so
 * a hostname in source is indistinguishable, to a grep, from the verification
 * configuration this release deliberately removed. Keeping the host in `.env`
 * means `tools/no-verify-check.ts` can ban every vendor name outright
 * with no carve-out for "but this one is only a link".
 *
 * Unset is a legitimate state: callers get null and omit the link rather than
 * render a dead one. Nothing in the deploy path depends on it.
 */
export const EXPLORER_BASE_URL: string | null =
  (process.env.EXPLORER_BASE_URL ?? "").trim().replace(/\/+$/, "") || null;

export function addressLink(addr: string): string | null {
  return EXPLORER_BASE_URL ? `${EXPLORER_BASE_URL}/address/${addr}` : null;
}

export function txLink(hash: string): string | null {
  return EXPLORER_BASE_URL ? `${EXPLORER_BASE_URL}/tx/${hash}` : null;
}
