// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.26;

import { Initializable } from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import { ReentrancyGuardTransient } from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import { SD59x18, sd, exp2 as sdExp2 } from "@prb/math/src/SD59x18.sol";

import { ReaktorMath, Math } from "./libraries/ReaktorMath.sol";
import { IReaktorFactory, IReaktorPositionNFT } from "./interfaces/IReaktor.sol";

/**
 * @title  ReaktorVault
 * @notice Per-token fee vault: receives the 1% trading fee, splits it, and runs
 *         the decaying holder-dividend accounting (spec §4, §6-§8, §15-§16).
 *
 * @dev ---------------------------------------------------------------------
 *      ACCOUNTING ASSET: ETH (native)
 *      ---------------------------------------------------------------------
 *      Spec §10 left the payout asset open. This implementation settles
 *      EVERYTHING in ETH:
 *        - Curve trades are ETH<->token, so the fee is natively ETH.
 *        - Spec §9 requires the platform never hold a dying meme bag; paying
 *          creator/platform in ETH satisfies that by construction.
 *        - Holders receive ETH, so a claim is never a taxable meme-dust dance.
 *      Decision recorded in HANDOVER.md. It is NOT a change to any locked
 *      economic constant — only to the denomination of the payout.
 *
 *      ---------------------------------------------------------------------
 *      THE FRAME / EPOCH TRICK  (why this contract looks unusual)
 *      ---------------------------------------------------------------------
 *      Points are balance * M, and M = 2^(V/V_HALF) is exponential in lifetime
 *      volume — it overflows uint256 for any successful token. We therefore
 *      express points inside a sliding FRAME:
 *
 *          points_i = balance_i * 2^(logM_i - frameBase)
 *
 *      `frameBase` steps up by FRAME_WIDTH (32 log2 units) whenever logM runs
 *      too far ahead, which divides every live position's points by exactly
 *      2^32 simultaneously. Because all points scale by the SAME factor, every
 *      holder's SHARE is untouched — the rebase is economically invisible.
 *
 *      Crucially, points are never stored. They are recomputed from
 *      (balance, logM_i, frameBase), so a frame advance needs no per-holder
 *      migration: `totalPoints >>= 32` keeps the running sum consistent with
 *      every holder's recomputed value in one O(1) step.
 *
 *      The dividend index resets each epoch (bounding its growth) and the
 *      closing value is kept in `epochEndAcc`, so a holder idle across one
 *      boundary is settled across both epochs on their next touch. A holder
 *      more than ONE epoch stale is necessarily past the dead threshold
 *      (FRAME_WIDTH 32 >> LOG2_DEAD 6.64), so no deeper history is reachable.
 *
 *      ---------------------------------------------------------------------
 *      NO HOLDER ITERATION, ANYWHERE
 *      ---------------------------------------------------------------------
 *      Every operation here is O(1) in holder count (brief §6 invariant 3).
 *      Nothing loops over holders, ever — that is what makes the mechanic
 *      possible at all.
 */
contract ReaktorVault is Initializable, ReentrancyGuardTransient {
    using Math for uint256;

    // ---------------------------------------------------------------- consts

    uint256 private constant WAD = 1e18;
    uint256 private constant BPS = 10_000;

    /// @notice Platform take: 0.5% OF THE FEE (spec §4 table) = 50 bps of fee.
    uint256 public constant PLATFORM_FEE_BPS = 50;

    /// @notice Creator ceiling: 25% of the fee (spec §4).
    uint256 public constant MAX_CREATOR_FEE_BPS = 2_500;

    /// @notice Width of one accounting frame, in WAD-scaled log2 units.
    /// @dev    32 >> LOG2_DEAD (6.64), which is what guarantees a live holder is
    ///         never more than one epoch behind.
    uint256 private constant FRAME_WIDTH = 32e18;

    /// @notice Fixed-point precision for the dividends-per-point index.
    uint256 private constant ACC_PRECISION = 1e27;

    /// @notice Below this balance a position is treated as fully exited.
    /// @dev    Spec §15 dust rule: selling 99.99% counts as a full exit, so no
    ///         corpse positions clutter storage.
    uint256 public constant DUST_BALANCE = 1e14; // 0.0001 token @ 18dp

    /// @notice Creator sweep gas withholding is capped at 1/10th of the payout.
    /// @dev    See sweepCreator — this is what stops a hostile caller using
    ///         tx.gasprice to confiscate the whole creator slice.
    uint256 public constant MAX_GAS_WITHHOLD_DIVISOR = 10;

    // ---------------------------------------------------------------- storage

    IReaktorFactory public factory;
    address public token;
    address public creator;
    IReaktorPositionNFT public positionNFT;

    /// @notice Volume for an idle position to halve. Spec §16: 20x grad mcap.
    uint256 public vHalf;

    /**
     * @notice Creator's slice of the fee, in bps of the fee.
     * @dev    Change Order 01, Ruling B: DECREASE-ONLY after creation. The
     *         creator may voluntarily dial it down (spec §4) and the freed
     *         share flows to holders automatically, because holders are
     *         computed as the remainder. It can never go back up.
     */
    uint256 public creatorFeeBps;

    /// @notice Cumulative log2 multiplier, WAD-scaled. Monotonic.
    uint256 public logM;

    /// @notice Lower bound of the current accounting frame, WAD-scaled.
    uint256 public frameBase;

    /// @notice Current frame index.
    uint64 public epoch;

    /// @notice Sum of all live positions' points, in the current frame.
    uint256 public totalPoints;

    /// @notice Dividends-per-point index for the current epoch.
    uint256 public accPerPoint;

    /// @notice Closing index value of each completed epoch.
    mapping(uint64 => uint256) public epochEndAcc;

    /// @notice Unswept balances owed to the two fixed, non-decaying claimants.
    uint256 public platformOwed;
    uint256 public creatorOwed;

    /// @notice ETH held for holder dividends. Solvency anchor (invariant 2).
    uint256 public holderPool;

    /**
     * @notice Holder fees received while there were no live positions yet.
     * @dev    The very first buy routes its fee BEFORE the buyer's position
     *         exists (the fee must land first so the buyer snapshots the
     *         post-trade multiplier). At that instant totalPoints is 0 and the
     *         index cannot absorb the money. Parking it with the platform would
     *         quietly take the first buyer's own holder slice, so it is held
     *         here and folded into the index the moment a position exists.
     */
    uint256 public unallocatedHolderFees;

    struct Position {
        uint128 balance; // mirrored token balance
        uint64 epoch; // frame the checkpoint belongs to
        bool exists;
        uint256 logSnapshot; // logM at last genuine buy
        uint256 accCheckpoint; // index value at last settle
        uint256 pending; // crystallised, claimable wei
    }

    mapping(address => Position) internal _positions;

    // ---------------------------------------------------------------- events

    event FeeRouted(uint256 fee, uint256 volume, uint256 toPlatform, uint256 toCreator, uint256 toHolders);
    event PositionRefreshed(address indexed holder, uint256 balance, uint256 points);
    event PositionReduced(address indexed holder, uint256 newBalance, uint256 forfeited);
    event PositionExited(address indexed holder, uint256 forfeited);
    event PositionFloored(address indexed holder);
    event Claimed(address indexed holder, uint256 amount);
    event PlatformSwept(address indexed to, uint256 amount);
    event CreatorSwept(address indexed to, uint256 amount, uint256 gasWithheld);
    event FrameAdvanced(uint64 indexed newEpoch, uint256 newFrameBase);

    /// @notice Marketing surface: "creator renounced fees to holders". The
    ///         frontend listens for this (Change Order 01, Ruling B).
    event CreatorFeeLowered(address indexed token, uint256 oldBps, uint256 newBps);

    // ---------------------------------------------------------------- errors

    error OnlyToken();
    error OnlyFeeSource();
    error OnlyCreator();
    error FeeNotLower();
    error NothingToClaim();
    error CreatorFeeTooHigh();
    error ZeroAddress();
    error TransferFailed();
    /// CO5 L3 — the frame counter cannot wrap. See _maybeAdvanceFrame.
    error EpochOverflow();

    // ---------------------------------------------------------------- init

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(
        address factory_,
        address token_,
        address creator_,
        address positionNFT_,
        uint256 creatorFeeBps_,
        uint256 vHalf_
    ) external initializer {
        if (factory_ == address(0) || token_ == address(0)) revert ZeroAddress();
        if (creatorFeeBps_ > MAX_CREATOR_FEE_BPS) revert CreatorFeeTooHigh();


        factory = IReaktorFactory(factory_);
        token = token_;
        creator = creator_;
        positionNFT = IReaktorPositionNFT(positionNFT_);
        creatorFeeBps = creatorFeeBps_;
        vHalf = vHalf_;
        epoch = 1;
    }

    /**
     * @notice Permanently lower the creator's slice of the fee (spec §4).
     * @dev    Change Order 01, Ruling B. One-way: the new value must be
     *         STRICTLY lower, and 0 is allowed. There is no path back up, which
     *         is what makes "creator renounced fees to holders" a credible
     *         claim rather than a reversible marketing stunt.
     *
     *         No redistribution bookkeeping is needed: holders receive
     *         `fee - platform - creator` as a remainder, so the freed share
     *         flows to them automatically on the very next fee event.
     *
     *         Deliberately NOT settling positions first — this changes only the
     *         forward split, never anything already accrued.
     */
    function lowerCreatorFee(uint256 newBps) external {
        if (msg.sender != creator) revert OnlyCreator();
        uint256 old = creatorFeeBps;
        if (newBps >= old) revert FeeNotLower();

        creatorFeeBps = newBps;
        emit CreatorFeeLowered(token, old, newBps);
    }

    // ---------------------------------------------------------------- fees

    /**
     * @notice Accept a 1% trading fee and record the trade volume behind it.
     * @dev    Callable by the token's curve (Phase 1) or the v4 hook (Phase 2).
     *         The vault deliberately does not care which — spec §10: "the vault
     *         doesn't care who fed it".
     * @param  volume Notional ETH volume of the trade that produced this fee.
     */
    /**
     * @dev Shared entry checks for both fee routes. Identical access control:
     *      only this token's curve, the hook, or the migrator.
     *
     *      Volume ALWAYS drives dilution, even when the fee is zero. That is
     *      deliberate and required by CO3 §1.4 — a 0% token never accrues a
     *      holder fee, but its rank machinery still has to run, otherwise
     *      positions on it would freeze rather than behave like every other
     *      token's. Dilution is a function of volume, not of revenue.
     */
    function _enterFeeRoute(uint256 volume) private {
        address curve = factory.curveForToken(token);
        if (msg.sender != curve && msg.sender != factory.hook() && msg.sender != factory.migrator()) {
            revert OnlyFeeSource();
        }

        if (volume > 0 && vHalf > 0) {
            logM += ReaktorMath.logMDelta(volume, vHalf);
            _maybeAdvanceFrame();
        }
    }

    /**
     * @notice Route the platform-only floor fee charged by a 0% token on the
     *         curve (CO3 §1.3). 100% to the platform, no split.
     * @dev    Separate from `routeFee` on purpose. Pushing the floor through
     *         the normal split would hand the platform 0.5% OF 0.75 bps —
     *         0.00375 bps — and credit the remainder to holders who, on a 0%
     *         token, were promised nothing and have no dividend mechanism
     *         running. The floor is not a fee to be shared; it is the whole
     *         payment.
     */
    function routePlatformFee(uint256 volume) external payable {
        _enterFeeRoute(volume);

        uint256 fee = msg.value;
        if (fee == 0) return; // no zero-value event spam (CO3 §1.4)

        platformOwed += fee;
        emit FeeRouted(fee, volume, fee, 0, 0);
    }

    function routeFee(uint256 volume) external payable {
        _enterFeeRoute(volume);

        uint256 fee = msg.value;
        if (fee == 0) return;

        // ---- split (spec §4). Remainder-based so no wei is ever lost. -----
        uint256 toPlatform = (fee * PLATFORM_FEE_BPS) / BPS;
        uint256 toCreator = (fee * creatorFeeBps) / BPS;
        uint256 toHolders = fee - toPlatform - toCreator; // invariant 1 by construction

        platformOwed += toPlatform;
        creatorOwed += toCreator;

        holderPool += toHolders;
        if (totalPoints == 0) {
            // Nobody to divide by yet — hold it, do not give it away.
            unallocatedHolderFees += toHolders;
        } else {
            accPerPoint += Math.mulDiv(toHolders, ACC_PRECISION, totalPoints);
        }

        emit FeeRouted(fee, volume, toPlatform, toCreator, toHolders);
    }

    // ---------------------------------------------------------------- points

    /**
     * @notice Hook called by the token on every balance change.
     * @dev    `isBuy` is true only for genuine acquisitions from the curve or
     *         the pool. Wallet-to-wallet transfers arrive with isBuy=false for
     *         BOTH sides, which is what stops rank being smuggled between
     *         wallets (brief §6 invariant 5).
     */
    function onBalanceChange(address holder, uint256 newBalance, bool isBuy) external {
        if (msg.sender != token) revert OnlyToken();
        if (holder == address(0)) return;

        // Never let the curve, the pool, or the vault itself hold rank.
        if (_isRankExempt(holder)) return;

        _settle(holder);

        Position storage p = _positions[holder];
        uint256 oldPoints = _livePoints(p);

        if (newBalance <= DUST_BALANCE) {
            // Spec §15: zero-balance / dust exit. Burn, forfeit, delete.
            _exit(holder, oldPoints);
            return;
        }

        if (isBuy) {
            // Any buy of any size re-snapshots the whole position to current M.
            p.logSnapshot = logM;
        } else if (p.exists) {
            // Sell / transfer-out: proportional reduction happens implicitly
            // because points are linear in balance. Pending is reduced in
            // _settle -> _reducePending below.
            uint256 oldBal = p.balance;
            if (oldBal > newBalance && p.pending > 0) {
                uint256 forfeited = Math.mulDiv(p.pending, oldBal - newBalance, oldBal);
                p.pending -= forfeited;
                _foldForfeitIntoIndex(forfeited);
                emit PositionReduced(holder, newBalance, forfeited);
            }
        }

        if (!p.exists) {
            if (!isBuy) {
                // Received tokens by plain transfer: they get the tokens, but a
                // position only ever forms via a genuine buy (spec §2/§3).
                p.balance = uint128(newBalance);
                return;
            }
            p.exists = true;
            p.epoch = epoch;
            p.accCheckpoint = accPerPoint;
            p.logSnapshot = logM;
            if (address(positionNFT) != address(0)) positionNFT.mintTo(holder);
        }

        p.balance = uint128(newBalance);
        p.epoch = epoch;
        p.accCheckpoint = accPerPoint;

        uint256 newPoints = _livePoints(p);
        totalPoints = totalPoints + newPoints - oldPoints;

        // Now that a live position exists, release anything that arrived while
        // the index had no denominator.
        _flushUnallocated();

        emit PositionRefreshed(holder, newBalance, newPoints);
    }

    /// @dev Fold parked holder fees into the index once there is someone to pay.
    function _flushUnallocated() internal {
        uint256 parked = unallocatedHolderFees;
        if (parked == 0 || totalPoints == 0) return;
        unallocatedHolderFees = 0;
        accPerPoint += Math.mulDiv(parked, ACC_PRECISION, totalPoints);
    }

    /**
     * @notice Settle a holder up to the current index, applying the lazy floor
     *         and dead-period rules (spec §15: "evaluated lazily on interaction").
     */
    function _settle(address holder) internal {
        Position storage p = _positions[holder];
        if (!p.exists) return;

        uint256 d = logM - p.logSnapshot;

        // Dead period: full forfeit, treated exactly like an exit (spec §3/§7).
        if (ReaktorMath.isDead(d)) {
            _exit(holder, _livePoints(p));
            return;
        }

        // Cross-epoch settlement. A live holder is at most one epoch stale.
        if (p.epoch < epoch) {
            uint256 ptsThen = _pointsInEpoch(p, p.epoch);
            uint256 closing = epochEndAcc[p.epoch];
            if (closing > p.accCheckpoint) {
                p.pending += Math.mulDiv(ptsThen, closing - p.accCheckpoint, ACC_PRECISION);
            }
            p.epoch = epoch;
            p.accCheckpoint = 0;
        }

        uint256 pts = _livePoints(p);
        if (accPerPoint > p.accCheckpoint) {
            p.pending += Math.mulDiv(pts, accPerPoint - p.accCheckpoint, ACC_PRECISION);
        }
        p.accCheckpoint = accPerPoint;

        // Lazy floor: clamp the position back up to 5% of current M so the
        // holder keeps earning something (spec §16: "decayed, not robbed").
        if (d > uint256(ReaktorMath.LOG2_FLOOR)) {
            uint256 before = _livePoints(p);
            p.logSnapshot = logM - uint256(ReaktorMath.LOG2_FLOOR);
            uint256 after_ = _livePoints(p);
            totalPoints = totalPoints + after_ - before;
            emit PositionFloored(holder);
        }
    }

    /// @dev Full exit: burn NFT, forfeit pending into the index, delete storage.
    function _exit(address holder, uint256 oldPoints) internal {
        Position storage p = _positions[holder];
        if (!p.exists) {
            delete _positions[holder];
            return;
        }

        uint256 forfeited = p.pending;
        totalPoints -= oldPoints;

        if (address(positionNFT) != address(0)) positionNFT.burnFrom(holder);
        delete _positions[holder]; // gas refund to the seller (spec §15)

        if (forfeited > 0) _foldForfeitIntoIndex(forfeited);
        emit PositionExited(holder, forfeited);
    }

    /**
     * @dev Forfeited dividends never vanish and never go to the platform —
     *      they redistribute to everyone still active (spec §7). One addition.
     */
    function _foldForfeitIntoIndex(uint256 amount) internal {
        if (amount == 0) return;
        if (totalPoints == 0) {
            // Last holder just left. Spec §7 is explicit that forfeits "never
            // vanish and never go to the platform", so park it for the next
            // holder cohort instead of reassigning it.
            unallocatedHolderFees += amount;
            return;
        }
        accPerPoint += Math.mulDiv(amount, ACC_PRECISION, totalPoints);
    }

    /**
     * @dev Advance the frame when logM outruns it. O(1), economically neutral.
     *
     *      Computed arithmetically rather than looped. An earlier version used
     *      `while (logM - frameBase > FRAME_WIDTH) { ... }`, which is bounded
     *      only by how far logM moved in ONE step — i.e. by trade volume
     *      relative to vHalf. With production knobs that is at most a couple of
     *      iterations, but it is a latent gas bomb: a token configured with a
     *      small vHalf, or a single enormous swap, could make the loop run for
     *      millions of iterations and brick every subsequent interaction with
     *      the vault. Surfaced by the dust/frame test in test/fuzz.ts.
     *
     *      Semantics are unchanged for the normal single-step case.
     */
    function _maybeAdvanceFrame() internal {
        uint256 gap = logM - frameBase;
        if (gap <= FRAME_WIDTH) return;

        uint256 steps = gap / FRAME_WIDTH;

        // Only the CURRENT epoch's closing index is reachable: a holder more
        // than one epoch stale is necessarily past the dead threshold
        // (FRAME_WIDTH 32 >> LOG2_DEAD 6.64), so intermediate closes can never
        // be read.
        epochEndAcc[epoch] = accPerPoint;

        frameBase += steps * FRAME_WIDTH;
        /**
         * CO5 L3 — checked cast. `epoch += uint64(steps)` truncated silently:
         * an unchecked narrowing cast is the one place in this file where 0.8's
         * overflow protection does not apply, and a wrapped epoch would make
         * `_pointsInEpoch` compute a base ABOVE frameBase and underflow — which
         * reverts inside the token's transfer hook and bricks the token.
         *
         * Unreachable with any plausible vHalf. Costs 3 gas to make that a fact
         * rather than an argument.
         */
        if (steps > type(uint64).max) revert EpochOverflow();
        uint64 newEpoch = epoch + uint64(steps);
        if (newEpoch < epoch) revert EpochOverflow();
        epoch = newEpoch;
        accPerPoint = 0;

        // Every live position's points divide by 2^(32*steps) here, so the
        // running total must too. Shares are unchanged. A shift of >= 256 is
        // saturating rather than undefined: at that dilution every prior
        // position is astronomically past dead, and zero is the correct limit.
        uint256 shift = steps * 32;
        totalPoints = shift >= 256 ? 0 : totalPoints >> shift;

        emit FrameAdvanced(epoch, frameBase);
    }

    /// @dev points = balance * 2^(logSnapshot - frameBase), floored per spec.
    function _livePoints(Position storage p) internal view returns (uint256) {
        if (!p.exists || p.balance == 0) return 0;
        return _pointsAt(p.balance, p.logSnapshot, frameBase);
    }

    function _pointsInEpoch(Position storage p, uint64 e) internal view returns (uint256) {
        if (!p.exists || p.balance == 0) return 0;
        uint256 base = frameBase - (uint256(epoch - e) * FRAME_WIDTH);
        return _pointsAt(p.balance, p.logSnapshot, base);
    }

    function _pointsAt(uint256 balance, uint256 logSnap, uint256 base) internal pure returns (uint256) {
        int256 e = int256(logSnap) - int256(base);
        SD59x18 factor = sdExp2(sd(e));
        int256 f = SD59x18.unwrap(factor);
        if (f <= 0) return 0;
        return Math.mulDiv(balance, uint256(f), WAD);
    }

    function _isRankExempt(address who) internal view returns (bool) {
        return who == address(this) || who == factory.curveForToken(token) || who == factory.migrator()
            || who == factory.hook();
    }

    // ---------------------------------------------------------------- claims

    /**
     * @notice Pull-based dividend claim. Holder pays their own gas (spec §6).
     * @dev    nonReentrant + checks-effects-interactions: pending is zeroed and
     *         the pool debited BEFORE the ETH send.
     */
    function claim() external nonReentrant returns (uint256 amount) {
        _settle(msg.sender);

        Position storage p = _positions[msg.sender];
        amount = p.pending;
        if (amount == 0) revert NothingToClaim();

        p.pending = 0;
        holderPool -= amount;

        emit Claimed(msg.sender, amount);
        _send(msg.sender, amount);
    }

    /**
     * @notice Batch-collect the platform slice. Callable by anyone.
     * @dev    Funds can only ever go to the factory's registered platform
     *         wallet, so the sweep bot needs no privileges whatsoever
     *         (spec §10 bot-risk rule).
     */
    function sweepPlatform() external nonReentrant returns (uint256 amount) {
        amount = platformOwed;
        if (amount == 0) return 0;
        platformOwed = 0;

        address to = factory.platformWallet();
        emit PlatformSwept(to, amount);
        _send(to, amount);
    }

    /**
     * @notice Batch-collect the creator slice.
     * @dev    Spec §10: sweep gas is deducted from the creator's payout — the
     *         platform never pays gas to deliver other people's money. The
     *         withheld amount goes to the platform wallet, which is what
     *         actually funded the transaction.
     */
    function sweepCreator() external nonReentrant returns (uint256 amount) {
        uint256 owed = creatorOwed;
        if (owed == 0) return 0;
        creatorOwed = 0;

        // Charge the creator the marginal gas of their own delivery.
        //
        // SECURITY: tx.gasprice is chosen by whoever calls this, and the sweep
        // is deliberately permissionless. Without a cap, anyone could call
        // sweepCreator with an absurd gas price and route 100% of the creator's
        // accrued fees to the platform wallet — theft dressed up as gas
        // recovery. The withholding is therefore hard-capped at a fraction of
        // the payout, so a hostile caller can never take more than that.
        uint256 gasCost = 21_000 * tx.gasprice;
        uint256 maxWithhold = owed / MAX_GAS_WITHHOLD_DIVISOR;
        uint256 withheld = gasCost > maxWithhold ? maxWithhold : gasCost;
        amount = owed - withheld;

        emit CreatorSwept(creator, amount, withheld);
        if (withheld > 0) _send(factory.platformWallet(), withheld);
        if (amount > 0) _send(creator, amount);
    }

    function _send(address to, uint256 amount) internal {
        (bool ok,) = payable(to).call{ value: amount }("");
        if (!ok) revert TransferFailed();
    }

    // ---------------------------------------------------------------- views

    function pendingOf(address holder) external view returns (uint256) {
        Position storage p = _positions[holder];
        if (!p.exists) return 0;

        uint256 d = logM - p.logSnapshot;
        if (ReaktorMath.isDead(d)) return 0;

        uint256 acc = p.pending;
        uint256 pts;

        if (p.epoch < epoch) {
            uint256 ptsThen = _pointsInEpoch(p, p.epoch);
            uint256 closing = epochEndAcc[p.epoch];
            if (closing > p.accCheckpoint) {
                acc += Math.mulDiv(ptsThen, closing - p.accCheckpoint, ACC_PRECISION);
            }
            pts = _livePoints(p);
            acc += Math.mulDiv(pts, accPerPoint, ACC_PRECISION);
        } else {
            pts = _livePoints(p);
            if (accPerPoint > p.accCheckpoint) {
                acc += Math.mulDiv(pts, accPerPoint - p.accCheckpoint, ACC_PRECISION);
            }
        }
        return acc;
    }

    function pointsOf(address holder) external view returns (uint256) {
        return _livePoints(_positions[holder]);
    }

    /// @notice Current decay ratio of a holder vs. the active crowd, WAD-scaled.
    function decayRatioOf(address holder) external view returns (uint256) {
        Position storage p = _positions[holder];
        if (!p.exists) return 0;
        return ReaktorMath.flooredRatio(logM - p.logSnapshot);
    }

    function positionOf(address holder) external view returns (Position memory) {
        return _positions[holder];
    }

    /**
     * @dev Accepts LP fees forwarded by the locker, migration remainders, and
     *      voluntary donations.
     *
     *      Routes through the same parking logic as routeFee: crediting
     *      holderPool while totalPoints is 0 WITHOUT recording it as
     *      unallocated would strand the ETH permanently — no index entry means
     *      no holder can ever claim it.
     */
    receive() external payable {
        if (msg.value == 0) return;
        holderPool += msg.value;
        if (totalPoints == 0) {
            unallocatedHolderFees += msg.value;
        } else {
            accPerPoint += Math.mulDiv(msg.value, ACC_PRECISION, totalPoints);
        }
    }

    /// @dev Storage gap for beacon upgrades (brief §0.5).
    uint256[40] private __gap;
}
