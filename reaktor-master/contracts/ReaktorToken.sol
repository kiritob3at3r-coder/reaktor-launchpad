// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.26;

import { Initializable } from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import { IReaktorFactory, IReaktorVault } from "./interfaces/IReaktor.sol";

/**
 * @title  ReaktorToken
 * @notice The launched ERC-20. Transfer logic is welded to the holder-position
 *         lifecycle (spec §2, §10).
 *
 * @dev    DELIBERATELY IMMUTABLE. Deployed as an EIP-1167 minimal clone with no
 *         proxy admin and no upgrade path (brief §0.5): an upgradeable ERC-20 is
 *         a rug flag and gets filtered by sniffers. Fixes ship as a new
 *         implementation for NEW launches only.
 *
 *         ERC-20 is implemented inline rather than inherited from OZ because
 *         `_update` must call into the vault on every single transfer and we
 *         want that hot path to be as tight and as auditable as possible
 *         (brief §4: "keep the transfer-hook gas TIGHT").
 */
contract ReaktorToken is Initializable {
    // ---------------------------------------------------------------- ERC20

    string public name;
    string public symbol;
    uint8 public constant decimals = 18;

    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    // ---------------------------------------------------------------- reaktor

    /// @notice 1B fixed supply, zero team allocation (spec §17).
    uint256 public constant TOTAL_SUPPLY = 1_000_000_000e18;

    /// @notice 800M sellable on the bonding curve (spec §17).
    uint256 public constant CURVE_SUPPLY = 800_000_000e18;

    /// @notice 200M reserved to seed the locked LP at graduation (spec §17).
    uint256 public constant LP_RESERVE = 200_000_000e18;

    string public metadataURI;
    address public curve;
    address public vault;
    IReaktorFactory public factory;

    error ZeroAddress();
    error InsufficientBalance();
    error InsufficientAllowance();

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(
        string calldata name_,
        string calldata symbol_,
        string calldata metadataURI_,
        address curve_,
        address vault_
    ) external initializer {
        if (curve_ == address(0) || vault_ == address(0)) revert ZeroAddress();

        name = name_;
        symbol = symbol_;
        metadataURI = metadataURI_;
        curve = curve_;
        vault = vault_;
        factory = IReaktorFactory(msg.sender);

        // Entire supply starts on the curve: 800M sellable + 200M held back for
        // LP, which the migrator pulls at graduation.
        totalSupply = TOTAL_SUPPLY;
        balanceOf[curve_] = TOTAL_SUPPLY;
        emit Transfer(address(0), curve_, TOTAL_SUPPLY);
    }

    // ---------------------------------------------------------------- ERC20 API

    function approve(address spender, uint256 value) external returns (bool) {
        allowance[msg.sender][spender] = value;
        emit Approval(msg.sender, spender, value);
        return true;
    }

    function transfer(address to, uint256 value) external returns (bool) {
        _transfer(msg.sender, to, value);
        return true;
    }

    function transferFrom(address from, address to, uint256 value) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        if (allowed != type(uint256).max) {
            if (allowed < value) revert InsufficientAllowance();
            unchecked {
                allowance[from][msg.sender] = allowed - value;
            }
        }
        _transfer(from, to, value);
        return true;
    }

    /**
     * @dev The one genuinely custom piece in the whole system (spec §13.2).
     *
     *      Position rules, exactly as specced:
     *        - Tokens leaving the CURVE or the POOL are a genuine BUY -> the
     *          receiver's position refreshes/mints at the current multiplier.
     *        - Everything else, including ordinary wallet-to-wallet sends, is
     *          NOT a buy. The receiver gets tokens but no rank, which is what
     *          stops rank being smuggled between wallets (invariant 5).
     *        - The sender always reduces proportionally (spec §8).
     */
    function _transfer(address from, address to, uint256 value) internal {
        if (to == address(0)) revert ZeroAddress();

        uint256 fromBal = balanceOf[from];
        if (fromBal < value) revert InsufficientBalance();

        unchecked {
            balanceOf[from] = fromBal - value;
        }
        balanceOf[to] += value;

        emit Transfer(from, to, value);

        IReaktorVault v = IReaktorVault(vault);
        bool isBuy = _isLiquiditySource(from);

        // Sender side: never a buy. Proportional reduction / exit.
        v.onBalanceChange(from, balanceOf[from], false);
        // Receiver side: a buy only if the tokens came out of a liquidity venue.
        v.onBalanceChange(to, balanceOf[to], isBuy);
    }

    /**
     * @notice Permanently destroy tokens held by the caller, reducing supply.
     *
     * @dev    Change Order 02, Ruling G. Exists for exactly one caller in
     *         practice: the migrator, disposing of LP-reserve tokens left over
     *         when a hostile front-run forces the pool open at a price where
     *         our ETH cannot absorb all 200M.
     *
     *         Burning rather than banking them is deliberate. Those tokens must
     *         never reach the vault (ETH-only accounting — the platform never
     *         holds the meme bag, spec §9) and must never sit stranded in the
     *         migrator or locker, where they would be a permanent unexplained
     *         balance and a phantom overhang on the chart. Burning is the only
     *         disposal that leaves no counterparty and no discretion.
     *
     *         `_transfer` rejects address(0), so this is the sole burn path and
     *         is deliberately explicit rather than a magic-address convention.
     */
    function burn(uint256 value) external {
        uint256 bal = balanceOf[msg.sender];
        if (bal < value) revert InsufficientBalance();

        unchecked {
            balanceOf[msg.sender] = bal - value;
        }
        totalSupply -= value;

        emit Transfer(msg.sender, address(0), value);

        // Keep the burner's position honest: a burn is a balance reduction, so
        // it must reduce rank exactly like a sell. Rank-exempt callers (the
        // migrator) no-op here.
        IReaktorVault(vault).onBalanceChange(msg.sender, balanceOf[msg.sender], false);
    }

    /**
     * @dev Venues whose outflow counts as a genuine acquisition.
     *
     *      Post-graduation this MUST be the v4 PoolManager, not the hook: in v4
     *      all swap settlement flows through the singleton PoolManager and the
     *      hook never custodies tokens. Checking the hook here would silently
     *      fail to mint a position for every single post-graduation buyer.
     */
    function _isLiquiditySource(address from) internal view returns (bool) {
        if (from == curve) return true;
        address pm = factory.poolManager();
        if (pm != address(0) && from == pm) return true;
        return false;
    }
}
