// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.26;

/**
 * @title  ReaktorLocker
 * @notice Permanent home for graduated LP positions.
 *
 * @dev ---------------------------------------------------------------------
 *      READ THIS BEFORE EDITING
 *      ---------------------------------------------------------------------
 *      NO PROXY. IMMUTABLE. EVER. (brief §0.5)
 *
 *      "The code that could move the LP does not exist" IS the product. A proxy
 *      here — or any owner, any rescue hook, any sweep, any delegatecall —
 *      deletes the unruggable pitch entirely.
 *
 *      This contract therefore has, by deliberate construction:
 *        - no owner, no admin, no roles
 *        - no withdraw, no transfer, no rescue, no selfdestruct
 *        - no delegatecall, no arbitrary external call
 *        - no upgrade path of any kind
 *
 *      The ONLY external mutating function that moves value is `skim`, which
 *      can forward donations/dust accrued to the position into the token's
 *      vault and nothing else. It cannot move the position itself.
 *      (Post Ruling E the pool is 0% fee, so the position earns no trading
 *      fees at all — see `skim` for why the path is nonetheless retained.)
 *
 *      Invariant 9 asserts this by scanning the compiled source/bytecode for
 *      any position-moving path. If you add one, that test fails — and it
 *      should.
 */
interface IPositionManagerMin {
    function ownerOf(uint256 tokenId) external view returns (address);
}

contract ReaktorLocker {
    /// @notice The v4 PositionManager holding the NFTs we own.
    address public immutable positionManager;

    /// @notice Migrator is the only address allowed to REGISTER a position.
    /// @dev    Registration records bookkeeping only; it grants no power to
    ///         move anything.
    address public immutable migrator;

    /// @notice token => v4 position token id.
    mapping(address => uint256) public positionOf;
    /// @notice token => vault that receives anything skimmed.
    mapping(address => address) public vaultOf;

    uint256 public lockedCount;

    event PositionLocked(address indexed token, uint256 indexed tokenId, address vault);
    event Skimmed(address indexed token, uint256 amount);

    error OnlyMigrator();
    error AlreadyLocked();
    error NotLocked();

    constructor(address positionManager_, address migrator_) {
        positionManager = positionManager_;
        migrator = migrator_;
    }

    /**
     * @notice Record a position that has just been transferred here forever.
     * @dev    Bookkeeping only. There is no counterpart function that can send
     *         the position back out.
     */
    function lockPosition(address token, uint256 tokenId, address vault) external {
        if (msg.sender != migrator) revert OnlyMigrator();
        if (positionOf[token] != 0) revert AlreadyLocked();
        positionOf[token] = tokenId;
        vaultOf[token] = vault;
        lockedCount++;
        emit PositionLocked(token, tokenId, vault);
    }

    /**
     * @notice Sweep anything that has accrued to the locked position into the
     *         token's vault. Callable by anyone.
     *
     * @dev    WHY THIS STILL EXISTS AFTER RULING E
     *         ------------------------------------
     *         Change Order 01 Ruling E moved the pool to a 0% fee tier, so the
     *         locked position earns NO trading fees by design — that revenue
     *         now flows entirely through the hook. Ruling E therefore asks
     *         whether this function should be deleted outright.
     *
     *         It is kept, deliberately, for exactly one reason: v4's
     *         `PoolManager.donate()` is permissionless and credits fee growth
     *         to whatever liquidity is currently in range. Our position is
     *         full-range, so it is ALWAYS in range and can always be donated
     *         to. Rounding dust can land the same way. With no skim path, any
     *         such value would be locked in this contract forever, unreachable
     *         by anyone including the holders it belongs to.
     *
     *         So this is no longer a fee-collection mechanism; it is a
     *         donation/dust rescue. It is deliberately minimal: it takes no
     *         parameters beyond the token, has no caller privileges, and can
     *         send ONLY to the vault registered at lock time.
     *
     *         The underlying v4 call is `DECREASE_LIQUIDITY` with a ZERO
     *         liquidity delta, which by v4's semantics returns only accrued
     *         fee growth and CANNOT touch principal. That property is what
     *         keeps invariant 9 intact, and it is asserted on real v4 bytecode
     *         in test/v4-integration.test.ts.
     */
    function skim(address token) external {
        uint256 tokenId = positionOf[token];
        if (tokenId == 0) revert NotLocked();

        address vault = vaultOf[token];
        uint256 before = address(this).balance;

        _collect(tokenId);

        uint256 gained = address(this).balance - before;
        if (gained > 0) {
            // Forward to the vault; it credits the holder pool on receive().
            (bool ok,) = payable(vault).call{ value: gained }("");
            require(ok, "forward failed");
            emit Skimmed(token, gained);
        }
    }

    /**
     * @dev Isolated so the v4-specific encoding is reviewable in one place.
     *      Deliberately NOT a generic call: the target is the immutable
     *      positionManager and the action is fixed.
     */
    function _collect(uint256 tokenId) internal {
        // DECREASE_LIQUIDITY with liquidity delta 0 == "take accrued growth
        // only". Principal is untouchable through this path.
        bytes memory actions = abi.encodePacked(uint8(0x01), uint8(0x12)); // DECREASE_LIQUIDITY, TAKE_PAIR
        bytes[] memory params = new bytes[](2);
        params[0] = abi.encode(tokenId, uint256(0), uint128(0), uint128(0), bytes(""));
        params[1] = abi.encode(address(0), address(0), address(this));

        (bool ok,) = positionManager.call(
            abi.encodeWithSignature(
                "modifyLiquidities(bytes,uint256)", abi.encode(actions, params), block.timestamp
            )
        );
        require(ok, "collect failed");
    }

    /// @dev Receives ETH-side donations/dust. No other value path exists.
    receive() external payable { }
}
