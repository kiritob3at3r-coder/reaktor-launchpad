// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.26;

import { SD59x18, sd, exp2 as sdExp2, convert as sdConvert } from "@prb/math/src/SD59x18.sol";

/**
 * @title ReaktorMath
 * @notice Fixed-point helpers for Reaktor's "dilute, never decay" rank math.
 *
 * @dev ---------------------------------------------------------------------
 *      THE MODEL (spec §15 / §16)
 *      ---------------------------------------------------------------------
 *      Iterating holders on-chain is impossible, so nobody is ever decayed.
 *      Instead, *activity mints points at an ever-growing rate*, which dilutes
 *      idle positions. Mathematically identical to decay, O(1) per trade.
 *
 *      Global multiplier M grows with cumulative VOLUME (never with time, so a
 *      quiet coin freezes M and nobody decays):
 *
 *          M(V) = 2 ^ (V / V_HALF)
 *
 *      V_HALF is the volume over which an idle position loses half its weight.
 *      Spec §16 locks V_HALF = 20 x graduation market cap, set per token at
 *      creation so every token feels the same pace regardless of size.
 *
 *      A holder's points are snapshotted at their last buy:
 *
 *          points_i = balance_i * M(V_i)
 *
 *      Their share of the holder pool is points_i / sum(points). Because new
 *      and refreshed buys snapshot a LARGER M, idle holders' share erodes
 *      smoothly without anyone touching their storage.
 *
 *      ---------------------------------------------------------------------
 *      WHY WE STORE THE LOG, NOT M
 *      ---------------------------------------------------------------------
 *      M is exponential in cumulative volume and overflows fast: a token doing
 *      1000x V_HALF in lifetime volume would need 2^1000, far beyond uint256.
 *      So we store only the EXPONENT:
 *
 *          logM = V * WAD / V_HALF        (WAD-scaled log2 units)
 *
 *      logM is a plain ratio, so it stays tiny (a huge token reaches ~1136).
 *      Everything the vault needs is a RATIO between two multipliers, and a
 *      ratio of exponentials is an exponential of a difference:
 *
 *          M_i / M_now = 2 ^ (logM_i - logM_now) = 2 ^ -d,   d >= 0
 *
 *      d is bounded in practice: below the dead threshold the position is
 *      forfeited entirely, so live positions always satisfy d <= LOG2_DEAD.
 *      That keeps every exponentiation inside a tiny, well-conditioned range.
 *
 *      ---------------------------------------------------------------------
 *      WHY PRBMath
 *      ---------------------------------------------------------------------
 *      exp2 on fixed-point numbers is easy to get subtly wrong, and this
 *      function sits directly on the money path. We use the audited PRBMath
 *      SD59x18 exp2 rather than hand-rolling a binary-decomposition table.
 */
library ReaktorMath {
    /// @notice 1.0 in 18-decimal fixed point.
    uint256 internal constant WAD = 1e18;

    /**
     * @notice log2(1 / 0.05) = log2(20). Distance in log2 units at which a
     *         position hits the 5% decay floor (spec §16).
     */
    int256 internal constant LOG2_FLOOR = 4_321928094887362348;

    /**
     * @notice log2(1 / 0.01) = log2(100). Distance at which a position is dead
     *         and forfeits on next touch (spec §16).
     */
    int256 internal constant LOG2_DEAD = 6_643856189774724696;

    /// @notice The 5% floor itself, WAD-scaled (spec §16).
    uint256 internal constant FLOOR_RATIO = 0.05e18;

    /// @notice The 1% dead threshold, WAD-scaled (spec §16).
    uint256 internal constant DEAD_RATIO = 0.01e18;

    error VHalfZero();

    /**
     * @notice Advance the global log-multiplier by a volume increment.
     * @dev    logM += volume * WAD / vHalf. Monotonic, cannot decrease, which
     *         is what guarantees ranks never silently improve.
     * @param  volume Trade volume in the vault's accounting asset (wei of ETH).
     * @param  vHalf  Volume for an idle position to halve, in the same unit.
     * @return delta  Increment to add to logM, WAD-scaled log2 units.
     */
    function logMDelta(uint256 volume, uint256 vHalf) internal pure returns (uint256 delta) {
        if (vHalf == 0) revert VHalfZero();
        // volume and vHalf are both wei-scale; the WAD keeps the ratio precise.
        delta = Math.mulDiv(volume, WAD, vHalf);
    }

    /**
     * @notice Ratio of a snapshotted multiplier to the current one: 2^-d.
     * @dev    Returns WAD for a fresh position (d == 0) and decreases toward 0
     *         as the coin trades on without the holder. NOT floored here —
     *         callers apply the floor explicitly so the clamp is visible at the
     *         call site (see `flooredRatio`).
     * @param  d Distance logM_now - logM_snapshot, WAD-scaled. Must be >= 0.
     * @return ratio WAD-scaled value in (0, WAD].
     */
    function ratio(uint256 d) internal pure returns (uint256) {
        if (d == 0) return WAD;
        // exp2 of a negative exponent; SD59x18 handles the sign natively.
        SD59x18 r = sdExp2(sd(-int256(d)));
        int256 unwrapped = SD59x18.unwrap(r);
        // exp2(-x) for x > 0 is strictly in (0,1); clamp defensively at 0.
        return unwrapped <= 0 ? 0 : uint256(unwrapped);
    }

    /**
     * @notice The decay ratio with the 5% floor applied (spec §16).
     * @dev    "Old loyalists always earn *something* — decayed, not robbed."
     * @param  d Distance in WAD-scaled log2 units.
     * @return WAD-scaled ratio, never below FLOOR_RATIO.
     */
    function flooredRatio(uint256 d) internal pure returns (uint256) {
        if (d >= uint256(LOG2_FLOOR)) return FLOOR_RATIO;
        uint256 r = ratio(d);
        return r < FLOOR_RATIO ? FLOOR_RATIO : r;
    }

    /**
     * @notice Whether a position has decayed past the dead threshold.
     * @dev    Evaluated LAZILY on interaction (spec §15) — there is no cron and
     *         no keeper. At the locked knobs this needs roughly $6.6M of
     *         cumulative volume in total silence, i.e. months of real trading.
     * @param  d Distance in WAD-scaled log2 units.
     */
    function isDead(uint256 d) internal pure returns (bool) {
        return d >= uint256(LOG2_DEAD);
    }
}

/// @dev Minimal mulDiv, lifted to avoid a full OZ Math import in a hot library.
library Math {
    error MathOverflow();

    /**
     * @notice Full-precision a*b/denominator with 512-bit intermediate.
     * @dev    Chinese-remainder / Newton-Raphson method (Remco Bloemen).
     *         Required because balance * WAD routinely exceeds 2^256 / WAD.
     */
    function mulDiv(uint256 x, uint256 y, uint256 denominator) internal pure returns (uint256 result) {
        unchecked {
            uint256 prod0;
            uint256 prod1;
            assembly {
                let mm := mulmod(x, y, not(0))
                prod0 := mul(x, y)
                prod1 := sub(sub(mm, prod0), lt(mm, prod0))
            }

            if (prod1 == 0) {
                if (denominator == 0) revert MathOverflow();
                return prod0 / denominator;
            }

            if (denominator <= prod1) revert MathOverflow();

            uint256 remainder;
            assembly {
                remainder := mulmod(x, y, denominator)
                prod1 := sub(prod1, gt(remainder, prod0))
                prod0 := sub(prod0, remainder)
            }

            uint256 twos = denominator & (0 - denominator);
            assembly {
                denominator := div(denominator, twos)
                prod0 := div(prod0, twos)
                twos := add(div(sub(0, twos), twos), 1)
            }
            prod0 |= prod1 * twos;

            uint256 inverse = (3 * denominator) ^ 2;
            inverse *= 2 - denominator * inverse;
            inverse *= 2 - denominator * inverse;
            inverse *= 2 - denominator * inverse;
            inverse *= 2 - denominator * inverse;
            inverse *= 2 - denominator * inverse;
            inverse *= 2 - denominator * inverse;

            result = prod0 * inverse;
        }
    }
}
