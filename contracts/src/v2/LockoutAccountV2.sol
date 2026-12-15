// SPDX-License-Identifier: MIT
// Session bells and cooldowns intentionally use chain timestamps.
// Loss conversions are guarded by sign checks and seal bounds.
pragma solidity 0.8.35;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {PoolInfo, Rules, IStock, IRegistry, IBurnable} from "../interfaces/Markets.sol";
import {LockoutFactoryV2} from "./LockoutFactoryV2.sol";
import {MarketChecks} from "../lib/MarketChecks.sol";
import {MarketChecksV2} from "./MarketChecksV2.sol";
import {MintWindow} from "../lib/MintWindow.sol";
import {VenueSwap} from "../lib/VenueSwap.sol";

contract LockoutAccountV2 is VenueSwap {
    using SafeERC20 for IERC20;
    using SafeCast for uint256;

    uint8 public constant REASON_REALIZED_LOSS = 1;
    uint8 public constant REASON_MTM_LOSS = 2;
    uint8 public constant REASON_LOSS_STREAK = 3;
    uint8 public constant REASON_MAX_TRADES = 4;
    uint8 public constant REASON_MANUAL_HALT = 5;
    uint8 public constant REASON_EMERGENCY_BROKEN = 6;
    uint64 public constant MIN_SEAL_DURATION = 1 hours;
    uint64 public constant MAX_SEAL_DURATION = 7 days;
    uint256 public constant AGENT_MAX_FEED_AGE = 90_000;
    uint16 public constant MAX_SLIPPAGE_BPS = 1_000;

    address public owner;
    address public agent;
    LockoutFactoryV2 public factory;
    bool public sealed_;
    bool public halted;
    bool public sessionBroken;
    uint64 public sessionId;
    uint64 public unlockAt;
    uint64 public cooldownUntil;
    uint256 public sealedFeedSeq;
    address public bondToken;
    uint256 public bondAmount;
    Rules public rules;

    uint256 public trackedUsdg;
    uint256 public totalOpenCostBasisUsdg;
    int256 public realizedPnlUsdg;
    uint32 public consecutiveLosses;
    uint32 public sessionTradeCount;
    mapping(address => uint256) public trackedShares;
    mapping(address => uint256) public costBasisUsdg;
    mapping(address => uint64) public pendingRebaseSession;
    mapping(address => uint64) public carriedUnrebased;
    address[] private _heldAssets;
    mapping(address => uint256) private _heldIndex;
    bool private _initialized;
    bool private transient _entered;

    struct Order {
        address stock;
        uint256 amount;
        uint256 minOut;
        bytes32 poolRef;
    }

    struct Mark {
        uint256 unrealized;
        address unavailable;
        address unpriced;
    }

    event SessionSealed(uint64 indexed sessionId, uint64 unlockAt, uint256 bondAmount, Rules rules);
    event RulesTightened(uint64 indexed sessionId, Rules rules);
    event BuyExecuted(
        uint64 indexed sessionId, address indexed caller, address indexed stock,
        uint256 usdgPaid, uint256 sharesOut, bytes32 poolRef
    );
    event SellExecuted(
        uint64 indexed sessionId, address indexed caller, address indexed stock,
        uint256 sharesPaid, uint256 usdgOut, int256 tradePnl, bytes32 poolRef
    );
    event LockoutTriggered(
        uint64 indexed sessionId, uint8 indexed reasonCode, int256 realizedPnlUsdg, uint256 unrealizedLossUsdg
    );
    event SessionReleased(uint64 indexed sessionId, uint256 refundedBond, int256 finalRealizedPnl, bool wasHalted);
    event SessionBrokenAndBurned(uint64 indexed sessionId, uint256 burnedBond);
    event CostRebased(uint64 indexed sessionId, address indexed stock, uint256 oldCost, uint256 newCost);
    event Deposited(uint256 amount);
    event Withdrawn(address indexed token, uint256 amount);
    event Swept(address indexed token, uint256 amount);
    event AgentSet(address indexed agent);

    error NotOwner();
    error NotAuthorized();
    error AlreadyInitialized();
    error AlreadySealed();
    error NotSealed();
    error SessionEnded();
    error SessionNotEnded();
    error BadDuration();
    error TokenNotSet();
    error ZeroLimit();
    error LimitTooLarge();
    error RuleOutOfRange();
    error BadAgent();
    error InsufficientBond(uint256 provided, uint256 required);
    error CannotLoosenWhileSealed();
    error AccountHalted();
    error CooldownActive(uint64 until);
    error AssetNotListed(address stock);
    error PoolNotListed(address stock, bytes32 poolRef);
    error OverPerTradeCap();
    error OverOpenCostCap();
    error InsufficientTracked();
    error ZeroAmount();
    error TokenPaused(address stock);
    error OracleFlagged(address stock);
    error AccountBlocked();
    error OutsideMintWindow();
    error FeedRequiredOrStale(address stock, uint256 age);
    error MarkUnavailable(address stock);
    error UnpricedHolding(address stock);
    error AgentNeedsLiveFeed(address stock);
    error SlippageVsFeedExceeded();
    error MinOutNotMet();
    error BurnNotVerified();
    error Reentrancy();
    error BuyPreview(uint256 sharesOut, uint256 usdgPaid, uint8 reasonCode);
    error SellPreview(uint256 usdgOut, int256 tradePnl);
    error GateRevert(uint8 gateIndex, bytes errorData);

    constructor() { _initialized = true; }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier locked() {
        _enter();
        _;
        _entered = false;
    }

    function _enter() private {
        if (_entered) revert Reentrancy();
        _entered = true;
    }

    function initialize(address owner_, address agent_, address factory_) external locked {
        if (_initialized) revert AlreadyInitialized();
        if (owner_ == address(0) || factory_ != msg.sender) revert NotAuthorized();
        if (owner_ == agent_) revert BadAgent();
        _initialized = true;
        owner = owner_;
        agent = agent_;
        factory = LockoutFactoryV2(factory_);
    }

    function depositUsdg(uint256 amount) external locked onlyOwner {
        if (amount == 0) revert ZeroAmount();
        uint256 received = _receive(IERC20(factory.usdg()), amount);
        trackedUsdg += received;
        emit Deposited(received);
    }

    function setAgent(address next) external locked onlyOwner {
        if (next == owner) revert BadAgent();
        if (sealed_ && next != address(0)) revert CannotLoosenWhileSealed();
        agent = next;
        emit AgentSet(next);
    }

    function seal(Rules calldata next, uint64 bell, uint256 bond) external locked onlyOwner {
        if (sealed_) revert AlreadySealed();
        address token = factory.token();
        if (token == address(0)) revert TokenNotSet();
        // forge-lint: disable-next-line(block-timestamp)
        if (bell < block.timestamp + MIN_SEAL_DURATION || bell > block.timestamp + MAX_SEAL_DURATION) {
            revert BadDuration();
        }
        if (next.maxDailyLossUsdg == 0 || next.maxPerTradeUsdg == 0 || next.maxOpenCostBasisUsdg == 0) {
            revert ZeroLimit();
        }
        if (next.maxDailyLossUsdg > uint256(type(int256).max)) revert LimitTooLarge();
        if (next.maxSlippageBps > MAX_SLIPPAGE_BPS) revert RuleOutOfRange();
        uint256 required = factory.minBondPerDay() * Math.ceilDiv(bell - block.timestamp, 1 days);
        if (bond < required) revert InsufficientBond(bond, required);
        uint256 received = _receive(IERC20(token), bond);
        if (received < required) revert InsufficientBond(received, required);

        ++sessionId;
        sealed_ = true;
        halted = false;
        sessionBroken = false;
        unlockAt = bell;
        sealedFeedSeq = factory.feedSeq();
        cooldownUntil = 0;
        bondAmount = received;
        bondToken = token;
        rules = next;
        realizedPnlUsdg = 0;
        consecutiveLosses = 0;
        sessionTradeCount = 0;
        _startMarks();
        emit SessionSealed(sessionId, bell, received, next);
    }

    function tighten(Rules calldata next) external locked onlyOwner {
        if (!sealed_) revert NotSealed();
        Rules memory old = rules;
        if (
            next.maxDailyLossUsdg > old.maxDailyLossUsdg || next.maxPerTradeUsdg > old.maxPerTradeUsdg
            || next.maxOpenCostBasisUsdg > old.maxOpenCostBasisUsdg
            || _raisesLimit(old.maxConsecutiveLosses, next.maxConsecutiveLosses)
            || _raisesLimit(old.maxTradesPerSession, next.maxTradesPerSession)
            || next.cooldownSec < old.cooldownSec || _raisesLimit(old.maxFeedAgeSec, next.maxFeedAgeSec)
            || _raisesLimit(old.maxSlippageBps, next.maxSlippageBps)
            || (old.maxSlippageBps == 0 && next.maxSlippageBps != 0)
            || (old.requireLiveFeed && !next.requireLiveFeed)
            || (old.blockOutsideMintWindow && !next.blockOutsideMintWindow)
        ) revert CannotLoosenWhileSealed();
        rules = next;
        _rebasePending();
        emit RulesTightened(sessionId, next);
        _trip();
    }

    function _raisesLimit(uint256 old, uint256 next) private pure returns (bool) {
        return old != 0 && (next == 0 || next > old);
    }

    function manualHalt() external locked onlyOwner {
        if (!sealed_) revert NotSealed();
        _rebasePending();
        if (!halted) _halt(REASON_MANUAL_HALT, _marks().unrealized);
    }

    function tripIfBreached() external locked returns (bool) {
        if (!sealed_) revert NotSealed();
        _rebasePending();
        _trip();
        return halted;
    }

    function release() external locked {
        if (!sealed_) revert NotSealed();
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp < unlockAt) revert SessionNotEnded();
        uint256 refund = bondAmount;
        bool wasHalted = halted;
        sealed_ = false;
        halted = false;
        sessionBroken = false;
        bondAmount = 0;
        if (refund != 0) IERC20(bondToken).safeTransfer(owner, refund);
        emit SessionReleased(sessionId, refund, realizedPnlUsdg, wasHalted);
    }

    function withdraw(address token, uint256 amount) external locked onlyOwner {
        if (sealed_) revert SessionNotEnded();
        _withdraw(token, amount);
    }

    function emergencyWithdraw(address token, uint256 amount) external locked onlyOwner {
        if (!sealed_) revert NotSealed();
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp >= unlockAt) revert SessionEnded();
        if (amount == 0) revert ZeroAmount();
        _rebasePending();
        if (!sessionBroken) {
            uint256 amountToBurn = bondAmount;
            bondAmount = 0;
            sessionBroken = true;
            uint256 supply = IERC20(bondToken).totalSupply();
            IBurnable(bondToken).burn(amountToBurn);
            uint256 remaining = IERC20(bondToken).totalSupply();
            if (remaining > supply || supply - remaining != amountToBurn) revert BurnNotVerified();
            emit SessionBrokenAndBurned(sessionId, amountToBurn);
            _halt(REASON_EMERGENCY_BROKEN, _marks().unrealized);
        }
        _withdraw(token, amount);
    }

    function _withdraw(address token, uint256 amount) private {
        if (amount == 0) revert ZeroAmount();
        if (token == factory.usdg()) {
            if (amount > trackedUsdg) revert InsufficientTracked();
            trackedUsdg -= amount;
        } else {
            if (amount > trackedShares[token]) revert InsufficientTracked();
            _removeShares(token, amount);
        }
        IERC20(token).safeTransfer(owner, amount);
        emit Withdrawn(token, amount);
    }

    function sweep(address token) external locked onlyOwner {
        if (sealed_) revert SessionNotEnded();
        uint256 tracked = token == factory.usdg() ? trackedUsdg : trackedShares[token];
        uint256 balance = IERC20(token).balanceOf(address(this));
        if (balance <= tracked) revert ZeroAmount();
        uint256 amount = balance - tracked;
        IERC20(token).safeTransfer(owner, amount);
        emit Swept(token, amount);
    }

    function _receive(IERC20 token, uint256 amount) private returns (uint256) {
        uint256 before = token.balanceOf(address(this));
        token.safeTransferFrom(msg.sender, address(this), amount);
        return token.balanceOf(address(this)) - before;
    }

    function buy(address stock, uint256 usdgIn, uint256 minSharesOut, bytes32 poolRef)
        external locked returns (uint256)
    {
        (uint256 shares,,) = _buy(msg.sender, Order(stock, usdgIn, minSharesOut, poolRef), false);
        return shares;
    }

    function sell(address stock, uint256 sharesIn, uint256 minUsdgOut, bytes32 poolRef)
        external locked returns (uint256)
    {
        (uint256 usdgOut,) = _sell(msg.sender, Order(stock, sharesIn, minUsdgOut, poolRef), false);
        return usdgOut;
    }

    function simulateBuy(address caller, address stock, uint256 usdgIn, uint256 minSharesOut, bytes32 poolRef)
        external
    {
        _enter();
        (uint256 shares, uint256 paid, uint8 reason) = _buy(caller, Order(stock, usdgIn, minSharesOut, poolRef), true);
        revert BuyPreview(shares, paid, reason);
    }

    function simulateSell(address caller, address stock, uint256 sharesIn, uint256 minUsdgOut, bytes32 poolRef)
        external
    {
        _enter();
        (uint256 amount, int256 pnl) = _sell(caller, Order(stock, sharesIn, minUsdgOut, poolRef), true);
        revert SellPreview(amount, pnl);
    }

    function _buy(address caller, Order memory order, bool simulation)
        private returns (uint256 sharesOut, uint256 paid, uint8 reason)
    {
        bool delegated = _isAgent(caller, simulation);
        if (!sealed_) _reject(simulation, 1, abi.encodeWithSelector(NotSealed.selector)); // @gate buy.01 NotSealed
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp >= unlockAt) _reject(simulation, 2, abi.encodeWithSelector(SessionEnded.selector)); // @gate buy.02 SessionEnded
        if (halted || sessionBroken) _reject(simulation, 3, abi.encodeWithSelector(AccountHalted.selector)); // @gate buy.03 AccountHalted
        if (rules.maxTradesPerSession != 0 && sessionTradeCount >= rules.maxTradesPerSession)
            _reject(simulation, 4, abi.encodeWithSelector(AccountHalted.selector)); // @gate buy.04 AccountHalted

        address unavailable = _rebasePending();
        Mark memory mark = _marks();
        if (_effectiveLoss(mark.unrealized) >= rules.maxDailyLossUsdg) {
            _halt(REASON_MTM_LOSS, mark.unrealized); // @latch buy.05 REASON_MTM_LOSS
            return (0, 0, REASON_MTM_LOSS);
        }
        if (unavailable == address(0)) unavailable = mark.unavailable;
        if (unavailable != address(0))
            _reject(simulation, 5, abi.encodeWithSelector(MarkUnavailable.selector, unavailable)); // @gate buy.05 MarkUnavailable
        if (rules.requireLiveFeed && mark.unpriced != address(0))
            _reject(simulation, 5, abi.encodeWithSelector(UnpricedHolding.selector, mark.unpriced)); // @gate buy.05 UnpricedHolding

        (PoolInfo memory pool, MarketChecks.Quote memory quote) = _buyOrderChecks(order, delegated, simulation);
        (paid, sharesOut) = _swap(pool, factory.usdg(), order.stock, order.amount, simulation); // @swap buy
        if (sharesOut == 0 || sharesOut < order.minOut)
            _reject(simulation, 20, abi.encodeWithSelector(MinOutNotMet.selector)); // @gate buy.20 MinOutNotMet
        uint256 bps = rules.maxSlippageBps;
        if (quote.answer != 0 && bps != 0 && !_withinBand(paid, sharesOut, quote.answer, MarketChecks.BPS + bps, true))
            _reject(simulation, 21, abi.encodeWithSelector(SlippageVsFeedExceeded.selector)); // @gate buy.21 SlippageVsFeedExceeded
        reason = _recordBuy(caller, order, paid, sharesOut);
    }

    function _buyOrderChecks(Order memory order, bool delegated, bool simulation)
        private view returns (PoolInfo memory pool, MarketChecks.Quote memory quote)
    {
        address stock = order.stock;
        if (order.amount == 0) _reject(simulation, 6, abi.encodeWithSelector(ZeroAmount.selector)); // @gate buy.06 ZeroAmount
        if (order.amount > trackedUsdg) _reject(simulation, 7, abi.encodeWithSelector(InsufficientTracked.selector)); // @gate buy.07 InsufficientTracked
        if (!factory.isListed(stock)) _reject(simulation, 8, abi.encodeWithSelector(AssetNotListed.selector, stock)); // @gate buy.08 AssetNotListed
        pool = factory.pools(order.poolRef);
        if (pool.stock != stock) _reject(simulation, 9, abi.encodeWithSelector(PoolNotListed.selector, stock, order.poolRef)); // @gate buy.09 PoolNotListed
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp < cooldownUntil) _reject(simulation, 10, abi.encodeWithSelector(CooldownActive.selector, cooldownUntil)); // @gate buy.10 CooldownActive
        if (order.amount > rules.maxPerTradeUsdg) _reject(simulation, 11, abi.encodeWithSelector(OverPerTradeCap.selector)); // @gate buy.11 OverPerTradeCap
        if (totalOpenCostBasisUsdg > rules.maxOpenCostBasisUsdg
            || order.amount > rules.maxOpenCostBasisUsdg - totalOpenCostBasisUsdg)
            _reject(simulation, 12, abi.encodeWithSelector(OverOpenCostCap.selector)); // @gate buy.12 OverOpenCostCap
        address feed = sessionFeed(stock);
        quote = MarketChecks.read(feed);
        if (delegated && !_agentEligible(stock, quote, simulation, 13))
            _reject(simulation, 13, abi.encodeWithSelector(AgentNeedsLiveFeed.selector, stock)); // @gate buy.13 AgentNeedsLiveFeed
        if (_flag(stock, abi.encodeCall(IStock.paused, ()), simulation, 14))
            _reject(simulation, 14, abi.encodeWithSelector(TokenPaused.selector, stock)); // @gate buy.14 TokenPaused
        if (_flag(stock, abi.encodeCall(IStock.oraclePaused, ()), simulation, 15))
            _reject(simulation, 15, abi.encodeWithSelector(OracleFlagged.selector, stock)); // @gate buy.15 OracleFlagged
        if (_flag(factory.registry(), abi.encodeCall(IRegistry.isBlocked, (address(this))), simulation, 16))
            _reject(simulation, 16, abi.encodeWithSelector(AccountBlocked.selector)); // @gate buy.16 AccountBlocked
        if (rules.blockOutsideMintWindow && MintWindow.isOutside(block.timestamp))
            _reject(simulation, 17, abi.encodeWithSelector(OutsideMintWindow.selector)); // @gate buy.17 OutsideMintWindow
        if (MarketChecksV2.ownerFeedRequired(quote, rules))
            _reject(simulation, 18, abi.encodeWithSelector(FeedRequiredOrStale.selector, stock, quote.age)); // @gate buy.18 FeedRequiredOrStale
        if (feed == address(0) && order.minOut == 0)
            _reject(simulation, 19, abi.encodeWithSelector(MinOutNotMet.selector)); // @gate buy.19 MinOutNotMet
    }

    function _recordBuy(address caller, Order memory order, uint256 paid, uint256 received) private returns (uint8) {
        trackedUsdg -= paid;
        trackedShares[order.stock] += received;
        costBasisUsdg[order.stock] += paid;
        totalOpenCostBasisUsdg += paid;
        if (sessionTradeCount != type(uint32).max) ++sessionTradeCount;
        if (_heldIndex[order.stock] == 0) {
            _heldAssets.push(order.stock);
            _heldIndex[order.stock] = _heldAssets.length;
        }
        emit BuyExecuted(sessionId, caller, order.stock, paid, received, order.poolRef);
        return _trip();
    }

    function _sell(address caller, Order memory order, bool simulation)
        private returns (uint256 usdgOut, int256 tradePnl)
    {
        bool delegated = _isAgent(caller, simulation);
        address stock = order.stock;
        if (order.amount == 0) _reject(simulation, 1, abi.encodeWithSelector(ZeroAmount.selector)); // @gate sell.01 ZeroAmount
        if (order.amount > trackedShares[stock]) _reject(simulation, 2, abi.encodeWithSelector(InsufficientTracked.selector)); // @gate sell.02 InsufficientTracked
        PoolInfo memory pool = factory.pools(order.poolRef);
        if (pool.stock != stock) _reject(simulation, 3, abi.encodeWithSelector(PoolNotListed.selector, stock, order.poolRef)); // @gate sell.03 PoolNotListed
        if (delegated && !sealed_) _reject(simulation, 4, abi.encodeWithSelector(NotSealed.selector)); // @gate sell.04 NotSealed
        uint256 answer = 0;
        if (delegated) {
            address unavailable = _rebasePending();
            MarketChecks.Quote memory quote = MarketChecks.read(sessionFeed(stock));
            if (unavailable == address(0) && !_agentEligible(stock, quote, simulation, 5)) unavailable = stock;
            if (unavailable != address(0))
                _reject(simulation, 5, abi.encodeWithSelector(AgentNeedsLiveFeed.selector, unavailable)); // @gate sell.05 AgentNeedsLiveFeed
            answer = quote.answer;
        }
        uint256 paid;
        (paid, usdgOut) = _swap(pool, stock, factory.usdg(), order.amount, simulation); // @swap sell
        if (usdgOut < order.minOut) _reject(simulation, 6, abi.encodeWithSelector(MinOutNotMet.selector)); // @gate sell.06 MinOutNotMet
        if (delegated && _sellBelowBand(usdgOut, paid, answer))
            _reject(simulation, 7, abi.encodeWithSelector(SlippageVsFeedExceeded.selector)); // @gate sell.07 SlippageVsFeedExceeded
        if (paid != 0) tradePnl = _recordSell(stock, paid, usdgOut);
        emit SellExecuted(sessionId, caller, stock, paid, usdgOut, tradePnl, order.poolRef);
    }

    function _sellBelowBand(uint256 usdgOut, uint256 paid, uint256 answer) private view returns (bool) {
        return !_withinBand(usdgOut, paid, answer, MarketChecks.BPS - rules.maxSlippageBps, false);
    }

    function _recordSell(address stock, uint256 paid, uint256 usdgOut) private returns (int256 tradePnl) {
        if (_isPending(stock)) _tryRebase(stock);
        bool excludeGain = sealed_ && (_isPending(stock) || carriedUnrebased[stock] == sessionId);
        uint256 removed = _removeShares(stock, paid);
        trackedUsdg += usdgOut;
        tradePnl = usdgOut.toInt256() - removed.toInt256();
        if (!sealed_) return tradePnl;
        if (excludeGain && tradePnl > 0) tradePnl = 0;
        realizedPnlUsdg += tradePnl;
        if (tradePnl < -1) {
            if (consecutiveLosses != type(uint32).max) ++consecutiveLosses;
            uint64 cooldown = uint64(block.timestamp) + rules.cooldownSec;
            if (rules.cooldownSec != 0 && cooldown > cooldownUntil) cooldownUntil = cooldown;
        } else if (tradePnl >= 0) {
            consecutiveLosses = 0;
        }
        _trip();
    }

    function _isAgent(address caller, bool simulation) private view returns (bool) {
        if (caller == owner) return false;
        if (caller == address(0) || caller != agent) _reject(simulation, 0, abi.encodeWithSelector(NotAuthorized.selector));
        return true;
    }

    function _agentEligible(address stock, MarketChecks.Quote memory quote, bool simulation, uint8 gate)
        private view returns (bool)
    {
        return MarketChecks.agentEligible(quote, false, rules)
            && !_flag(stock, abi.encodeCall(IStock.oraclePaused, ()), simulation, gate);
    }

    function _flag(address target, bytes memory callData, bool simulation, uint8 gate) private view returns (bool) {
        (bool ok, bool raised, bytes memory reason) = MarketChecks.flag(target, callData);
        if (!ok) _reject(simulation, gate, reason);
        return raised;
    }

    function _swap(PoolInfo memory pool, address input, address output, uint256 amount, bool simulation)
        private returns (uint256, uint256)
    {
        try this.executeSwap(pool, input, output, amount) returns (uint256 paid, uint256 received) {
            return (paid, received);
        } catch (bytes memory reason) {
            _reject(simulation, 255, reason);
        }
    }

    function _reject(bool simulation, uint8 gate, bytes memory reason) private pure {
        if (simulation) revert GateRevert(gate, reason);
        assembly ("memory-safe") { revert(add(reason, 32), mload(reason)) }
    }

    function _withinBand(uint256 usd, uint256 shares, uint256 answer, uint256 factor, bool buying)
        private pure returns (bool)
    {
        (uint256 usdHigh, uint256 usdLow) = Math.mul512(usd, MarketChecks.BPS * MarketChecks.PRICE_SCALE);
        (uint256 markHigh, uint256 markLow) = Math.mul512(shares, answer);
        (uint256 highOverflow, uint256 high) = Math.mul512(markHigh, factor);
        (uint256 carry, uint256 low) = Math.mul512(markLow, factor);
        if (highOverflow != 0 || high > type(uint256).max - carry) return buying;
        high += carry;
        if (high != usdHigh) return buying ? usdHigh < high : usdHigh > high;
        return buying ? usdLow <= low : usdLow >= low;
    }

    function sessionRules() external view returns (Rules memory) { return rules; }

    function heldAssets() external view returns (address[] memory) { return _heldAssets; }

    function sessionFeed(address stock) public view returns (address) {
        if (!sealed_) return factory.assetFeed(stock);
        uint256 sequence = factory.feedSeqOf(stock);
        return sequence != 0 && sequence <= sealedFeedSeq ? factory.assetFeed(stock) : address(0);
    }

    function _isPending(address stock) private view returns (bool) {
        return sealed_ && pendingRebaseSession[stock] == sessionId;
    }

    function _startMarks() private {
        for (uint256 i; i < _heldAssets.length; ++i) {
            address stock = _heldAssets[i];
            if (sessionFeed(stock) == address(0)) carriedUnrebased[stock] = sessionId;
            else if (!_tryRebase(stock)) pendingRebaseSession[stock] = sessionId;
        }
    }

    function _tryRebase(address stock) private returns (bool) {
        uint256 answer = MarketChecks.read(sessionFeed(stock)).answer;
        if (answer == 0) return false;
        uint256 oldCost = costBasisUsdg[stock];
        uint256 cost = _markValue(trackedShares[stock], answer, Math.Rounding.Ceil);
        costBasisUsdg[stock] = cost;
        totalOpenCostBasisUsdg = totalOpenCostBasisUsdg - oldCost + cost;
        delete pendingRebaseSession[stock];
        emit CostRebased(sessionId, stock, oldCost, cost);
        return true;
    }

    function _rebasePending() private returns (address firstUnavailable) {
        for (uint256 i; i < _heldAssets.length; ++i) {
            address stock = _heldAssets[i];
            if (_isPending(stock) && !_tryRebase(stock) && firstUnavailable == address(0)) firstUnavailable = stock;
        }
    }

    function _removeShares(address stock, uint256 paid) private returns (uint256 cost) {
        uint256 shares = trackedShares[stock];
        cost = Math.mulDiv(costBasisUsdg[stock], paid, shares, Math.Rounding.Ceil);
        costBasisUsdg[stock] -= cost;
        totalOpenCostBasisUsdg -= cost;
        trackedShares[stock] = shares - paid;
        if (paid == shares) {
            uint256 index = _heldIndex[stock] - 1;
            address last = _heldAssets[_heldAssets.length - 1];
            _heldAssets[index] = last;
            _heldIndex[last] = index + 1;
            _heldAssets.pop();
            delete _heldIndex[stock];
            delete pendingRebaseSession[stock];
            delete carriedUnrebased[stock];
        }
    }

    function _markValue(uint256 shares, uint256 answer, Math.Rounding rounding) private pure returns (uint256) {
        return Math.mulDiv(shares, answer, MarketChecks.PRICE_SCALE, rounding);
    }

    function positionMark(address stock)
        public view returns (address feed, MarketChecks.Quote memory quote, uint256 cost, bool pending)
    {
        feed = sessionFeed(stock);
        quote = MarketChecks.read(feed);
        pending = _isPending(stock);
        cost = costBasisUsdg[stock];
        if (pending && quote.answer != 0) cost = _markValue(trackedShares[stock], quote.answer, Math.Rounding.Ceil);
    }

    function _marks() private view returns (Mark memory mark) {
        for (uint256 i; i < _heldAssets.length; ++i) {
            address stock = _heldAssets[i];
            (address feed, MarketChecks.Quote memory quote, uint256 cost,) = positionMark(stock);
            if (feed == address(0)) {
                if (mark.unpriced == address(0)) mark.unpriced = stock;
                continue;
            }
            if (quote.answer == 0) {
                if (mark.unavailable == address(0)) mark.unavailable = stock;
            } else {
                uint256 value = _markValue(trackedShares[stock], quote.answer, Math.Rounding.Floor);
                if (value < cost) mark.unrealized += cost - value;
            }
        }
    }

    function currentUnrealizedLossUsdg() external view returns (uint256) { return _marks().unrealized; }

    function effectiveTotalLossUsdg() external view returns (uint256) { return _effectiveLoss(_marks().unrealized); }

    function _effectiveLoss(uint256 unrealized) private view returns (uint256) {
        int256 pnl = realizedPnlUsdg;
        if (pnl < 0) {
            uint256 loss = uint256(-(pnl + 1)) + 1;
            return loss > type(uint256).max - unrealized ? type(uint256).max : unrealized + loss;
        }
        // forge-lint: disable-next-line(unsafe-typecast)
        uint256 gain = uint256(pnl);
        return unrealized > gain ? unrealized - gain : 0;
    }

    function _trip() private returns (uint8 reason) {
        if (halted) return 0;
        uint256 unrealized = _marks().unrealized;
        if (realizedPnlUsdg <= -int256(rules.maxDailyLossUsdg)) reason = REASON_REALIZED_LOSS;
        else if (_effectiveLoss(unrealized) >= rules.maxDailyLossUsdg) reason = REASON_MTM_LOSS;
        else if (rules.maxConsecutiveLosses != 0 && consecutiveLosses >= rules.maxConsecutiveLosses) reason = REASON_LOSS_STREAK;
        else if (rules.maxTradesPerSession != 0 && sessionTradeCount >= rules.maxTradesPerSession) reason = REASON_MAX_TRADES;
        if (reason != 0) _halt(reason, unrealized);
    }

    function _halt(uint8 reason, uint256 unrealized) private {
        halted = true;
        emit LockoutTriggered(sessionId, reason, realizedPnlUsdg, unrealized);
    }
}
