// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

/**
 * @title  ReaktorFees
 * @notice Fee units and bounds for the per-token trading fee (Change Order 03).
 *
 * WHY A NEW DENOMINATOR
 * ---------------------
 * CO3 §1.3 requires a platform floor of 0.75 bps on the curve when a creator
 * picks a 0% fee. That value is NOT representable in basis points — the whole
 * codebase divided by BPS = 10_000, and 0.75/10_000 truncates to zero. Rounding
 * it to 1 bps would silently overcharge by 33%, and rounding to 0 would delete
 * the floor entirely.
 *
 * So fee RATES are stored in "pips" — hundredths of a basis point, denominator
 * 1e6. Every value the spec names is then exact, with no rounding anywhere:
 *
 *      0.75 bps  =     75 pips     (the platform floor)
 *      1.00 bps  =    100 pips
 *      1.00 %    = 10_000 pips     (100 bps, the default)
 *      1.50 %    = 15_000 pips     (150 bps, the maximum)
 *
 * NOTE THE UNIT SPLIT, IT IS DELIBERATE
 * -------------------------------------
 * Only the trade RATE moved to pips. The SPLIT of a collected fee (platform
 * 0.5% of it, creator <= 25% of it) still divides by BPS, because those are
 * shares of an already-collected amount and every one of them is exact in bps.
 * Mixing the two units up is the obvious way to break this, so the split
 * constants deliberately keep their `_BPS` names and their own denominator.
 *
 * The public API still speaks basis points — `createToken` takes 0..150 bps —
 * because that is what the spec, the UI and every human involved use. The
 * conversion happens once, at creation.
 */
library ReaktorFees {
    /// @notice Denominator for trade fee RATES. 1 pip = 1e-6 = 0.0001%.
    uint256 internal constant FEE_DENOM = 1_000_000;

    /// @notice 1 bps = 100 pips.
    uint256 internal constant PIPS_PER_BPS = 100;

    /// @notice Hard ceiling on a token's total trading fee: 150 bps = 1.5%.
    uint256 internal constant MAX_TOTAL_FEE_BPS = 150;

    /// @notice What `createToken` uses when the caller does not specify.
    uint256 internal constant DEFAULT_TOTAL_FEE_BPS = 100;

    /**
     * @notice Platform-only floor charged on the CURVE by a 0% token.
     * @dev    0.75 bps = 0.5% of the 150 bps maximum: what the platform would
     *         earn from a max-fee token. Applies to curve trades ONLY — after
     *         migration a 0% token trades at a true 0% (CO3 §1.3).
     */
    uint256 internal constant PLATFORM_FLOOR_PIPS = 75;

    /**
     * @notice The rate actually charged on the CURVE for a token configured at
     *         `pips`, applying the 0% floor.
     * @return rate  pips to charge
     * @return floor true when this is the platform-only floor, meaning the
     *               proceeds bypass the normal split and go 100% to the
     *               platform — there is no creator or holder share to pay.
     */
    function curveRate(uint256 pips) internal pure returns (uint256 rate, bool floor) {
        if (pips == 0) return (PLATFORM_FLOOR_PIPS, true);
        return (pips, false);
    }

    /// @notice `amount` * `pips` / 1e6, truncating — never rounds a fee up.
    function apply_(uint256 amount, uint256 pips) internal pure returns (uint256) {
        return (amount * pips) / FEE_DENOM;
    }

    /// @notice bps (as supplied by a creator) -> pips, bounds-checked by caller.
    function bpsToPips(uint256 bps) internal pure returns (uint256) {
        return bps * PIPS_PER_BPS;
    }
}
