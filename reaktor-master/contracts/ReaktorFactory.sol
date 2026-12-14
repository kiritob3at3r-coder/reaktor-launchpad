// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.26;

import { Initializable } from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import { UUPSUpgradeable } from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import { OwnableUpgradeable } from "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";
import { ReentrancyGuardTransient } from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import { Clones } from "@openzeppelin/contracts/proxy/Clones.sol";
import { BeaconProxy } from "@openzeppelin/contracts/proxy/beacon/BeaconProxy.sol";

import { ReaktorToken } from "./ReaktorToken.sol";
import { ReaktorCurve } from "./ReaktorCurve.sol";
import { ReaktorVault } from "./ReaktorVault.sol";
import { ReaktorPositionNFT } from "./ReaktorPositionNFT.sol";
import { ReaktorFees } from "./libraries/ReaktorFees.sol";
import { IReaktorMigrator, IReaktorLockerPairing } from "./interfaces/IReaktor.sol";

/**
 * @title  ReaktorFactory
 * @notice Atomic launcher and the platform's single source of truth for config.
 *
 * @dev    UUPS proxy (brief §0.5): this contract routes and configures but
 *         never custodies user funds, so it is the one piece that stays freely
 *         upgradeable by the owner.
 *
 *         The fee recipient lives HERE and every other contract reads it from
 *         here (brief §3), so rotating the platform wallet to a hardware-backed
 *         address touches exactly one storage slot and requires no redeploys.
 */
contract ReaktorFactory is
    Initializable,
    OwnableUpgradeable,
    UUPSUpgradeable,
    ReentrancyGuardTransient
{
    // ---------------------------------------------------------------- config

    address public platformWallet;
    address public pendingPlatformWallet;

    uint256 public creationFeeWei;

    address public tokenImplementation;
    address public positionNFTImplementation;
    address public curveBeacon;
    address public vaultBeacon;

    address public migrator;
    address public hook;

    /// @notice Uniswap v4 PoolManager. Tokens leave THIS address on a swap, so
    ///         the token contract needs it to recognise a post-graduation buy.
    address public poolManager;

    /// @notice Virtual reserves handed to each new curve (see ReaktorCurve docs).
    uint256 public virtualEth;
    uint256 public virtualTokens;

    /// @notice V_HALF multiple: spec §16 locks 20x graduation market cap.
    uint256 public vHalfMultiple;

    /// @notice Graduation target in ETH terms, used to derive V_HALF per token.
    uint256 public graduationMcapEth;

    // ---------------------------------------------------------------- registry

    mapping(address => address) public curveForToken;
    mapping(address => address) public vaultForToken;
    mapping(address => address) public nftForToken;
    mapping(address => bool) public isReaktorToken;
    address[] public allTokens;

    /**
     * @notice Per-token trading fee in PIPS (1e-6), fixed forever at creation.
     *
     * @dev    CO3 §1.2 asks for ONE source of truth that both the curve and the
     *         hook read. This is it, and it lives on the factory rather than on
     *         the vault for two reasons:
     *
     *         1. The hook is on the hot path of every post-graduation swap and
     *            already had to call the factory to resolve the vault. Reading
     *            the fee from the vault instead would mean vault-resolve THEN
     *            vault-read — two cold external calls. `feeConfigFor` returns
     *            both in one, so the hook costs no more than it did before.
     *         2. The factory is where every other piece of config already
     *            lives, so there is one place to look and one place to audit.
     *
     *         Written exactly once, inside `createToken`. There is deliberately
     *         no setter anywhere in the system — see `test/co3-fees`.
     *
     *         STORED OFF BY ONE, ON PURPOSE. A fresh mapping slot reads 0, and
     *         0 is also a perfectly legal fee. If the two shared an encoding,
     *         then upgrading this factory — it is UUPS, so it WILL be upgraded
     *         in place — would silently reclassify every token that launched
     *         before CO3 as a 0% token: they would drop from 1% to the 0.75 bps
     *         floor, and their creators and holders would stop earning
     *         entirely, with no event and nothing to notice. Offsetting by one
     *         makes "never written" and "written as zero" distinguishable, and
     *         `tradeFeePipsFor` maps the former back onto the 1% those tokens
     *         launched under.
     */
    mapping(address => uint256) private _tradeFeePipsPlus1;

    // ---------------------------------------------------------------- events

    event TokenCreated(
        address indexed token,
        address indexed curve,
        address indexed vault,
        address nft,
        address creator,
        string name,
        string symbol,
        string metadataURI,
        uint256 creatorFeeBps,
        uint256 vHalf,
        uint256 totalFeeBps
    );
    event PlatformWalletProposed(address indexed proposed);
    event PlatformWalletChanged(address indexed oldWallet, address indexed newWallet);
    event CreationFeeChanged(uint256 oldFee, uint256 newFee);
    event CurveParamsChanged(uint256 virtualEth, uint256 virtualTokens);
    /**
     * @dev CO5 C1 split `PeripheryChanged` into three. One event per address
     *      means a monitor can alert on a hook change — the dangerous one —
     *      without also firing on every unrelated migrator swap.
     */
    event MigratorChanged(address indexed oldMigrator, address indexed newMigrator);
    event HookChanged(address indexed oldHook, address indexed newHook);
    event PoolManagerChanged(address indexed oldPoolManager, address indexed newPoolManager);
    event CurveBoundsChanged(uint256 minGradMcapEth, uint256 maxGradMcapEth);

    // ---------------------------------------------------------------- errors

    error ZeroAddress();
    error CreatorFeeTooHigh();
    error TradeFeeTooHigh();
    error InsufficientCreationFee();
    error InitialBuyTooLarge();
    error NotPendingWallet();
    error TransferFailed();
    /// CO5 C1 — the migrator does not point at the locker we were given.
    error MigratorLockerMismatch(address expected, address actual);
    /// CO5 C1 — the hook disagrees with the one the migrator bakes into PoolKeys.
    error HookMigratorMismatch(address migratorHook, address given);
    /// CO5 C3 — the proposed platform wallet could not receive a 1 wei probe.
    error WalletCannotReceiveEth();
    /// CO5 C3 — the accept call must carry the probe wei.
    error ProbeRequired();
    /// CO5 L6 — curve params outside the documented safe band.
    error ParamOutOfBounds();

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(
        address owner_,
        address platformWallet_,
        uint256 creationFeeWei_,
        address tokenImplementation_,
        address positionNFTImplementation_,
        address curveBeacon_,
        address vaultBeacon_,
        uint256 virtualEth_,
        uint256 virtualTokens_,
        uint256 graduationMcapEth_
    ) external initializer {
        if (owner_ == address(0) || platformWallet_ == address(0)) revert ZeroAddress();

        // NOTE: OZ 5.6's upgradeable UUPSUpgradeable is a straight re-export of
        // the non-upgradeable one and exposes no __UUPSUpgradeable_init().
        // There is nothing to initialise — _authorizeUpgrade is the only hook.
        __Ownable_init(owner_);

        platformWallet = platformWallet_;
        creationFeeWei = creationFeeWei_;
        tokenImplementation = tokenImplementation_;
        positionNFTImplementation = positionNFTImplementation_;
        curveBeacon = curveBeacon_;
        vaultBeacon = vaultBeacon_;
        virtualEth = virtualEth_;
        virtualTokens = virtualTokens_;
        graduationMcapEth = graduationMcapEth_;
        vHalfMultiple = 20; // spec §16
    }

    // ---------------------------------------------------------------- create

    /**
     * @notice Launch a token: clone + wire + register + optional creator buy,
     *         all in ONE transaction (spec §10).
     * @param  creatorFeeBps Creator's slice of the 1% fee, <= 2500 (spec §4).
     *                       Immutable after creation. Dialing it lower sends
     *                       the difference to holders.
     * @param  initialBuyETH Optional atomic first buy, capped at 5% of supply.
     */
    function createToken(
        string calldata name_,
        string calldata symbol_,
        string calldata metadataURI_,
        uint256 creatorFeeBps,
        uint256 initialBuyETH
    ) external payable nonReentrant returns (address token, address curve, address vault) {
        // Solidity has no default arguments, so the default is an overload.
        // Behaviour here is byte-for-byte what it was before CO3.
        return _createToken(
            name_, symbol_, metadataURI_, creatorFeeBps, initialBuyETH,
            ReaktorFees.DEFAULT_TOTAL_FEE_BPS, 0
        );
    }

    /**
     * @notice Launch a token, choosing its trading fee.
     * @param  totalFeeBps Total trading fee, 0..150 (0%..1.5%). IMMUTABLE — no
     *                     setter exists on any contract in the system. Charged
     *                     identically on the curve and, after graduation, by
     *                     the hook. The platform / creator / holder split is a
     *                     share OF this fee and is unchanged.
     *
     *                     Picking 0 is allowed and does not brick anything, but
     *                     read CO3 §1.3: curve trades still pay a 0.75 bps
     *                     platform floor, and the token then has no dividends
     *                     at all, so its NFT mechanic is economically dormant.
     */
    function createToken(
        string calldata name_,
        string calldata symbol_,
        string calldata metadataURI_,
        uint256 creatorFeeBps,
        uint256 initialBuyETH,
        uint256 totalFeeBps
    ) external payable nonReentrant returns (address token, address curve, address vault) {
        return _createToken(
            name_, symbol_, metadataURI_, creatorFeeBps, initialBuyETH, totalFeeBps, 0
        );
    }

    /**
     * @notice Launch a token with a slippage bound on the atomic initial buy.
     *
     * @dev    CO5 C5. The two older overloads pass `minTokensOut = 0`, which is
     *         what they always effectively did — they are unchanged in
     *         behaviour, so no integrator breaks.
     *
     *         On chain 4663 today a bound here changes nothing: the token does
     *         not exist until this transaction, so the curve is fresh and its
     *         price is a pure function of the constants. There is nothing to
     *         front-run. It stops being true the moment `createToken` is reached
     *         through a router, an aggregator, or any contract that batches it
     *         with other calls — at that point the curve state at `buyFor` is no
     *         longer guaranteed fresh. Cheap now, awkward once integrators
     *         exist.
     *
     * @param  minTokensOut Minimum tokens the creator will accept for
     *                      `initialBuyETH`. 0 disables the check.
     */
    function createToken(
        string calldata name_,
        string calldata symbol_,
        string calldata metadataURI_,
        uint256 creatorFeeBps,
        uint256 initialBuyETH,
        uint256 totalFeeBps,
        uint256 minTokensOut
    ) external payable nonReentrant returns (address token, address curve, address vault) {
        return _createToken(
            name_, symbol_, metadataURI_, creatorFeeBps, initialBuyETH, totalFeeBps, minTokensOut
        );
    }

    function _createToken(
        string calldata name_,
        string calldata symbol_,
        string calldata metadataURI_,
        uint256 creatorFeeBps,
        uint256 initialBuyETH,
        uint256 totalFeeBps,
        uint256 minTokensOut
    ) internal returns (address token, address curve, address vault) {
        if (creatorFeeBps > 2_500) revert CreatorFeeTooHigh();
        if (totalFeeBps > ReaktorFees.MAX_TOTAL_FEE_BPS) revert TradeFeeTooHigh();

        uint256 fee = creationFeeWei;
        if (msg.value < fee + initialBuyETH) revert InsufficientCreationFee();

        // ---- deploy the four pieces --------------------------------------
        token = Clones.clone(tokenImplementation);
        address nft = Clones.clone(positionNFTImplementation);
        curve = address(new BeaconProxy(curveBeacon, ""));
        vault = address(new BeaconProxy(vaultBeacon, ""));

        // Register BEFORE initializing so the vault's reads of
        // curveForToken()/vaultForToken() resolve during init.
        curveForToken[token] = curve;
        vaultForToken[token] = vault;
        nftForToken[token] = nft;
        isReaktorToken[token] = true;
        _tradeFeePipsPlus1[token] = ReaktorFees.bpsToPips(totalFeeBps) + 1;
        allTokens.push(token);

        // V_HALF is per token: 20x its graduation market cap (spec §16), so
        // every token feels the same decay pace regardless of size.
        uint256 vHalf = graduationMcapEth * vHalfMultiple;

        ReaktorVault(payable(vault)).initialize(
            address(this), token, msg.sender, nft, creatorFeeBps, vHalf
        );
        ReaktorPositionNFT(nft).initialize(
            string.concat(name_, " Position"), string.concat("r", symbol_), vault
        );
        ReaktorCurve(payable(curve)).initialize(
            address(this),
            token,
            vault,
            virtualEth,
            virtualTokens,
            ReaktorToken(tokenImplementation).CURVE_SUPPLY(),
            ReaktorToken(tokenImplementation).LP_RESERVE()
        );
        ReaktorToken(token).initialize(name_, symbol_, metadataURI_, curve, vault);

        emit TokenCreated(
            token, curve, vault, nft, msg.sender, name_, symbol_, metadataURI_,
            creatorFeeBps, vHalf, totalFeeBps
        );

        // ---- optional atomic creator buy ---------------------------------
        if (initialBuyETH > 0) {
            // buyFor, NOT buy: the tokens must go curve -> creator directly so
            // the transfer registers as a genuine buy and mints the creator a
            // real, decaying holder position (spec §5). Buying into the factory
            // and forwarding would hand over the tokens with no rank at all.
            uint256 bought = ReaktorCurve(payable(curve)).buyFor{ value: initialBuyETH }(
                msg.sender, minTokensOut
            );

            // Hard 5% ceiling (spec §5 / invariant 6). Enforced in-contract
            // rather than trusted to the frontend.
            uint256 cap = ReaktorToken(token).TOTAL_SUPPLY() / 20;
            if (bought > cap) revert InitialBuyTooLarge();
        }

        /**
         * CO5 C4 — the creation fee is paid LAST, after the initial buy and the
         * 5% cap check.
         *
         * It used to be paid immediately after deployment, which handed control
         * to the platform wallet while the token was half-created: registered
         * in `allTokens`, `isReaktorToken` and `curveForToken`, initialised, but
         * before the buy and before the cap. `_createToken` carries no
         * reentrancy guard of its own, so a platform wallet that is a contract
         * ran inside that window.
         *
         * No exploit was found through it — everything reachable there is
         * either already final or gets reverted with the outer call. But it was
         * an unwritten trust assumption that would survive the platform wallet
         * becoming a "smart" treasury contract without anyone re-deriving it.
         * Moving the send to the end is checks-effects-interactions, costs
         * nothing, and removes the assumption entirely.
         */
        if (fee > 0) _send(platformWallet, fee);

        // Refund any excess.
        uint256 spent = fee + initialBuyETH;
        if (msg.value > spent) _send(msg.sender, msg.value - spent);
    }

    // ---------------------------------------------------------------- admin

    /**
     * @notice Two-step platform wallet rotation (brief §3, invariant 10).
     * @dev    Two-step so a typo cannot brick the platform's entire revenue.
     */
    function proposePlatformWallet(address next) external onlyOwner {
        if (next == address(0)) revert ZeroAddress();
        pendingPlatformWallet = next;
        emit PlatformWalletProposed(next);
    }

    /**
     * @notice Accept the platform-wallet role, PROVING this address can receive
     *         ETH (CO5 C3).
     *
     * @dev    The handshake alone proved the address could TRANSACT, not that it
     *         could RECEIVE. Those are different properties, and the vaults'
     *         sweeps need the second one:
     *
     *           sweepCreator() pays the gas withholding to platformWallet
     *           BEFORE paying the creator, and _send reverts the whole call on
     *           failure. A platform wallet that rejects ETH therefore bricks
     *           `sweepCreator` for EVERY token in the system at once.
     *
     *         So the accept call carries a 1 wei probe and we send it straight
     *         back. Self-funding — the caller's own wei — so the factory needs
     *         no balance and there is nothing to drain.
     *
     *         HONEST LIMITATION, stated rather than glossed: this proves the
     *         address accepts ETH FROM THE FACTORY. Real payouts come from the
     *         VAULTS. A contract with `require(msg.sender == factory)` in its
     *         receive() would pass this and still brick every sweep. Probing
     *         from a vault is not possible here — vaults are per-token and do
     *         not exist yet at rotation time. This closes the accidental case
     *         (an EOA-shaped assumption meeting a contract), not the
     *         deliberately hostile one, and the hostile one is the owner
     *         attacking themselves.
     */
    function acceptPlatformWallet() external payable {
        if (msg.sender != pendingPlatformWallet) revert NotPendingWallet();
        if (msg.value == 0) revert ProbeRequired();

        address old = platformWallet;
        platformWallet = msg.sender;
        pendingPlatformWallet = address(0);
        emit PlatformWalletChanged(old, msg.sender);

        // Effects above, interaction below. The probe is the last thing that
        // happens, so a reverting recipient rolls back the rotation with it.
        (bool ok,) = payable(msg.sender).call{ value: msg.value }("");
        if (!ok) revert WalletCannotReceiveEth();
    }

    function setCreationFee(uint256 next) external onlyOwner {
        emit CreationFeeChanged(creationFeeWei, next);
        creationFeeWei = next;
    }

    /**
     * @notice Recalibrate the curve for NEW tokens. Existing tokens are frozen —
     *         their reserves were copied into their own curve at creation.
     *
     * @dev    CO5 L6 adds bounds. `graduationMcapEth` also sets every new
     *         token's `vHalf` (= gradMcap x vHalfMultiple), and vHalf is the
     *         denominator of the decay clock: a tiny value makes `logM` sprint
     *         and every position on a new token decay absurdly fast. Nothing
     *         BREAKS — audit probe H1 deliberately runs in exactly that regime
     *         and the accounting holds — but "does not break" is not "is
     *         sensible", and an unbounded setter records no intent at all.
     *
     *         The band is deliberately wide. It is a guardrail against a
     *         fat-fingered decimal, not an economic opinion: 0.1 ETH is far
     *         below any plausible pad and 10,000 ETH is far above one.
     */
    uint256 public constant MIN_GRAD_MCAP_ETH = 0.1 ether;
    uint256 public constant MAX_GRAD_MCAP_ETH = 10_000 ether;
    uint256 public constant MIN_VHALF_MULTIPLE = 1;
    uint256 public constant MAX_VHALF_MULTIPLE = 1_000;

    function setCurveParams(uint256 vEth, uint256 vTokens, uint256 gradMcapEth) external onlyOwner {
        if (vEth == 0 || vTokens == 0) revert ParamOutOfBounds();
        if (gradMcapEth < MIN_GRAD_MCAP_ETH || gradMcapEth > MAX_GRAD_MCAP_ETH) {
            revert ParamOutOfBounds();
        }
        virtualEth = vEth;
        virtualTokens = vTokens;
        graduationMcapEth = gradMcapEth;
        emit CurveParamsChanged(vEth, vTokens);
    }

    function setVHalfMultiple(uint256 next) external onlyOwner {
        if (next < MIN_VHALF_MULTIPLE || next > MAX_VHALF_MULTIPLE) revert ParamOutOfBounds();
        vHalfMultiple = next;
    }

    /**
     * ------------------------------------------------------------------------
     * PERIPHERY — CO5 C1. Three addresses, three setters, three failure modes.
     * ------------------------------------------------------------------------
     * These were one `setPeriphery(migrator, hook, poolManager)` call. That was
     * the highest-severity finding in the 2026-08-14 audit, because each of the
     * three has a DIFFERENT silent failure mode and two of them hit tokens that
     * have already graduated — tokens whose liquidity is locked forever and
     * whose holders therefore have no exit:
     *
     *   hook        A v4 PoolKey is immutable and the hook address is part of
     *               its identity, so an existing pool keeps the OLD hook. The
     *               vault authorises fee sources against `factory.hook()`, and
     *               ReaktorHook calls routeFee inside _beforeSwap with NO
     *               try/catch. Point `hook` elsewhere and every swap on every
     *               graduated token reverts, simultaneously and permanently.
     *
     *   poolManager ReaktorToken._isLiquiditySource reads it live. Change it
     *               and post-graduation buyers receive tokens and NO position:
     *               no NFT, no dividends, no rank. Nothing reverts, nothing
     *               logs. It looks like the mechanic simply stopped working.
     *
     *   migrator    ReaktorLocker.migrator is `immutable`. An unpaired migrator
     *               cannot lock, so every future graduation fails to lock its
     *               LP. THIS HAS ALREADY HAPPENED ONCE, during the CO3 upgrade,
     *               repaired by scripts/16-repair-locker.ts.
     *
     * Splitting them means nobody changes three things while intending to
     * change one. The pairing proofs below mean the two that can be checked on
     * chain ARE checked on chain rather than in a runbook.
     *
     * ORDERING, when moving to a new hook+migrator+locker triple:
     *
     *     1. setMigrator(new)   — proves it against the new locker
     *     2. setHook(new)       — proves it against the new migrator
     *
     * Between 1 and 2 the factory is inconsistent, so both should be scheduled
     * on the timelock together and executed in the same block. A graduation
     * landing inside that window would open a pool whose hook is not yet
     * authorised. `peripheryConsistent()` below is the assertion for that, and
     * scripts/09-preflight.ts checks it.
     */

    /**
     * @notice Set the migrator, proving it is paired with its locker.
     * @dev    The locker names exactly one migrator and cannot be re-pointed —
     *         so if the locker does not name this migrator, this migrator can
     *         never lock a position, and every graduation from here on would
     *         defer forever. Checked here rather than trusted to a deploy
     *         script, because a deploy script is exactly what got it wrong.
     */
    function setMigrator(address migrator_) external onlyOwner {
        if (migrator_ != address(0)) {
            address theirLocker = IReaktorMigrator(migrator_).locker();
            address theirMigrator = IReaktorLockerPairing(theirLocker).migrator();
            if (theirMigrator != migrator_) {
                revert MigratorLockerMismatch(migrator_, theirMigrator);
            }
        }
        emit MigratorChanged(migrator, migrator_);
        migrator = migrator_;
    }

    /**
     * @notice Set the hook, proving it matches what the migrator will encode.
     * @dev    The migrator's `hook` is immutable, so it IS the hook baked into
     *         every PoolKey that migrator has ever built or ever will build.
     *         Requiring equality makes it structurally impossible to authorise a
     *         hook that disagrees with the pools being opened — which is the
     *         failure that would brick trading on every graduated token.
     */
    function setHook(address hook_) external onlyOwner {
        if (migrator != address(0) && hook_ != address(0)) {
            address migratorHook = IReaktorMigrator(migrator).hook();
            if (migratorHook != hook_) revert HookMigratorMismatch(migratorHook, hook_);
        }
        emit HookChanged(hook, hook_);
        hook = hook_;
    }

    function setPoolManager(address poolManager_) external onlyOwner {
        emit PoolManagerChanged(poolManager, poolManager_);
        poolManager = poolManager_;
    }

    /**
     * @notice True when the hook the factory authorises is the hook the migrator
     *         encodes into pool keys.
     * @dev    The one-line health check. Read by scripts/09-preflight.ts and by
     *         the CO5 tests; cheap enough to be worth calling from a monitor.
     */
    function peripheryConsistent() external view returns (bool) {
        if (migrator == address(0)) return hook == address(0);
        if (IReaktorMigrator(migrator).hook() != hook) return false;
        address theirLocker = IReaktorMigrator(migrator).locker();
        return IReaktorLockerPairing(theirLocker).migrator() == migrator;
    }

    /**
     * @notice Set all three at once, atomically and consistently.
     * @dev    Kept because the ordering window above is real: scheduling two
     *         timelock operations and hoping they execute in the same block is
     *         weaker than one operation that cannot land half-applied. The
     *         individual setters exist for the single-address case; this exists
     *         for the migration case, and it validates the whole triple.
     */
    function setPeriphery(address migrator_, address hook_, address poolManager_)
        external
        onlyOwner
    {
        if (migrator_ != address(0)) {
            address theirLocker = IReaktorMigrator(migrator_).locker();
            if (IReaktorLockerPairing(theirLocker).migrator() != migrator_) {
                revert MigratorLockerMismatch(
                    migrator_, IReaktorLockerPairing(theirLocker).migrator()
                );
            }
            if (hook_ != address(0)) {
                address migratorHook = IReaktorMigrator(migrator_).hook();
                if (migratorHook != hook_) revert HookMigratorMismatch(migratorHook, hook_);
            }
        }
        emit MigratorChanged(migrator, migrator_);
        emit HookChanged(hook, hook_);
        emit PoolManagerChanged(poolManager, poolManager_);
        migrator = migrator_;
        hook = hook_;
        poolManager = poolManager_;
    }

    /**
     * @notice A token's trading fee in pips (1e-6). Fixed at creation.
     * @dev    Tokens that predate CO3 read as the 1% they launched under — see
     *         the storage note above.
     */
    function tradeFeePipsFor(address token) public view returns (uint256) {
        uint256 v = _tradeFeePipsPlus1[token];
        if (v == 0) return ReaktorFees.bpsToPips(ReaktorFees.DEFAULT_TOTAL_FEE_BPS);
        return v - 1;
    }

    /**
     * @notice Vault address and trading fee for a token, in one call.
     * @dev    Exists for the hook: it needs both on every swap, and one call
     *         costs one cold account access instead of two.
     */
    function feeConfigFor(address token) external view returns (address vault, uint256 feePips) {
        return (vaultForToken[token], tradeFeePipsFor(token));
    }

    function tokenCount() external view returns (uint256) {
        return allTokens.length;
    }

    function _send(address to, uint256 amount) internal {
        (bool ok,) = payable(to).call{ value: amount }("");
        if (!ok) revert TransferFailed();
    }

    function _authorizeUpgrade(address) internal override onlyOwner { }

    receive() external payable { }

    // CO3 added `tradeFeePipsFor` (1 slot): 40 -> 39.
    uint256[39] private __gap;
}
