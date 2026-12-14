// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.26;

import { IPoolManager } from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import { PoolKey } from "@uniswap/v4-core/src/types/PoolKey.sol";
import { Currency } from "@uniswap/v4-core/src/types/Currency.sol";
import { TickMath } from "@uniswap/v4-core/src/libraries/TickMath.sol";
import { IHooks } from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import { StateLibrary } from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import { PoolId, PoolIdLibrary } from "@uniswap/v4-core/src/types/PoolId.sol";
import { LiquidityAmounts } from "@uniswap/v4-periphery/src/libraries/LiquidityAmounts.sol";

import { IReaktorFactory, IReaktorLocker } from "./interfaces/IReaktor.sol";

interface IERC20Min {
    function transferFrom(address f, address t, uint256 v) external returns (bool);
    function approve(address s, uint256 v) external returns (bool);
    function balanceOf(address a) external view returns (uint256);
}

/// @dev Ruling G: leftover LP-reserve tokens are destroyed, never banked.
interface IERC20Burnable {
    function burn(uint256 value) external;
}

/**
 * @dev Uniswap's PositionManager settles ERC-20s through Permit2, NOT through a
 *      plain transferFrom. A direct token.approve(positionManager, ...) is
 *      silently insufficient and the mint reverts with Permit2's
 *      AllowanceExpired(0). Two approvals are required:
 *        1. ERC-20 approve   token -> Permit2
 *        2. Permit2 approve   (token, spender=positionManager)
 */
interface IPermit2 {
    function approve(address token, address spender, uint160 amount, uint48 expiration) external;
}

interface IPositionManagerMin {
    function modifyLiquidities(bytes calldata unlockData, uint256 deadline) external payable;
    function nextTokenId() external view returns (uint256);
    function transferFrom(address from, address to, uint256 id) external;
}

/**
 * @title  ReaktorMigrator
 * @notice Graduation: seed the v4 pool, lock the LP forever, take the platform's
 *         migration fee in ETH (spec §9.3, §10, §17).
 *
 * @dev ---------------------------------------------------------------------
 *      THE MIGRATION FEE IS ETH-ONLY, BY DESIGN
 *      ---------------------------------------------------------------------
 *      Spec §9.3: 1% of LP value, "taken in ETH only — never in the token, so
 *      the platform never holds a dying meme bag".
 *
 *      Change Order 01, Ruling D: it is deducted from the RAISE at graduation,
 *      not from a per-buy escrow. The old escrow made curve buys cost 2.5%
 *      all-in, violating the spec's "1% total, never stacked" law. Buyers now
 *      pay exactly 1% and the LP simply thins by 1% once, at graduation —
 *      which is the spec's original intent: paid from the raise, buyers never
 *      feel it.
 *
 *      ---------------------------------------------------------------------
 *      UN-STICKABLE (spec §13.3 — second key audit item)
 *      ---------------------------------------------------------------------
 *      The curve calls this inside the graduating buy via `try/catch`. If any
 *      step here reverts, the buy still succeeds and the curve flips to a
 *      permissionless retry. A token can therefore never be stranded, and no
 *      privileged keeper is ever required (invariant 8).
 */
contract ReaktorMigrator {
    using StateLibrary for IPoolManager;
    using PoolIdLibrary for PoolKey;

    /// @notice 1% of the LP value, in ETH, to the platform (spec §9.3).
    uint256 public constant MIGRATION_FEE_BPS = 100;
    uint256 private constant BPS = 10_000;

    /**
     * @notice ZERO fee tier. Full range. Permanently locked.
     *
     * @dev    Change Order 01, Ruling E. Spec §17 originally said a 1% pool
     *         tier while §18 said the hook skims 1% — together that is 2% on
     *         every post-graduation trade, which breaks the spec's own
     *         foundational law ("1% total, never stacked", §4).
     *
     *         Resolution: the HOOK is the only fee, and the pool is created at
     *         a static 0% tier. A trader therefore pays exactly 1% before and
     *         after graduation.
     *
     *         Second-order benefit, and the reason this is strictly better than
     *         splitting the 1%: at a 1% tier, third-party LPs would have an
     *         incentive to join the permissionless full-range pool and siphon
     *         fee revenue away from the holder dividend. At 0% there is no such
     *         incentive, so the hook captures the full 1% for the vault
     *         regardless of who else provides liquidity.
     *
     *         Static 0, NOT the dynamic-fee flag: v4 accepts a plain zero fee,
     *         so there is no reason to take on dynamic-fee machinery.
     */
    uint24 public constant POOL_FEE = 0;
    int24 public constant TICK_SPACING = 200;

    IPoolManager public immutable poolManager;
    IPositionManagerMin public immutable positionManager;
    IPermit2 public immutable permit2;
    IReaktorFactory public immutable factory;
    IReaktorLocker public immutable locker;
    address public immutable hook;

    /// @notice Ruling G: a front-run pool left ETH over; it went to holders.
    event LeftoverEthToHolders(address indexed token, address indexed vault, uint256 amount);
    /// @notice Ruling G: a front-run pool left tokens over; they were burned.
    event LeftoverTokensBurned(address indexed token, uint256 amount);

    event Migrated(
        address indexed token,
        uint256 ethToLp,
        uint256 tokensToLp,
        uint256 migrationFee,
        uint256 positionId
    );

    error OnlyCurve();
    error PoolInitFailed();

    constructor(
        IPoolManager poolManager_,
        IPositionManagerMin positionManager_,
        IPermit2 permit2_,
        IReaktorFactory factory_,
        IReaktorLocker locker_,
        address hook_
    ) {
        poolManager = poolManager_;
        positionManager = positionManager_;
        permit2 = permit2_;
        factory = factory_;
        locker = locker_;
        hook = hook_;
    }

    /**
     * @notice Seed and lock. Called by the token's curve at graduation.
     * @param  token       The graduating token.
     * @param  tokenAmount The 200M LP reserve (spec §17).
     */
    function migrate(address token, uint256 tokenAmount) external payable {
        address curve = factory.curveForToken(token);
        if (msg.sender != curve) revert OnlyCurve();

        // ---- platform migration fee: 1% of the raise, ETH only ------------
        uint256 migrationFee = (msg.value * MIGRATION_FEE_BPS) / BPS;
        uint256 ethForLp = msg.value - migrationFee;

        // Pull the LP reserve from the curve.
        IERC20Min(token).transferFrom(curve, address(this), tokenAmount);

        PoolKey memory key = _poolKey(token);

        // ---- initialise the pool at the graduation price ------------------
        //
        // Pool creation in v4 is PERMISSIONLESS, so anyone can front-run us and
        // create this exact pool first. Treating that as fatal would strand the
        // token forever — confirmed empirically: with a hard revert here, the
        // graduating buy correctly deferred but the permissionless retry then
        // failed on every attempt, which is a stranded token by another name.
        //
        // So a failed initialize is NON-FATAL. Either the pool already exists
        // (fine — we simply seed the existing one) or it genuinely cannot be
        // created, in which case the mint below reverts and the curve falls
        // back to its retry path. Invariant 8 holds either way.
        uint160 sqrtPriceX96 = _sqrtPriceX96(ethForLp, tokenAmount);
        try poolManager.initialize(key, sqrtPriceX96) {
            // freshly created at our intended price
        } catch {
            // already initialised by a third party; seed it as it stands
        }

        // ---- add FULL-RANGE liquidity and mint the position ---------------
        uint256 positionId = positionManager.nextTokenId();

        // Two-step approval through Permit2 — see IPermit2 above. Scoped to the
        // exact amount, and the allowance is consumed by the mint in this same
        // transaction, so nothing durable is left dangling.
        IERC20Min(token).approve(address(permit2), tokenAmount);
        permit2.approve(
            token, address(positionManager), uint160(tokenAmount), type(uint48).max
        );

        _mintFullRange(key, ethForLp, tokenAmount);

        // ---- hand the position to the locker, forever ---------------------
        positionManager.transferFrom(address(this), address(locker), positionId);
        locker.lockPosition(token, positionId, factory.vaultForToken(token));

        if (migrationFee > 0) {
            (bool ok,) = payable(factory.platformWallet()).call{ value: migrationFee }("");
            require(ok, "fee send failed");
        }

        _disposeLeftovers(token);

        emit Migrated(token, ethForLp, tokenAmount, migrationFee, positionId);
    }

    /**
     * @dev Dispose of anything the mint did not consume (Change Order 02,
     *      Ruling G). MUST leave this contract holding nothing.
     *
     *      WHEN THIS IS NON-ZERO
     *      ---------------------
     *      On the normal path: never. Ruling F calibrates the curve so that
     *      0.99*R == 200M * p_exit exactly, i.e. the ETH and the tokens are
     *      precisely balanced at the pool's opening price and both sides are
     *      consumed in full. Anything beyond wei-level rounding here means the
     *      pool was NOT opened at our price — which happens only when a third
     *      party front-ran the pool's creation.
     *
     *      WHERE IT GOES
     *      -------------
     *      ETH    -> the token's vault, via its plain `receive()`. That path
     *                credits the holder pool in full and folds the amount into
     *                the dividend index. Deliberately NOT `routeFee`: routeFee
     *                would slice off the platform and creator shares, and the
     *                ruling says this goes to HOLDERS. A hostile front-run
     *                should pay holders, not the platform.
     *      TOKENS -> burned. They cannot go to the vault (ETH-only accounting)
     *                and must not sit here forever.
     *
     *      Net effect: front-running the pool costs the attacker capital and
     *      donates the imbalance to holders and to supply reduction.
     */
    function _disposeLeftovers(address token) internal {
        uint256 leftoverTokens = IERC20Min(token).balanceOf(address(this));
        if (leftoverTokens > 0) {
            IERC20Burnable(token).burn(leftoverTokens);
            emit LeftoverTokensBurned(token, leftoverTokens);
        }

        uint256 leftoverEth = address(this).balance;
        if (leftoverEth > 0) {
            address vault = factory.vaultForToken(token);
            (bool ok,) = payable(vault).call{ value: leftoverEth }("");
            require(ok, "leftover eth to vault failed");
            emit LeftoverEthToHolders(token, vault, leftoverEth);
        }
    }

    function _poolKey(address token) internal view returns (PoolKey memory) {
        // Native ETH is currency0 (address(0)) and always sorts first, so the
        // ordering requirement currency0 < currency1 is satisfied by design.
        return PoolKey({
            currency0: Currency.wrap(address(0)),
            currency1: Currency.wrap(token),
            fee: POOL_FEE,
            tickSpacing: TICK_SPACING,
            hooks: IHooks(hook)
        });
    }

    /**
     * @dev sqrt(price) * 2^96 where price = amount1/amount0 (tokens per ETH).
     *      Babylonian sqrt is adequate here: this runs exactly once per token
     *      and a 1-wei rounding difference in the initial price is immaterial.
     */
    function _sqrtPriceX96(uint256 amount0, uint256 amount1) internal pure returns (uint160) {
        require(amount0 > 0, "zero eth");
        uint256 ratio = (amount1 << 96) / amount0;
        uint256 s = _sqrt(ratio) << 48;
        require(s >= TickMath.MIN_SQRT_PRICE && s <= TickMath.MAX_SQRT_PRICE, "price range");
        return uint160(s);
    }

    function _sqrt(uint256 x) internal pure returns (uint256 z) {
        if (x == 0) return 0;
        z = (x + 1) / 2;
        uint256 y = x;
        while (z < y) {
            y = z;
            z = (x / z + z) / 2;
        }
        return y;
    }

    /**
     * @dev Mint a full-range position through the v4 PositionManager.
     *      MINT_POSITION (0x02) + SETTLE_PAIR (0x0d) is the canonical action
     *      pair for "create a position and pay for it".
     */
    function _mintFullRange(PoolKey memory key, uint256 ethAmount, uint256 tokenAmount) internal {
        int24 tickLower = (TickMath.MIN_TICK / TICK_SPACING) * TICK_SPACING;
        int24 tickUpper = (TickMath.MAX_TICK / TICK_SPACING) * TICK_SPACING;

        bytes memory actions = abi.encodePacked(uint8(0x02), uint8(0x0d));
        bytes[] memory params = new bytes[](2);

        /**
         * Size the position from the pool's LIVE price, not from our intended
         * ratio.
         *
         * Pool creation in v4 is permissionless, so the pool may already exist
         * at a price a third party chose. Deriving liquidity from our own
         * intended ratio then reverts on settlement (we would owe far more of
         * one side than we hold), and because the curve's retry path has no
         * try/catch, that revert made the token permanently unmigratable —
         * observed directly in the front-run test.
         *
         * Reading slot0 and asking for the largest liquidity our actual
         * balances support means migration succeeds at ANY starting price. A
         * hostile price costs us capital efficiency, never the ability to
         * graduate.
         */
        (uint160 sqrtPriceX96,,,) = poolManager.getSlot0(key.toId());
        uint128 liquidity = LiquidityAmounts.getLiquidityForAmounts(
            sqrtPriceX96,
            TickMath.getSqrtPriceAtTick(tickLower),
            TickMath.getSqrtPriceAtTick(tickUpper),
            ethAmount,
            tokenAmount
        );
        require(liquidity > 0, "no liquidity");

        params[0] = abi.encode(
            key, tickLower, tickUpper, liquidity, ethAmount, tokenAmount, address(this), bytes("")
        );
        params[1] = abi.encode(key.currency0, key.currency1);

        positionManager.modifyLiquidities{ value: ethAmount }(
            abi.encode(actions, params), block.timestamp
        );
    }

    /// @dev Geometric mean is the correct full-range liquidity for a fresh pool.
    function _liquidityFor(uint256 amount0, uint256 amount1) internal pure returns (uint128) {
        uint256 l = _sqrt(amount0 * amount1);
        require(l <= type(uint128).max, "liquidity overflow");
        return uint128(l);
    }

    receive() external payable { }
}
