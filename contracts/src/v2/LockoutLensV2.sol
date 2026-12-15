// SPDX-License-Identifier: MIT
// Four-byte conversions intentionally extract revert selectors.
pragma solidity 0.8.35;

import {LockoutAccountV2} from "./LockoutAccountV2.sol";
import {LockoutFactoryV2} from "./LockoutFactoryV2.sol";
import {Rules, IStock, IRegistry} from "../interfaces/Markets.sol";
import {MarketChecks} from "../lib/MarketChecks.sol";
import {MarketChecksV2} from "./MarketChecksV2.sol";
import {MintWindow} from "../lib/MintWindow.sol";

contract LockoutLensV2 {
    enum BuyVerdict { PASS, REVERT, HALT_LATCHED }
    enum SellVerdict { PASS, REVERT }

    struct Position {
        address stock;
        uint256 shares;
        uint256 cost;
        uint256 markCost;
        address feed;
        uint256 answer;
        uint256 age;
        bool pending;
        bool unreconciled;
    }

    struct State {
        bool exists;
        bool sealed_;
        bool halted;
        bool sessionBroken;
        uint64 sessionId;
        uint64 unlockAt;
        uint256 sealedFeedSeq;
        uint64 cooldownUntil;
        Rules rules;
        address bondToken;
        uint256 bondAmount;
        uint256 trackedUsdg;
        int256 realizedPnlUsdg;
        uint256 unrealizedLossUsdg;
        uint256 effectiveTotalLossUsdg;
        uint32 sessionTradeCount;
        uint32 consecutiveLosses;
        address agent;
        Position[] positions;
        address[] unavailable;
    }

    struct ChainGates {
        bool paused;
        bool oraclePaused;
        bool blocked;
        bool registrySkipped;
        bool outsideWindow;
        bool feedRequiredOrStale;
        bool agentNeedsLiveFeed;
        uint256 answer;
        uint256 age;
    }

    struct Market {
        address stock;
        address feed;
        bytes32[] poolRefs;
        ChainGates gates;
        bool agentCanBuy;
        bool agentCanSell;
    }

    LockoutFactoryV2 public immutable factory;

    error UnknownAccount(address account);

    constructor(LockoutFactoryV2 factory_) { factory = factory_; }

    /// @notice Simulate a buy with eth_call. Simulated state changes always roll back.
    function previewBuy(address account, address caller, address stock, uint256 usdgIn, uint256 minOut, bytes32 poolRef)
        external returns (BuyVerdict verdict, uint8 gateIndex, bytes4 errorSelector, uint8 reasonCode, uint256 sharesOut)
    {
        if (!factory.isAccount(account)) return (BuyVerdict.REVERT, 0, UnknownAccount.selector, 0, 0);
        try LockoutAccountV2(account).simulateBuy(caller, stock, usdgIn, minOut, poolRef) {
            return (BuyVerdict.REVERT, 255, bytes4(0), 0, 0);
        } catch (bytes memory data) {
            // forge-lint: disable-next-line(unsafe-typecast)
            bytes4 selector = bytes4(data);
            if (selector == LockoutAccountV2.BuyPreview.selector && data.length == 100) {
                (sharesOut,, reasonCode) = abi.decode(_arguments(data), (uint256, uint256, uint8));
                return sharesOut == 0
                    ? (BuyVerdict.HALT_LATCHED, 5, bytes4(0), reasonCode, 0)
                    : (BuyVerdict.PASS, 0, bytes4(0), reasonCode, sharesOut);
            }
            (gateIndex, errorSelector) = _failure(selector, data);
            return (BuyVerdict.REVERT, gateIndex, errorSelector, 0, 0);
        }
    }

    /// @notice Simulate a sell with eth_call. Simulated state changes always roll back.
    function previewSell(address account, address caller, address stock, uint256 sharesIn, uint256 minOut, bytes32 poolRef)
        external returns (SellVerdict verdict, uint8 gateIndex, bytes4 errorSelector, uint256 usdgOut, int256 tradePnl)
    {
        if (!factory.isAccount(account)) return (SellVerdict.REVERT, 0, UnknownAccount.selector, 0, 0);
        try LockoutAccountV2(account).simulateSell(caller, stock, sharesIn, minOut, poolRef) {
            return (SellVerdict.REVERT, 255, bytes4(0), 0, 0);
        } catch (bytes memory data) {
            // forge-lint: disable-next-line(unsafe-typecast)
            bytes4 selector = bytes4(data);
            if (selector == LockoutAccountV2.SellPreview.selector && data.length == 68) {
                (usdgOut, tradePnl) = abi.decode(_arguments(data), (uint256, int256));
                return (SellVerdict.PASS, 0, bytes4(0), usdgOut, tradePnl);
            }
            (gateIndex, errorSelector) = _failure(selector, data);
            return (SellVerdict.REVERT, gateIndex, errorSelector, 0, 0);
        }
    }

    function _failure(bytes4 selector, bytes memory data) private pure returns (uint8, bytes4) {
        if (selector == LockoutAccountV2.GateRevert.selector) {
            (uint8 gate, bytes memory reason) = abi.decode(_arguments(data), (uint8, bytes));
            // forge-lint: disable-next-line(unsafe-typecast)
            return (gate, bytes4(reason));
        }
        return (255, selector);
    }

    function _arguments(bytes memory data) private pure returns (bytes memory payload) {
        payload = new bytes(data.length - 4);
        assembly ("memory-safe") { mcopy(add(payload, 32), add(data, 36), mload(payload)) }
    }

    function accountState(address account) external view returns (State memory result) {
        result.exists = factory.isAccount(account);
        if (!result.exists) return result;
        LockoutAccountV2 instance = LockoutAccountV2(account);
        result.sealed_ = instance.sealed_();
        result.halted = instance.halted();
        result.sessionBroken = instance.sessionBroken();
        result.sessionId = instance.sessionId();
        result.unlockAt = instance.unlockAt();
        result.sealedFeedSeq = instance.sealedFeedSeq();
        result.cooldownUntil = instance.cooldownUntil();
        result.rules = instance.sessionRules();
        result.bondAmount = instance.bondAmount();
        result.bondToken = instance.bondToken();
        result.trackedUsdg = instance.trackedUsdg();
        result.realizedPnlUsdg = instance.realizedPnlUsdg();
        result.unrealizedLossUsdg = instance.currentUnrealizedLossUsdg();
        result.effectiveTotalLossUsdg = instance.effectiveTotalLossUsdg();
        result.sessionTradeCount = instance.sessionTradeCount();
        result.consecutiveLosses = instance.consecutiveLosses();
        result.agent = instance.agent();
        address[] memory held = instance.heldAssets();
        result.positions = new Position[](held.length);
        address[] memory unavailable = new address[](held.length);
        uint256 failureCount;
        for (uint256 i; i < held.length; ++i) {
            Position memory position = _position(instance, held[i], result.sealed_, result.sessionId);
            result.positions[i] = position;
            if (position.feed != address(0) && position.answer == 0) unavailable[failureCount++] = held[i];
        }
        assembly ("memory-safe") { mstore(unavailable, failureCount) }
        result.unavailable = unavailable;
    }

    function _position(LockoutAccountV2 instance, address stock, bool sealed_, uint64 sessionId)
        private view returns (Position memory position)
    {
        position.stock = stock;
        position.shares = instance.trackedShares(stock);
        position.cost = instance.costBasisUsdg(stock);
        MarketChecks.Quote memory quote;
        (position.feed, quote, position.markCost, position.pending) = instance.positionMark(stock);
        position.answer = quote.answer;
        position.age = quote.age;
        position.unreconciled = sealed_ && instance.carriedUnrebased(stock) == sessionId;
    }

    function mintWindow(uint256 ts) external pure returns (bool outside, uint256 nextFlip) {
        return MintWindow.status(ts);
    }

    function chainGates(address stock, address account, Rules calldata rules) external view returns (ChainGates memory) {
        if (account != address(0) && !factory.isAccount(account)) revert UnknownAccount(account);
        address feed = account == address(0) ? factory.assetFeed(stock) : LockoutAccountV2(account).sessionFeed(stock);
        return _chainGates(stock, feed, account, rules);
    }

    function _chainGates(address stock, address feed, address account, Rules memory rules)
        private view returns (ChainGates memory result)
    {
        result.paused = _blockedOrUnreadable(stock, abi.encodeCall(IStock.paused, ()));
        result.oraclePaused = _blockedOrUnreadable(stock, abi.encodeCall(IStock.oraclePaused, ()));
        result.registrySkipped = account == address(0);
        if (!result.registrySkipped) {
            result.blocked = _blockedOrUnreadable(factory.registry(), abi.encodeCall(IRegistry.isBlocked, (account)));
        }
        result.outsideWindow = MintWindow.isOutside(block.timestamp);
        MarketChecks.Quote memory quote = MarketChecks.read(feed);
        result.answer = quote.answer;
        result.age = quote.age;
        result.feedRequiredOrStale = MarketChecksV2.ownerFeedRequired(quote, rules);
        result.agentNeedsLiveFeed = !MarketChecks.agentEligible(quote, result.oraclePaused, rules);
    }

    function _blockedOrUnreadable(address target, bytes memory callData) private view returns (bool) {
        (bool ok, bool raised,) = MarketChecks.flag(target, callData);
        return !ok || raised;
    }

    function markets() external view returns (Market[] memory) {
        Rules memory defaults = Rules(0, 0, 0, 0, 0, 0, 0, 1, false, false);
        return _markets(defaults);
    }

    function markets(Rules calldata rules) external view returns (Market[] memory) {
        return _markets(rules);
    }

    function _markets(Rules memory rules) private view returns (Market[] memory rows) {
        address[] memory assets = factory.listedAssets();
        rows = new Market[](assets.length);
        for (uint256 i; i < assets.length; ++i) {
            address stock = assets[i];
            address feed = factory.assetFeed(stock);
            ChainGates memory gates = _chainGates(stock, feed, address(0), rules);
            bool canSell = !gates.paused && !gates.agentNeedsLiveFeed;
            bool canBuy = canSell && !(rules.blockOutsideMintWindow && gates.outsideWindow);
            rows[i] = Market(stock, feed, factory.poolRefsOf(stock), gates, canBuy, canSell);
        }
    }
}
