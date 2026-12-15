// SPDX-License-Identifier: MIT
pragma solidity 0.8.35;

import {Vm} from "forge-std/Vm.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {VerdictsV2} from "./FixtureV2.sol";
import {Token} from "../utils/Fixtures.sol";
import {LockoutAccountV2 as AccountV2} from "../../src/v2/LockoutAccountV2.sol";
import {LockoutLensV2 as LensV2} from "../../src/v2/LockoutLensV2.sol";
import {Rules} from "../../src/interfaces/Markets.sol";

contract MixedHoldingsV2Test is VerdictsV2 {
    bytes32 private constant HALT = keccak256("LockoutTriggered(uint64,uint8,int256,uint256)");
    bytes32 private constant BUY = keccak256("BuyExecuted(uint64,address,address,uint256,uint256,bytes32)");
    bytes32 private constant REBASE = keccak256("CostRebased(uint64,address,uint256,uint256)");

    function _blocked(address caller, bytes4 selector, address stock) private {
        _rejectBuy(caller, b, 100 * USD, 1, 5, abi.encodeWithSelector(selector, stock));
        assertFalse(account.halted());
    }

    function _halted(address caller) private {
        _rejectBuy(caller, u, 0, 0, 3, abi.encodeWithSelector(AccountV2.AccountHalted.selector));
    }

    function _checkHalt(Vm.Log memory entry, uint256 loss) private view {
        assertEq(entry.emitter, address(account));
        assertEq(entry.topics[0], HALT);
        assertEq(uint256(entry.topics[1]), account.sessionId());
        assertEq(uint256(entry.topics[2]), 2);
        assertEq(entry.data, abi.encode(int256(0), loss));
    }

    function _latch(address caller, uint256 loss) private {
        _previewBuy(caller, b, 0, 0, 0, 2);
        uint256 cashBefore = account.trackedUsdg();
        uint256 costBefore = account.totalOpenCostBasisUsdg();
        uint32 trades = account.sessionTradeCount();
        vm.recordLogs();
        vm.prank(caller);
        assertEq(account.buy(b.stock, 0, 1, b.ref), 0);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(logs.length, 1);
        _checkHalt(logs[0], loss);
        assertTrue(account.halted());
        assertEq(account.trackedUsdg(), cashBefore);
        assertEq(cash.balanceOf(address(account)), cashBefore);
        assertEq(account.totalOpenCostBasisUsdg(), costBefore);
        assertEq(account.trackedShares(b.stock), SHARE);
        assertEq(account.sessionTradeCount(), trades);
        b.feed.set(100e8, block.timestamp, false);
        _halted(address(this));
        _halted(AGENT);
    }

    function _matrix(bool carry, bool reverse) private {
        Asset memory v = _asset(false);
        Rules memory r = _rules();
        _seal(r);
        _buyOne(reverse ? b : u);
        _buyOne(reverse ? v : a);
        _buyOne(reverse ? a : v);
        _buyOne(reverse ? u : b);
        r.requireLiveFeed = true;
        if (carry) {
            _release();
            _seal(r);
        } else {
            account.tighten(r);
        }
        assertFalse(account.halted());
        assertEq(account.sessionRules().requireLiveFeed, true);
        a.feed.set(0, 0, true);
        address first = reverse ? v.stock : u.stock;
        for (uint256 i; i < 3; ++i) {
            uint256 loss = 10 * USD - 1 + i;
            // Each share is worth the stated number of micro-units.
            b.feed.set(int256(100e8) - SafeCast.toInt256(loss * 100), block.timestamp, false);
            _state(first, carry, loss);
            for (uint256 j; j < 2; ++j) {
                uint256 snapshot = vm.snapshotState();
                address caller = j == 0 ? address(this) : AGENT;
                if (loss >= r.maxDailyLossUsdg) {
                    _latch(caller, loss);
                } else {
                    _blocked(caller, AccountV2.MarkUnavailable.selector, a.stock);
                    a.feed.set(100e8, block.timestamp, false);
                    _blocked(caller, AccountV2.UnpricedHolding.selector, first);
                    _rejectBuy(caller, u, 0, 0, 5, abi.encodeWithSelector(AccountV2.UnpricedHolding.selector, first));
                }
                assertTrue(vm.revertToStateAndDelete(snapshot));
            }
        }
    }

    function _state(address first, bool carried, uint256 loss) private view {
        LensV2.State memory s = lens.accountState(address(account));
        assertEq(s.unavailable.length, 1);
        assertEq(s.unavailable[0], a.stock);
        assertEq(s.positions.length, 4);
        assertEq(s.unrealizedLossUsdg, loss);
        assertEq(s.effectiveTotalLossUsdg, loss);
        assertFalse(s.halted);
        address[] memory held = account.heldAssets();
        uint256 unpriced;
        for (uint256 i; i < s.positions.length; ++i) {
            LensV2.Position memory p = s.positions[i];
            assertEq(p.stock, held[i]);
            assertEq(p.shares, SHARE);
            assertEq(p.cost, 100 * USD);
            assertEq(p.markCost, p.cost);
            assertFalse(p.pending);
            if (p.feed == address(0)) {
                if (unpriced == 0) assertEq(p.stock, first);
                ++unpriced;
                assertEq(p.answer, 0);
                assertEq(p.unreconciled, carried);
            }
        }
        assertEq(unpriced, 2);
    }

    function testCarryUnpricedFirst() public { _matrix(true, false); }
    function testCarryLossFirst() public { _matrix(true, true); }
    function testTightenUnpricedFirst() public { _matrix(false, false); }
    function testTightenLossFirst() public { _matrix(false, true); }

    function testPendingBeforeOtherFailuresAndFirstInHeldOrder() public {
        Asset memory c = _asset(true);
        _seal(_rules());
        _buyOne(u);
        _buyOne(a);
        _buyOne(b);
        _buyOne(c);
        _release();
        b.feed.set(0, 0, true);
        c.feed.set(0, 0, true);
        Rules memory r = _rules();
        r.requireLiveFeed = true;
        _seal(r);
        a.feed.set(0, 0, true);
        _blocked(AGENT, AccountV2.MarkUnavailable.selector, b.stock);
        b.feed.set(101e8, block.timestamp, false);
        _blocked(address(this), AccountV2.MarkUnavailable.selector, c.stock);
        c.feed.set(100e8, block.timestamp, false);
        _blocked(AGENT, AccountV2.MarkUnavailable.selector, a.stock);
        a.feed.set(100e8, block.timestamp, false);
        _blocked(address(this), AccountV2.UnpricedHolding.selector, u.stock);
        assertEq(account.costBasisUsdg(b.stock), 100 * USD);
        assertEq(account.pendingRebaseSession(b.stock), account.sessionId());
        b.feed.set(102e8, block.timestamp, false);
        assertFalse(account.tripIfBreached());
        assertEq(account.costBasisUsdg(b.stock), 102 * USD);
        assertEq(account.pendingRebaseSession(b.stock), 0);
        b.feed.set(0, 0, true);
        a.feed.set(0, 0, true);
        _blocked(address(this), AccountV2.MarkUnavailable.selector, a.stock);
    }

    function testUnresolvedRebaseDoesNotMaskLoss() public {
        Asset memory c = _asset(true);
        _seal(_rules());
        _buyOne(u);
        _buyOne(c);
        _buyOne(a);
        _buyOne(b);
        _release();
        a.feed.set(0, 0, true);
        Rules memory r = _rules();
        r.requireLiveFeed = true;
        _seal(r);
        c.feed.set(0, 0, true);
        b.feed.set(90e8 + 100, block.timestamp, false);
        assertEq(account.effectiveTotalLossUsdg(), 10 * USD - 1);
        assertEq(account.pendingRebaseSession(a.stock), account.sessionId());
        vm.recordLogs();
        _blocked(address(this), AccountV2.MarkUnavailable.selector, a.stock);
        _blocked(AGENT, AccountV2.MarkUnavailable.selector, a.stock);
        assertEq(vm.getRecordedLogs().length, 0);
        b.feed.set(90e8, block.timestamp, false);
        uint256 snapshot = vm.snapshotState();
        _latch(address(this), 10 * USD);
        assertTrue(vm.revertToStateAndDelete(snapshot));
        _latch(AGENT, 10 * USD);
        assertEq(account.pendingRebaseSession(a.stock), account.sessionId());
        assertEq(account.costBasisUsdg(a.stock), 100 * USD);
    }

    function testRecoveredRebaseAndLatchCommitInOrder() public {
        _seal(_rules());
        _buyOne(u);
        _buyOne(a);
        _buyOne(b);
        _release();
        a.feed.set(0, 0, true);
        Rules memory r = _rules();
        r.requireLiveFeed = true;
        _seal(r);
        a.feed.set(101e8, block.timestamp, false);
        _blocked(AGENT, AccountV2.UnpricedHolding.selector, u.stock);
        assertEq(account.costBasisUsdg(a.stock), 100 * USD);
        assertEq(account.pendingRebaseSession(a.stock), account.sessionId());
        a.feed.set(105e8, block.timestamp, false);
        b.feed.set(90e8, block.timestamp, false);
        _previewBuy(AGENT, b, 100 * USD, 0, 0, 2);
        uint256 before = account.trackedUsdg();
        vm.recordLogs();
        vm.prank(AGENT);
        assertEq(account.buy(b.stock, 100 * USD, 1, b.ref), 0);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(logs.length, 2);
        assertEq(logs[0].emitter, address(account));
        assertEq(logs[0].topics[0], REBASE);
        assertEq(uint256(logs[0].topics[1]), account.sessionId());
        assertEq(logs[0].topics[2], bytes32(uint256(uint160(a.stock))));
        assertEq(logs[0].data, abi.encode(100 * USD, 105 * USD));
        _checkHalt(logs[1], 10 * USD);
        assertEq(account.pendingRebaseSession(a.stock), 0);
        assertEq(account.costBasisUsdg(a.stock), 105 * USD);
        assertEq(account.totalOpenCostBasisUsdg(), 305 * USD);
        assertEq(account.trackedUsdg(), before);
        assertEq(account.sessionTradeCount(), 0);
        assertTrue(account.halted());
        u.pool.fill(SHARE, 100 * USD);
        assertEq(account.sell(u.stock, SHARE, 1, u.ref), 100 * USD);
        b.feed.set(100e8, block.timestamp, false);
        _halted(AGENT);
    }

    function testFilledOrderEmitsBuyThenHalt() public {
        Rules memory r = _rules();
        r.maxSlippageBps = 1_000;
        _seal(r);
        a.pool.fill(110 * USD, SHARE);
        _previewBuy(AGENT, a, 110 * USD, 110 * USD, SHARE, 2);
        uint256 before = account.trackedUsdg();
        vm.recordLogs();
        vm.prank(AGENT);
        assertEq(account.buy(a.stock, 110 * USD, 1, a.ref), SHARE);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        Vm.Log memory fill = logs[logs.length - 2];
        assertEq(fill.emitter, address(account));
        assertEq(fill.topics[0], BUY);
        assertEq(uint256(fill.topics[1]), account.sessionId());
        assertEq(fill.topics[2], bytes32(uint256(uint160(AGENT))));
        assertEq(fill.topics[3], bytes32(uint256(uint160(a.stock))));
        assertEq(fill.data, abi.encode(110 * USD, SHARE, a.ref));
        _checkHalt(logs[logs.length - 1], 10 * USD);
        assertEq(account.sessionTradeCount(), 1);
        assertEq(account.trackedUsdg(), before - 110 * USD);
        assertEq(account.trackedShares(a.stock), SHARE);
        _halted(address(this));
    }

    function testDustBlocksBothBuyersUntilLastTrackedSale() public {
        Asset memory v = _asset(false);
        Rules memory r = _rules();
        _seal(r);
        _buyOne(u);
        _buyOne(v);
        _buyOne(a);
        r.requireLiveFeed = true;
        account.tighten(r);
        factory.setFeedOnce(u.stock, address(u.feed));
        Token(u.stock).mint(address(account), SHARE);
        assertEq(account.sessionFeed(u.stock), address(0));
        u.pool.fill(SHARE - 1, 100 * USD);
        assertEq(account.sell(u.stock, SHARE - 1, 1, u.ref), 100 * USD);
        assertEq(account.trackedShares(u.stock), 1);
        _blocked(address(this), AccountV2.UnpricedHolding.selector, u.stock);
        _blocked(AGENT, AccountV2.UnpricedHolding.selector, u.stock);
        u.pool.fill(1, 0);
        assertEq(account.sell(u.stock, 1, 0, u.ref), 0);
        assertEq(account.trackedShares(u.stock), 0);
        assertEq(Token(u.stock).balanceOf(address(account)), SHARE);
        _blocked(AGENT, AccountV2.UnpricedHolding.selector, v.stock);
        _blocked(address(this), AccountV2.UnpricedHolding.selector, v.stock);
        v.pool.fill(SHARE, 100 * USD);
        account.sell(v.stock, SHARE, 1, v.ref);
        assertFalse(account.halted());
        assertEq(account.heldAssets().length, 1);
        _buyOne(b);
        vm.prank(AGENT);
        assertEq(account.buy(b.stock, 100 * USD, 1, b.ref), SHARE);
    }
}
