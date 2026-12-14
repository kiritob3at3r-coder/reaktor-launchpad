// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.26;

/**
 * @notice Single source of truth for platform-level config (brief §3).
 * @dev    Every other contract reads the fee recipient from the factory so the
 *         platform wallet can be rotated by touching ONE storage slot, with no
 *         redeploys anywhere.
 */
interface IReaktorFactory {
    function platformWallet() external view returns (address);
    function creationFeeWei() external view returns (uint256);
    function curveForToken(address token) external view returns (address);
    function vaultForToken(address token) external view returns (address);
    function migrator() external view returns (address);
    function hook() external view returns (address);
    function poolManager() external view returns (address);
    function isReaktorToken(address token) external view returns (bool);

    /// @notice Per-token trading fee in pips (1e-6). Fixed at creation, no setter.
    function tradeFeePipsFor(address token) external view returns (uint256);

    /// @notice Vault + fee in a single call, for the hook's hot path.
    function feeConfigFor(address token) external view returns (address vault, uint256 feePips);
}

/**
 * @notice Per-token fee vault. Isolated blast radius per spec §10.
 */
interface IReaktorVault {
    /// @notice Route a fee in ETH into the vault, recording trade volume.
    /// @dev    `volume` drives the global multiplier M; `msg.value` is the fee.
    function routeFee(uint256 volume) external payable;

    /// @notice Route a platform-ONLY fee (the 0% token's curve floor, CO3 §1.3).
    /// @dev    Bypasses the split entirely: 100% to the platform. There is no
    ///         creator or holder share to pay on a token with no fee.
    function routePlatformFee(uint256 volume) external payable;

    /// @notice Refresh (buy) or reduce (sell/transfer-out) a holder position.
    function onBalanceChange(address holder, uint256 newBalance, bool isBuy) external;

    function claim() external returns (uint256);
    function pendingOf(address holder) external view returns (uint256);
    function pointsOf(address holder) external view returns (uint256);
    function totalPoints() external view returns (uint256);
    function creatorFeeBps() external view returns (uint256);
}

interface IReaktorCurve {
    function buy(uint256 minTokensOut) external payable returns (uint256 tokensOut);
    function sell(uint256 tokenAmount, uint256 minEthOut) external returns (uint256 ethOut);
    function graduated() external view returns (bool);
    function migrate() external;
}

interface IReaktorToken {
    function initialize(
        string calldata name_,
        string calldata symbol_,
        string calldata metadataURI_,
        address curve_,
        address vault_
    ) external;
    function curve() external view returns (address);
    function vault() external view returns (address);
}

interface IReaktorPositionNFT {
    function mintTo(address holder) external returns (uint256 tokenId);
    function burnFrom(address holder) external;
    function tokenIdOf(address holder) external view returns (uint256);
}

interface IReaktorMigrator {
    /// @notice Seed the v4 pool and permanently lock the full-range position.
    function migrate(address token, uint256 tokenAmount) external payable;

    /**
     * @notice The hook address this migrator bakes into every PoolKey it builds.
     * @dev    CO5 C1. It is `immutable` on the migrator, which is what makes it
     *         usable as a consistency anchor: the hook encoded in EVERY pool
     *         this migrator has ever opened is exactly this value, so the
     *         factory can refuse a hook that disagrees with it rather than
     *         discovering the disagreement when swaps start reverting.
     */
    function hook() external view returns (address);

    /// @notice The locker this migrator hands its LP positions to.
    function locker() external view returns (address);
}

interface IReaktorLockerPairing {
    /// @notice The one migrator this locker will accept positions from.
    /// @dev    `immutable` on the locker — see ReaktorFactory.setMigrator.
    function migrator() external view returns (address);
}

interface IReaktorLocker {
    /// @notice Sweep donations/dust accrued to the locked position into the
    ///         token's vault. Post-Ruling-E the pool is 0% fee, so this is a
    ///         rescue path, not a revenue path. No withdraw for principal exists.
    function skim(address token) external;

    /// @notice Bookkeeping-only registration of a permanently locked position.
    function lockPosition(address token, uint256 tokenId, address vault) external;
}
