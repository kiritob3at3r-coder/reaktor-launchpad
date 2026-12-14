// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.26;

import { BaseHook } from "@uniswap/v4-periphery/src/utils/BaseHook.sol";
import { Hooks } from "@uniswap/v4-core/src/libraries/Hooks.sol";
import { IPoolManager } from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import { PoolKey } from "@uniswap/v4-core/src/types/PoolKey.sol";
import { BalanceDelta } from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import { SwapParams } from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {
    BeforeSwapDelta, BeforeSwapDeltaLibrary, toBeforeSwapDelta
} from "@uniswap/v4-core/src/types/BeforeSwapDelta.sol";
import { Currency } from "@uniswap/v4-core/src/types/Currency.sol";

import { IReaktorFactory, IReaktorVault } from "./interfaces/IReaktor.sol";
import { ReaktorFees } from "./libraries/ReaktorFees.sol";

/**
 * @title  ReaktorHook
 * @notice Phase-2 fee source: skims 1% of the ETH leg of every pool swap and
 *         forwards it to the token's vault (spec §10, §18).
 *
 * @dev ---------------------------------------------------------------------
 *      WHY THIS TAKES BOTH beforeSwap AND afterSwap
 *      ---------------------------------------------------------------------
 *      This was originally an afterSwap-only hook. Integration testing against
 *      the REAL deployed PoolManager rejected it with `CurrencyNotSettled()`,
 *      and the reason is structural, not a coding slip:
 *
 *      v4's `afterSwapReturnDelta` can only take a cut of the **unspecified**
 *      currency of the swap. Which currency that is depends on the swap type:
 *
 *          specifiedTokenIs0 = (amountSpecified < 0) == zeroForOne
 *
 *      For an ETH/token pool with ETH as currency0 that gives:
 *
 *        | swap                        | specified | ETH is      | usable hook |
 *        |-----------------------------|-----------|-------------|-------------|
 *        | exact-IN  ETH  -> token     | ETH       | specified   | beforeSwap  |
 *        | exact-IN  token -> ETH      | token     | unspecified | afterSwap   |
 *        | exact-OUT ETH  -> token     | token     | unspecified | afterSwap   |
 *        | exact-OUT token -> ETH      | ETH       | specified   | beforeSwap  |
 *
 *      So an afterSwap-only hook can charge in ETH for only HALF the swap
 *      types; for the other half v4 would force the fee into the meme token.
 *      That directly violates spec §9 ("never in the token, so the platform
 *      never holds a dying meme bag") and would break the vault's ETH-only
 *      accounting.
 *
 *      The fix: take the fee on whichever side ETH lands on. `beforeSwap`
 *      handles the cases where ETH is the specified currency, `afterSwap`
 *      handles the rest. Every swap pays exactly 1%, always in ETH, and the
 *      vault never sees a token.
 *
 *      ---------------------------------------------------------------------
 *      STILL THIN
 *      ---------------------------------------------------------------------
 *      No accounting state, no loops, no storage writes. One `take` plus one
 *      `routeFee` per swap. All accounting stays in the vault, off the hot
 *      path (spec §10).
 *
 *      ---------------------------------------------------------------------
 *      THE POOL IS 0% FEE  (Change Order 01, Ruling E)
 *      ---------------------------------------------------------------------
 *      This hook is the ONLY fee. The pool tier is a static 0, so a trader pays
 *      exactly 1% pre- and post-graduation and nothing ever stacks. It also
 *      means third-party LPs have no fee incentive to join the permissionless
 *      pool, so hook capture is unaffected by outside liquidity.
 *
 *      ---------------------------------------------------------------------
 *      ADDRESS MINING
 *      ---------------------------------------------------------------------
 *      v4 encodes permissions in the low 14 bits of the hook's own address, so
 *      this must be deployed to a mined CREATE2 address. Required bits:
 *          BEFORE_SWAP (1<<7) | AFTER_SWAP (1<<6)
 *        | BEFORE_SWAP_RETURNS_DELTA (1<<3) | AFTER_SWAP_RETURNS_DELTA (1<<2)
 *        = 0xCC (204)
 */
contract ReaktorHook is BaseHook {
    using BeforeSwapDeltaLibrary for BeforeSwapDelta;

    /// @notice 1% total, identical to the curve. Never stacked (spec §4).
    /**
     * @dev CO3: the fee is per-token now, read from the factory registry — the
     *      SAME registry the curve reads, so a token charges the same rate
     *      before and after graduation by construction rather than by two
     *      constants that happen to match.
     *
     *      A token configured at 0 pays a TRUE 0% here. The curve's 0.75 bps
     *      platform floor is a curve-phase charge only (CO3 §1.3) and is
     *      deliberately NOT reproduced in the pool.
     */
    uint128 private constant BPS = 10_000;

    IReaktorFactory public immutable factory;

    event SwapFeeSkimmed(address indexed token, uint256 fee, uint256 volume, bool takenBefore);

    constructor(IPoolManager manager_, address factory_) BaseHook(manager_) {
        factory = IReaktorFactory(factory_);
    }

    function getHookPermissions() public pure override returns (Hooks.Permissions memory) {
        return Hooks.Permissions({
            beforeInitialize: false,
            afterInitialize: false,
            beforeAddLiquidity: false,
            afterAddLiquidity: false,
            beforeRemoveLiquidity: false,
            afterRemoveLiquidity: false,
            beforeSwap: true,
            afterSwap: true,
            beforeDonate: false,
            afterDonate: false,
            beforeSwapReturnDelta: true,
            afterSwapReturnDelta: true,
            afterAddLiquidityReturnDelta: false,
            afterRemoveLiquidityReturnDelta: false
        });
    }

    /// @dev True when currency0 (native ETH) is the swap's SPECIFIED currency.
    function _ethIsSpecified(SwapParams calldata p) private pure returns (bool) {
        return (p.amountSpecified < 0) == p.zeroForOne;
    }

    /**
     * @dev Handles the two swap types where ETH is the specified currency.
     *      Takes 1% of the specified amount in ETH and reports it as a
     *      specified-side delta, which shrinks the amount actually swapped.
     */
    function _beforeSwap(address, PoolKey calldata key, SwapParams calldata params, bytes calldata)
        internal
        override
        returns (bytes4, BeforeSwapDelta, uint24)
    {
        if (!_ethIsSpecified(params)) {
            return (BaseHook.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, 0);
        }

        (address vault, uint256 feePips) = _configFor(key);
        if (vault == address(0)) {
            return (BaseHook.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, 0);
        }

        uint256 amount = params.amountSpecified < 0
            ? uint256(-params.amountSpecified)
            : uint256(params.amountSpecified);

        uint256 fee = ReaktorFees.apply_(amount, feePips);

        /**
         * Zero fee — either a 0% token, or a trade too small to round to a wei.
         * Report a ZERO delta and touch nothing in the pool's accounting: this
         * is the "passes through untouched" path of CO3 §1.3, and a zero
         * BeforeSwapDelta is the canonical way v4 expresses "I took nothing".
         *
         * The volume is STILL routed, so rank dilution keeps running on a token
         * that never pays a holder fee (CO3 §1.4). Routing carries no value, so
         * it moves no ETH and the vault emits no event for it.
         */
        if (fee == 0) {
            if (amount > 0) IReaktorVault(vault).routeFee(amount);
            return (BaseHook.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, 0);
        }

        // Pull the fee as native ETH; the returned specified-delta credits it
        // back so the pool's books balance.
        poolManager.take(key.currency0, address(this), fee);
        IReaktorVault(vault).routeFee{ value: fee }(amount);

        emit SwapFeeSkimmed(Currency.unwrap(key.currency1), fee, amount, true);

        return (
            BaseHook.beforeSwap.selector,
            toBeforeSwapDelta(int128(uint128(fee)), 0),
            0
        );
    }

    /**
     * @dev Handles the two swap types where ETH is the UNSPECIFIED currency.
     *      Takes 1% of the ETH actually moved and reports it as the
     *      unspecified-side delta.
     */
    function _afterSwap(
        address,
        PoolKey calldata key,
        SwapParams calldata params,
        BalanceDelta delta,
        bytes calldata
    ) internal override returns (bytes4, int128) {
        if (_ethIsSpecified(params)) return (BaseHook.afterSwap.selector, 0);

        (address vault, uint256 feePips) = _configFor(key);
        if (vault == address(0)) return (BaseHook.afterSwap.selector, 0);

        int128 amount0 = delta.amount0();
        uint256 volume = amount0 < 0 ? uint256(uint128(-amount0)) : uint256(uint128(amount0));
        if (volume == 0) return (BaseHook.afterSwap.selector, 0);

        uint256 fee = ReaktorFees.apply_(volume, feePips);
        // Same as beforeSwap: a zero delta is a valid, untouched swap. Volume
        // still drives dilution.
        if (fee == 0) {
            IReaktorVault(vault).routeFee(volume);
            return (BaseHook.afterSwap.selector, 0);
        }

        poolManager.take(key.currency0, address(this), fee);
        IReaktorVault(vault).routeFee{ value: fee }(volume);

        emit SwapFeeSkimmed(Currency.unwrap(key.currency1), fee, volume, false);

        return (BaseHook.afterSwap.selector, int128(uint128(fee)));
    }

    /// @dev One call for both, so the hot path costs one cold account access.
    function _configFor(PoolKey calldata key) private view returns (address, uint256) {
        return factory.feeConfigFor(Currency.unwrap(key.currency1));
    }

    receive() external payable { }
}
