// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.26;

import { Initializable } from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import { ReentrancyGuardTransient } from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";

import { Math } from "./libraries/ReaktorMath.sol";
import { IReaktorFactory, IReaktorVault, IReaktorMigrator } from "./interfaces/IReaktor.sol";
import { ReaktorFees } from "./libraries/ReaktorFees.sol";

interface IERC20Min {
    function transfer(address to, uint256 v) external returns (bool);
    function approve(address s, uint256 v) external returns (bool);
    function transferFrom(address f, address t, uint256 v) external returns (bool);
    function balanceOf(address a) external view returns (uint256);
}

/**
 * @title  ReaktorCurve
 * @notice Constant-product bonding curve with virtual reserves (spec §17).
 *
 * @dev ---------------------------------------------------------------------
 *      CALIBRATION — closed form (Change Order 02, Ruling F)
 *      ---------------------------------------------------------------------
 *      The reserves are chosen so the Uniswap pool opens at EXACTLY the price
 *      the curve closed at. Not adjusted at migration time — true by
 *      construction, from these constants alone.
 *
 *      Why it matters: an earlier calibration seeded the pool ~19% ABOVE the
 *      curve's exit price. That is a guaranteed arbitrage gift to the first
 *      bot, paid for by the last curve buyers, and it prints a red first candle
 *      on every graduated token's chart. Pump.fun's parameters meet at a single
 *      price for exactly this reason.
 *
 *      NOTATION
 *        S  = 800M tokens sellable on the curve      (spec §17)
 *        L  = 200M tokens reserved for the LP        (spec §17)
 *        f  = 0.99, the LP's share of the raise after the 1% migration fee
 *        X0 = virtualEth, Y0 = virtualTokens, k = X0*Y0
 *        D  = Y0 - S, the virtual token reserve once the curve is exhausted
 *
 *      From x*y=k:
 *        R      = X0*S / D            ETH raised into the curve
 *        p_exit = X0*Y0 / D^2         curve's final price
 *        p_0    = X0 / Y0             curve's opening price
 *
 *      THE CONSTRAINT — the LP's ETH must buy exactly the reserved tokens at
 *      the exit price:
 *
 *        f * R = L * p_exit
 *
 *      Substituting and cancelling X0 (it drops out entirely — which is why the
 *      supply split fixes the SHAPE of the curve independently of any price):
 *
 *        f * S * D = L * (D + S)
 *        =>  D = L*S / (f*S - L)
 *
 *      With S = 800M, L = 200M, f = 0.99:
 *
 *        D    = 200M*800M / (792M - 200M) = 270,270,270.270... = (10/37)e9
 *        Y0   = D + S                     = 1,070,270,270.270...
 *        Y0/D = 3.96      =>  p_exit/p_0  = (Y0/D)^2 = 15.6816
 *
 *      Anchoring on the graduation FDV of 23.5 ETH (~$44k at $1,880/ETH) over
 *      the fixed 1B supply gives p_exit = 2.35e-8 ETH/token:
 *
 *        X0 = p_exit * D^2 / Y0 = 5875/3663 = 1.603876603876603877... ETH
 *
 *      THE ANCHOR IS A USD TARGET, SO IT MOVES WITH ETH. It was 11 ETH while
 *      ETH was assumed to be $4,000. ETH is ~$1,880, at which 11 ETH graduates
 *      at ~$20.7k — half the ~$44k the chain's launchpads converge on. 23.5 ETH
 *      restores the intended dollar figure. Only X0 and the anchor move: Y0
 *      falls out of the supply split and the migration fee alone, so it is
 *      IDENTICAL before and after, and re-anchoring can never change the shape
 *      of the curve — only where it starts and ends on the price axis.
 *
 *      DERIVED VALUES — start cap and raise are OUTPUTS, not inputs
 *      (USD at $1,880/ETH):
 *
 *        start FDV           1.498572 ETH   ~$2,817
 *        graduation FDV     23.500000 ETH   ~$44,180   (the anchor)
 *        graduation mcap    18.800000 ETH   ~$35,344   (= p_exit * 800M circulating)
 *        raise R (net)       4.747475 ETH   ~$8,925
 *        buyers pay all-in   4.795429 ETH   ~$9,015    (= R / 0.99)
 *        migration fee       0.047475 ETH   ~$89
 *        LP ETH side         4.700000 ETH   ~$8,836    (= 0.99 * R)
 *        LP token side       200M @ 2.35e-8 = 4.7 ETH  ~$8,836
 *        LP total                           ~$17,672
 *
 *      The identity 0.99*R == 200M * p_exit holds exactly. It is asserted by a
 *      unit test rather than trusted to this comment.
 *
 *      A ~$2,806 start cap is in line with the chain's other pads
 *      (RobinLaunchpad opens at $3k).
 *
 *      ---------------------------------------------------------------------
 *      REJECTED ALTERNATIVE — do not "optimise" toward it later
 *      ---------------------------------------------------------------------
 *      An earlier handover floated "seed fewer tokens" as a way to close the
 *      premium. It moves the price the WRONG WAY: fewer tokens against the same
 *      ETH opens the pool HIGHER, widening the gap it was meant to close. The
 *      only lever that closes it is the curve's shape, which is what the
 *      constraint above solves for.
 *
 *      ---------------------------------------------------------------------
 *      NO ESCROW  (Change Order 01, Ruling D)
 *      ---------------------------------------------------------------------
 *      An earlier draft skimmed an extra 1.5% per buy into a migration escrow,
 *      making the all-in cost of a curve buy 2.5%. That violated the spec's
 *      foundational law — 1% total, never stacked (spec §4) — so it is gone.
 *      Buyers pay EXACTLY 1%, identical to post-graduation; the migration fee
 *      comes out of the raise at graduation instead.
 *
 *      Because the anchors are USD but the chain settles in ETH, the reserves
 *      are set by the FACTORY at creation rather than hardcoded, so they can be
 *      recalibrated as ETH moves without touching this code.
 */
contract ReaktorCurve is Initializable, ReentrancyGuardTransient {
    using Math for uint256;

    uint256 private constant BPS = 10_000;

    /// @notice Total trading fee: 1%. Market ceiling (spec §4). Never stacked.
    /**
     * @notice This token's total trading fee, in pips (1e-6).
     *
     * @dev    CO3 §1.2: per-token, fixed at creation, no setter anywhere. Read
     *         live from the factory registry on every trade rather than cached
     *         into this proxy's storage. A cached copy would be a SECOND slot
     *         holding the same number, and "two slots that must agree" is a
     *         class of bug worth ~2.6k gas per trade to not have. The hook
     *         reads the same registry, so curve and pool cannot disagree about
     *         what a token charges.
     */
    function tradeFeePips() public view returns (uint256) {
        return factory.tradeFeePipsFor(token);
    }

    /// @notice The same value in basis points (0..150), for humans and the UI.
    function tradeFeeBps() external view returns (uint256) {
        return tradeFeePips() / ReaktorFees.PIPS_PER_BPS;
    }

    /**
     * @dev Route a collected fee. `floorOnly` marks the 0%-token platform floor
     *      (CO3 §1.3), which bypasses the split. Called even when `fee` is 0 so
     *      that trade VOLUME still drives rank dilution — see the vault.
     */
    function _routeFee(uint256 fee, uint256 volume, bool floorOnly) private {
        if (floorOnly) {
            IReaktorVault(vault).routePlatformFee{ value: fee }(volume);
        } else {
            IReaktorVault(vault).routeFee{ value: fee }(volume);
        }
    }

    IReaktorFactory public factory;
    address public token;
    address public vault;

    /// @notice Virtual reserves, set at creation (see calibration note above).
    uint256 public virtualEth;
    uint256 public virtualTokens;
    uint256 public k;

    uint256 public tokensSold;
    uint256 public ethRaised;

    /// @notice 800M — the curve's sellable allocation (spec §17).
    uint256 public curveSupply;
    /// @notice 200M — held back to seed the locked LP (spec §17).
    uint256 public lpReserve;

    bool public graduated;
    bool public migrationPending;

    /**
     * @notice Why a graduation could not finish inside the triggering buy.
     *
     * @dev    CO4 §1. Every one of these leaves the token in the SAME state —
     *         graduated, migrationPending, retryable by anyone — so nothing
     *         downstream has to branch on the reason to stay correct. The reason
     *         exists so an operator can tell a bug from a budget:
     *
     *         MigratorUnset    a deployment fault. Someone must fix the factory.
     *         InsufficientGas  the caller's gas limit, nothing to fix on chain.
     *                          Retrying with a proper limit always works.
     *         PoolInitFailed   the v4 pool genuinely rejected the mint. THIS is
     *                          the one worth waking up for.
     *
     *         Before this existed all three emitted MigrationDeferred("v4 pool
     *         init failed"), so the lifecycle test reported a pool failure for
     *         what was really a 573,736-gas limit on a 695k-gas migration. An
     *         hour went into looking for a v4 bug that was never there.
     */
    enum DeferralReason { MigratorUnset, InsufficientGas, PoolInitFailed }

    /**
     * @notice A buy filled on the curve.
     *
     * @dev    CO5 L4 — READ THIS BEFORE SUMMING `ethIn`.
     *
     *         `ethIn` is the amount actually CHARGED, not `msg.value`. On the
     *         buy that crosses graduation the spend is capped to what fills the
     *         curve and the remainder is refunded in the same transaction, so
     *         `ethIn < msg.value` on exactly that one trade per token.
     *
     *         An integrator reconstructing a wallet's spend by summing `ethIn`
     *         is therefore CORRECT — it is the money that stayed spent. An
     *         integrator reconstructing it from transaction values is not.
     *         Reaktorscan derives its ETH flows from these events for precisely
     *         this reason. See INTEGRATORS.md.
     *
     * @param  ethIn     ETH charged, fee included. Excludes any refund.
     * @param  fee       Trading fee taken out of `ethIn` and routed to the vault.
     * @param  tokensOut Tokens delivered to `buyer`.
     */
    event Bought(address indexed buyer, uint256 ethIn, uint256 fee, uint256 tokensOut);
    event Sold(address indexed seller, uint256 tokensIn, uint256 ethOut, uint256 fee);
    event Graduated(uint256 ethToLp, uint256 tokensToLp);
    event GraduationDeferred(address indexed token, DeferralReason reason, uint256 gasAvailable);

    error AlreadyGraduated();
    error NotGraduated();
    /**
     * @dev CO4 §6 splits the old single `SlippageExceeded`. A caller that gets a
     *      bare revert cannot tell which leg of a multicall failed, and the two
     *      have genuinely different fixes — a buy short of tokens is a price
     *      move, a sell short of ETH is usually a stale quote.
     */
    error SlippageBuy(uint256 tokensOut, uint256 minRequired);
    error SlippageSell(uint256 ethOut, uint256 minRequired);
    error ZeroAmount();
    error CurveExhausted();
    error TransferFailed();
    error MigrationNotPending();
    error OnlyFactory();

    /**
     * @notice Gas that must remain before the migration is even attempted.
     *
     * @dev    MEASURED, not guessed: the successful retry in the CO3 lifecycle
     *         run used 695,441 gas end to end (v4 pool init + mint + lock + the
     *         curve's own bookkeeping). 900,000 is that plus ~30% headroom, which
     *         covers a colder-storage day and any future growth in the migrator
     *         without being so large that an honestly-budgeted buy trips it.
     *
     *         Compared BEFORE the call rather than relying on the try/catch to
     *         absorb an out-of-gas. The catch does work — EIP-150 leaves this
     *         frame 1/64th of the gas and the buy survives — but it burns the
     *         caller's entire remaining budget to learn nothing, and it reports
     *         the failure as a pool problem. Checking first costs 2 gas.
     *
     *         The 63/64 rule is the reason this is a floor on gasleft() rather
     *         than on the forwarded amount: at 1,200,000 available the callee
     *         receives at least 1,181,250, comfortably above the measurement.
     *
     *         RAISED 900,000 -> 1,200,000 (CO7 §6, operator ruling G-1).
     *
     *         900,000 was measured on anvil, where a full graduation cost
     *         695,441. The same graduation on MirrorChain — Arbitrum Nitro, the
     *         same ArbOS that Robinhood runs — measured 875,369 and 909,569 on
     *         two runs.
     *
     *         THE FIRST OF THOSE EXCEEDS THE OLD CONSTANT, which made this
     *         check actively dangerous rather than merely loose: at 900,000
     *         available it permitted a migration whose work could need ~910,000,
     *         so a graduating buy could pass the guard and then run out of gas
     *         INSIDE the migration. That is worse than deferring — a clean
     *         deferral is retryable by anyone, a failure part-way through is
     *         a reverted buy and a confused user.
     *
     *         1,200,000 is the worst measurement plus ~30%. It is a FLOOR on
     *         what the caller must carry, not a cost: a buy that does not
     *         graduate never reaches this line, and the unused remainder is
     *         refunded like any other gas.
     *
     *         MAINNET: re-measure on real Robinhood during the dry run and
     *         confirm this still covers it before the production deploy.
     */
    uint256 public constant MIGRATION_GAS_REQUIRED = 1_200_000;

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(
        address factory_,
        address token_,
        address vault_,
        uint256 virtualEth_,
        uint256 virtualTokens_,
        uint256 curveSupply_,
        uint256 lpReserve_
    ) external initializer {
        factory = IReaktorFactory(factory_);
        token = token_;
        vault = vault_;
        virtualEth = virtualEth_;
        virtualTokens = virtualTokens_;
        k = virtualEth_ * virtualTokens_;
        curveSupply = curveSupply_;
        lpReserve = lpReserve_;
    }

    // ---------------------------------------------------------------- quotes

    /// @notice Tokens received for `ethIn` (fee already deducted by caller).
    function quoteBuy(uint256 ethInAfterFee) public view returns (uint256) {
        uint256 x = virtualEth + ethRaised;
        uint256 y = Math.mulDiv(k, 1, x);
        uint256 newY = Math.mulDiv(k, 1, x + ethInAfterFee);
        return y - newY;
    }

    /**
     * @notice Net ETH (post-fee) that buys exactly the remaining curve supply.
     * @dev    Uses a pleasant identity: tokens dispensed equal the fall in the
     *         virtual token reserve, so
     *             y - remaining == virtualTokens - curveSupply
     *         is CONSTANT for the life of the curve. The exhaustion point is
     *         therefore a fixed reserve level, and this never divides by zero.
     */
    function _netInToExhaust() internal view returns (uint256) {
        uint256 x = virtualEth + ethRaised;
        uint256 endX = Math.mulDiv(k, 1, virtualTokens - curveSupply);
        return endX > x ? endX - x : 0;
    }

    /// @notice ETH received for `tokensIn` (before fee).
    function quoteSell(uint256 tokensIn) public view returns (uint256) {
        uint256 x = virtualEth + ethRaised;
        uint256 y = Math.mulDiv(k, 1, x);
        uint256 newX = Math.mulDiv(k, 1, y + tokensIn);
        return x - newX;
    }

    // ---------------------------------------------------------------- trade

    /**
     * @notice Buy on the curve. 1% fee routed to the vault.
     * @dev    The buy that exhausts the curve triggers graduation ATOMICALLY in
     *         the same transaction (spec §10) — no bot, no keeper, no downtime.
     */
    function buy(uint256 minTokensOut) external payable nonReentrant returns (uint256 tokensOut) {
        return _buy(msg.sender, minTokensOut);
    }

    /**
     * @notice Buy crediting a different recipient. Factory-only.
     * @dev    Exists for the creator's atomic initial buy (spec §5). The tokens
     *         must travel CURVE -> CREATOR directly, because only a transfer out
     *         of a liquidity venue counts as a genuine buy. Routing them
     *         factory -> creator instead would deliver the tokens but silently
     *         mint no position, and spec §5 requires the creator's buy to behave
     *         "exactly like any holder's buy".
     */
    function buyFor(address recipient, uint256 minTokensOut)
        external
        payable
        nonReentrant
        returns (uint256)
    {
        if (msg.sender != address(factory)) revert OnlyFactory();
        return _buy(recipient, minTokensOut);
    }

    function _buy(address recipient, uint256 minTokensOut) internal returns (uint256 tokensOut) {
        if (graduated) revert AlreadyGraduated();
        if (msg.value == 0) revert ZeroAmount();

        /**
         * CO01 Ruling D: exactly the token's fee, never stacked (spec §4).
         * CO03: that fee is now per-token, 0..150 bps, fixed at creation.
         * There is no escrow. Migration is funded from the raise at graduation.
         *
         * A 0% token still pays `PLATFORM_FLOOR_PIPS` here — the curve's
         * running cost — routed 100% to the platform. After graduation it pays
         * a true 0%.
         */
        (uint256 rate, bool floorOnly) = ReaktorFees.curveRate(tradeFeePips());

        uint256 spend = msg.value;
        uint256 fee = ReaktorFees.apply_(spend, rate);
        uint256 netIn = spend - fee;
        uint256 refund;

        uint256 remaining = curveSupply - tokensSold;
        if (remaining == 0) revert CurveExhausted();

        /**
         * The graduating buy must not overpay.
         *
         * An earlier version capped `tokensOut` at `remaining` but still
         * credited the FULL netIn, so whoever crossed the line paid in full for
         * tokens they never received — arbitrarily bad for a large final buy.
         * Instead, compute the exact ETH that empties the curve, charge only
         * that (fee included, so the 1% stays honest), and refund the rest.
         */
        uint256 maxNetIn = _netInToExhaust();
        if (netIn > maxNetIn) {
            netIn = maxNetIn;
            // Gross that yields exactly this netIn after the fee. Uses the same
            // `rate` charged above, so the token's advertised fee stays honest
            // on the graduating buy too. FEE_DENOM - rate >= 985_000, so this
            // can never divide by zero.
            spend = Math.mulDiv(netIn, ReaktorFees.FEE_DENOM, ReaktorFees.FEE_DENOM - rate);
            fee = spend - netIn;
            refund = msg.value - spend;
            tokensOut = remaining;
        } else {
            tokensOut = quoteBuy(netIn);
            if (tokensOut > remaining) tokensOut = remaining;
        }

        if (tokensOut == 0) revert CurveExhausted();

        /**
         * SLIPPAGE — CO4 §6. Price-based, so a capped graduating buy that was
         * priced fairly can never revert.
         *
         * The naive check `tokensOut < minTokensOut` is correct for an ordinary
         * buy and WRONG for the buy that crosses graduation. That buy is capped
         * to the tokens the curve has left and the rest of the ETH is refunded
         * above, so a caller who sized minTokensOut against their full msg.value
         * would revert on a trade that charged them the exact price they asked
         * for. A slippage guard that fires on a fairly-priced fill is worse than
         * no guard: it teaches people to set the tolerance to zero.
         *
         * What the caller actually asserts is a PRICE — at most
         * `msg.value / minTokensOut` wei per token. Hold them to that:
         *
         *      spend / tokensOut  <=  msg.value / minTokensOut
         *
         * cross-multiplied to stay in integers. On an ordinary buy spend ==
         * msg.value and this reduces to exactly `tokensOut >= minTokensOut`, so
         * there is one rule and no branch: the capped case is not special-cased,
         * it just satisfies the same inequality.
         *
         * `refund == 0` is precisely "not capped", so the ordinary buy pays
         * nothing for this: it compares against minTokensOut untouched, and only
         * the graduating buy does the division.
         *
         * mulDiv is full-width and its result is bounded by minTokensOut, so no
         * input can overflow it — an absurd caller-supplied minTokensOut reverts
         * as SlippageBuy rather than as an arithmetic panic. msg.value is
         * non-zero, checked at the top, so it never divides by zero.
         *
         * The quotient truncates, which makes the requirement at most one
         * token-wei LOOSER than the exact price. That is the safe direction: a
         * rounding error must never invent a revert on an honestly-priced fill.
         */
        uint256 minRequired = refund == 0
            ? minTokensOut
            : Math.mulDiv(minTokensOut, spend, msg.value);
        if (tokensOut < minRequired) revert SlippageBuy(tokensOut, minRequired);

        // ---- effects before interactions ----
        tokensSold += tokensOut;
        ethRaised += netIn;

        emit Bought(recipient, spend, fee, tokensOut);

        // Fee first: the vault must see the volume before the balance change so
        // the buyer snapshots the POST-trade multiplier, not a stale one.
        _routeFee(fee, spend, floorOnly);

        if (!IERC20Min(token).transfer(recipient, tokensOut)) revert TransferFailed();

        // Return any unused ETH from an oversized final buy BEFORE graduating,
        // so the refund can never be swept into the LP.
        if (refund > 0) {
            (bool ok,) = payable(recipient).call{ value: refund }("");
            if (!ok) revert TransferFailed();
        }

        if (tokensSold >= curveSupply) _graduate();
    }

    /**
     * @notice Sell back to the curve. 1% fee routed to the vault.
     * @dev    The token's transfer hook reduces the seller's position
     *         proportionally as the tokens move (spec §8).
     */
    function sell(uint256 tokenAmount, uint256 minEthOut) external nonReentrant returns (uint256 ethOut) {
        if (graduated) revert AlreadyGraduated();
        if (tokenAmount == 0) revert ZeroAmount();

        (uint256 rate, bool floorOnly) = ReaktorFees.curveRate(tradeFeePips());

        uint256 gross = quoteSell(tokenAmount);
        uint256 fee = ReaktorFees.apply_(gross, rate);
        ethOut = gross - fee;
        // No capping is possible on a sell — the curve always has the ETH — so
        // this stays the plain comparison. The distinct error is CO4 §6.
        if (ethOut < minEthOut) revert SlippageSell(ethOut, minEthOut);

        tokensSold -= tokenAmount;
        ethRaised -= gross;

        if (!IERC20Min(token).transferFrom(msg.sender, address(this), tokenAmount)) revert TransferFailed();

        emit Sold(msg.sender, tokenAmount, ethOut, fee);

        _routeFee(fee, gross, floorOnly);

        (bool ok,) = payable(msg.sender).call{ value: ethOut }("");
        if (!ok) revert TransferFailed();
    }

    // ---------------------------------------------------------------- graduate

    /**
     * @dev Belt-and-braces graduation (brief §4). The happy path migrates
     *      atomically inside the triggering buy. If the v4 pool init reverts for
     *      any reason, we do NOT revert the buy — we flip `migrationPending` so
     *      anyone can retry permissionlessly. A token can therefore never be
     *      stranded, and there is still no privileged bot (invariant 8).
     */
    function _graduate() internal {
        graduated = true;

        address migrator = factory.migrator();
        uint256 ethForLp = ethRaised;
        uint256 tokensForLp = lpReserve;

        // A try/catch CANNOT rescue a call to an address with no code: Solidity
        // emits an extcodesize check that reverts in THIS frame, outside the
        // catch. Without this guard the graduating buy would revert outright
        // and the token would be stranded — the exact failure invariant 8
        // exists to prevent. So check for code first and defer explicitly.
        if (migrator == address(0) || migrator.code.length == 0) {
            _defer(DeferralReason.MigratorUnset);
            return;
        }

        /**
         * CO4 §1 — do not start what we cannot finish.
         *
         * Read gasleft() ONCE, before the approve. Calling it after would
         * measure a different number than the one the migration actually gets,
         * and the whole point is to compare like with like.
         */
        uint256 gasAvailable = gasleft();
        if (gasAvailable < MIGRATION_GAS_REQUIRED) {
            _defer(DeferralReason.InsufficientGas, gasAvailable);
            return;
        }

        _approveMigrator(migrator, tokensForLp);

        try IReaktorMigrator(migrator).migrate{ value: ethForLp }(token, tokensForLp) {
            emit Graduated(ethForLp, tokensForLp);
            ethRaised = 0;
        } catch {
            /**
             * Reaching here with the guard above passed means the pool genuinely
             * refused — the reason is not muddied by a gas budget any more.
             *
             * The approve granted just above is deliberately NOT revoked. The
             * migrator is trusted (it is the factory's own), the allowance is
             * scoped to exactly lpReserve, and migrate() re-approves the same
             * amount before retrying. Clearing it here would cost gas in the one
             * path where gas is already scarce.
             */
            _defer(DeferralReason.PoolInitFailed);
        }
    }

    /// @dev Park the token in the retryable state. `migrate()` is the way out.
    function _defer(DeferralReason reason) private {
        _defer(reason, gasleft());
    }

    function _defer(DeferralReason reason, uint256 gasAvailable) private {
        migrationPending = true;
        emit GraduationDeferred(token, reason, gasAvailable);
    }

    /// @notice Permissionless retry of a deferred migration. Anyone may call.
    function migrate() external nonReentrant {
        if (!graduated) revert NotGraduated();
        if (!migrationPending) revert MigrationNotPending();

        migrationPending = false;
        uint256 ethForLp = ethRaised;
        ethRaised = 0;

        address migrator = factory.migrator();
        _approveMigrator(migrator, lpReserve);
        IReaktorMigrator(migrator).migrate{ value: ethForLp }(token, lpReserve);
        emit Graduated(ethForLp, lpReserve);
    }

    /**
     * @dev Approve the migrator to pull exactly the LP reserve, and nothing
     *      more, immediately before handing over. The migrator uses
     *      transferFrom, so without this the whole graduation would revert and
     *      every token would end up permanently stuck in the deferred state.
     *
     *      Scoped to the exact amount rather than type(uint256).max: the
     *      migrator never needs a standing allowance over the curve's balance.
     */
    function _approveMigrator(address migrator, uint256 amount) internal {
        if (!IERC20Min(token).approve(migrator, amount)) revert TransferFailed();
    }

    receive() external payable { }

    uint256[40] private __gap;
}
