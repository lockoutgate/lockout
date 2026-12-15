// SPDX-License-Identifier: MIT
pragma solidity 0.8.35;

import {Vm} from "forge-std/Vm.sol";
import {VerdictsV2} from "./FixtureV2.sol";
import {Token} from "../utils/Fixtures.sol";
import {LockoutAccountV2 as AccountV2} from "../../src/v2/LockoutAccountV2.sol";
import {Rules} from "../../src/interfaces/Markets.sol";

contract ExitsV2Test is VerdictsV2 {
    function _agentBlocked(Asset memory m, address stock) private {
        _rejectSell(AGENT, m, account.trackedShares(m.stock), 1, 5,
            abi.encodeWithSelector(AccountV2.AgentNeedsLiveFeed.selector, stock));
    }

    function _agentQuarter() private {
        a.pool.fill(SHARE / 4, 25 * USD);
        _previewSell(AGENT, a, SHARE / 4, 25 * USD, 0);
        vm.prank(AGENT);
        assertEq(account.sell(a.stock, SHARE / 4, 1, a.ref), 25 * USD);
    }

    function testUnpricedHoldOnlyBlocksBuysAcrossHaltAndBell() public {
        Rules memory r = _rules();
        _seal(r);
        _buyOne(u);
        _buyOne(a);
        _buyOne(b);
        r.requireLiveFeed = true;
        account.tighten(r);
        b.feed.set(0, 0, true);
        _agentBlocked(u, u.stock);
        _agentQuarter();
        assertFalse(account.halted());
        account.manualHalt();
        Token(a.stock).setFlags(false, true);
        _agentBlocked(a, a.stock);
        Token(a.stock).setFlags(false, false);
        _agentQuarter();
        vm.warp(account.unlockAt());
        _rejectBuy(AGENT, a, USD, 1, 2, abi.encodeWithSelector(AccountV2.SessionEnded.selector));
        _agentQuarter();
        _agentBlocked(u, u.stock);
        uint256 before = bond.balanceOf(address(this));
        assertTrue(account.halted() && account.sealed_());
        account.release();
        assertEq(bond.balanceOf(address(this)), before + BOND);
        assertFalse(account.sealed_());
        _rejectSell(AGENT, a, SHARE / 4, 1, 4, abi.encodeWithSelector(AccountV2.NotSealed.selector));
        assertEq(account.sell(a.stock, SHARE / 4, 1, a.ref), 25 * USD);
        b.pool.fill(SHARE, 1);
        assertEq(account.sell(b.stock, SHARE, 1, b.ref), 1);
        u.pool.fill(SHARE, 1);
        assertEq(account.sell(u.stock, SHARE, 1, u.ref), 1);
        assertEq(account.heldAssets().length, 0);
    }

    function testPendingRebaseBlocksAgentButNotOwner() public {
        _seal(_rules());
        _buyOne(b);
        _buyOne(u);
        _buyOne(a);
        _release();
        b.feed.set(0, 0, true);
        Rules memory r = _rules();
        r.requireLiveFeed = true;
        _seal(r);
        assertEq(account.pendingRebaseSession(b.stock), account.sessionId());
        assertEq(account.pendingRebaseSession(u.stock), 0);
        _agentBlocked(a, b.stock);
        b.pool.fill(SHARE / 2, 60 * USD);
        _previewSell(address(this), b, SHARE / 2, 60 * USD, 0);
        account.sell(b.stock, SHARE / 2, 1, b.ref);
        assertEq(account.realizedPnlUsdg(), 0);
        b.feed.set(110e8, block.timestamp, false);
        _agentQuarter();
        assertEq(account.costBasisUsdg(b.stock), 55 * USD);
        assertEq(account.pendingRebaseSession(b.stock), 0);
        assertEq(account.trackedShares(u.stock), SHARE);
    }

    function testOwnerFourChecksAndRealizedLossLatch() public {
        _seal(_rules());
        _buyOne(u);
        _buyOne(a);
        Rules memory r = _rules();
        r.requireLiveFeed = true;
        account.tighten(r);
        Token(u.stock).setFlags(true, true);
        registry.set(address(account), true);
        _rejectSell(address(this), u, 0, 1, 1, abi.encodeWithSelector(AccountV2.ZeroAmount.selector));
        _rejectSell(address(this), u, SHARE + 1, 1, 2, abi.encodeWithSelector(AccountV2.InsufficientTracked.selector));
        Asset memory wrong = u;
        wrong.ref = a.ref;
        _rejectSell(address(this), wrong, SHARE, 1, 3,
            abi.encodeWithSelector(AccountV2.PoolNotListed.selector, u.stock, a.ref));
        u.pool.fill(SHARE, 90 * USD);
        _rejectSell(address(this), u, SHARE, 90 * USD + 1, 6, abi.encodeWithSelector(AccountV2.MinOutNotMet.selector));
        _previewSell(address(this), u, SHARE, 90 * USD, -10e6);
        vm.recordLogs();
        assertEq(account.sell(u.stock, SHARE, 1, u.ref), 90 * USD);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        Vm.Log memory halt = logs[logs.length - 2];
        Vm.Log memory sale = logs[logs.length - 1];
        assertEq(halt.emitter, address(account));
        assertEq(halt.topics[0], keccak256("LockoutTriggered(uint64,uint8,int256,uint256)"));
        assertEq(uint256(halt.topics[2]), account.REASON_REALIZED_LOSS());
        assertEq(halt.data, abi.encode(int256(-10e6), 0));
        assertEq(sale.emitter, address(account));
        assertEq(sale.topics[0], keccak256("SellExecuted(uint64,address,address,uint256,uint256,int256,bytes32)"));
        assertEq(sale.data, abi.encode(SHARE, 90 * USD, int256(-10e6), u.ref));
        assertEq(account.trackedShares(u.stock), 0);
        assertEq(account.realizedPnlUsdg(), -10e6);
        assertTrue(account.halted());
        _rejectBuy(address(this), a, USD, 1, 3, abi.encodeWithSelector(AccountV2.AccountHalted.selector));
        _agentQuarter();
    }

    function testUnpricedCarryOnlyExcludesGainsUntilFullExit() public {
        _seal(_rules());
        _buyOne(u);
        _release();
        _seal(_rules());
        assertEq(account.carriedUnrebased(u.stock), account.sessionId());
        u.pool.fill(SHARE / 2, 60 * USD);
        account.sell(u.stock, SHARE / 2, 1, u.ref);
        assertEq(account.realizedPnlUsdg(), 0);
        assertEq(account.costBasisUsdg(u.stock), 50 * USD);
        assertEq(account.carriedUnrebased(u.stock), account.sessionId());
        u.pool.fill(SHARE / 2, 49 * USD);
        account.sell(u.stock, SHARE / 2, 1, u.ref);
        assertEq(account.realizedPnlUsdg(), -1e6);
        assertEq(account.carriedUnrebased(u.stock), 0);
        assertEq(account.totalOpenCostBasisUsdg(), 0);
        _buyOne(u);
        u.pool.fill(SHARE, 110 * USD);
        account.sell(u.stock, SHARE, 1, u.ref);
        assertEq(account.realizedPnlUsdg(), 9e6);
    }

    function testTightenCanStillLatchAndOwnerCanExit() public {
        _seal(_rules());
        _buyOne(a);
        _buyOne(u);
        a.feed.set(95e8, block.timestamp, false);
        Rules memory r = _rules();
        r.maxDailyLossUsdg = 5 * USD;
        r.requireLiveFeed = true;
        account.tighten(r);
        assertTrue(account.halted());
        u.pool.fill(SHARE, 100 * USD);
        account.sell(u.stock, SHARE, 1, u.ref);
        a.feed.set(100e8, block.timestamp, false);
        assertTrue(account.halted());
        assertTrue(account.tripIfBreached());
        _rejectBuy(AGENT, a, USD, 1, 3, abi.encodeWithSelector(AccountV2.AccountHalted.selector));
    }

    function testBrokenSessionBurnsOnceDespiteMixedMarks() public {
        _seal(_rules());
        _buyOne(u);
        _buyOne(a);
        Rules memory r = _rules();
        r.requireLiveFeed = true;
        a.feed.set(0, 0, true);
        account.tighten(r);
        uint256 supply = bond.totalSupply();
        uint256 before = bond.balanceOf(address(this));
        account.emergencyWithdraw(address(cash), USD);
        assertTrue(account.halted() && account.sessionBroken());
        assertEq(account.bondAmount(), 0);
        u.pool.fill(SHARE, 95 * USD);
        account.sell(u.stock, SHARE, 1, u.ref);
        assertEq(account.trackedShares(u.stock), 0);
        account.emergencyWithdraw(a.stock, SHARE);
        assertEq(account.heldAssets().length, 0);
        assertEq(bond.totalSupply(), supply - BOND);
        assertTrue(account.halted() && account.sessionBroken());
        _rejectBuy(address(this), a, USD, 1, 3, abi.encodeWithSelector(AccountV2.AccountHalted.selector));
        _release();
        assertEq(bond.balanceOf(address(this)), before);
        assertEq(bond.totalSupply(), supply - BOND);
    }
}
