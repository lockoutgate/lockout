// SPDX-License-Identifier: MIT
pragma solidity 0.8.35;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {Fixture, Pool, Token, Feed} from "../utils/Fixtures.sol";
import {LockoutAccount as LockAccount} from "../../src/LockoutAccount.sol";
import {LockoutFactory} from "../../src/LockoutFactory.sol";
import {PoolKey, Rules, Venue} from "../../src/interfaces/Markets.sol";
import {MintWindow} from "../../src/lib/MintWindow.sol";

contract SessionTest is Fixture {
    function testBondLimitsRateAndExistingSession() public {
        assertEq(factory.initialTokenSupply(), 1e27);
        assertEq(factory.maxMinBondPerDay(), 1e24);
        vm.expectRevert(LockoutFactory.TokenAlreadySet.selector);
        factory.setToken(address(bond), BOND);
        vm.expectRevert(LockoutFactory.ZeroAmount.selector);
        factory.setMinBondPerDay(0);
        vm.expectRevert(abi.encodeWithSelector(LockoutFactory.BondCapExceeded.selector, 1e24 + 1, 1e24));
        factory.setMinBondPerDay(1e24 + 1);
        uint64 earliest = factory.lastMinBondIncreaseAt() + 24 hours;
        vm.expectRevert(abi.encodeWithSelector(LockoutFactory.BondIncreaseTooFast.selector, earliest));
        factory.setMinBondPerDay(2 * BOND);
        factory.setMinBondPerDay(BOND / 2);
        vm.warp(earliest);
        vm.expectRevert(abi.encodeWithSelector(LockoutFactory.BondIncreaseTooLarge.selector, 2 * BOND, BOND));
        factory.setMinBondPerDay(2 * BOND);
        _seal(_rules());
        factory.setMinBondPerDay(1);
        uint256 before = bond.balanceOf(address(this));
        _bell();
        assertEq(bond.balanceOf(address(this)), before + BOND);
    }

    function testEmergencyBurnAndOwnerExit() public {
        _seal(_rules());
        poolA.fill(100 * USD, SHARE);
        account.buy(address(a), 100 * USD, 1, refA);
        uint256 original = bond.totalSupply();
        factory.setMinBondPerDay(1);
        vm.expectRevert(LockAccount.InsufficientTracked.selector);
        account.emergencyWithdraw(address(bond), BOND);
        account.emergencyWithdraw(address(cash), USD);
        assertEq(bond.totalSupply(), original - BOND);
        assertTrue(account.halted());
        assertTrue(account.sessionBroken());
        a.setFlags(false, true);
        feedA.set(0, 0, true);
        poolA.fill(SHARE / 2, 25 * USD);
        assertEq(account.sell(address(a), SHARE / 2, 1, refA), 25 * USD);
        account.emergencyWithdraw(address(a), SHARE / 2);
        assertEq(account.heldAssets().length, 0);
        assertEq(bond.totalSupply(), original - BOND);
        vm.expectRevert(LockAccount.AccountHalted.selector);
        account.buy(address(a), USD, 0, refA);
        vm.expectRevert(LockAccount.AlreadySealed.selector);
        _seal(_rules());
        vm.expectRevert(LockAccount.SessionNotEnded.selector);
        account.release();
        _bell();
        assertFalse(account.halted());
    }

    function testAgentAndOwnership() public {
        vm.expectRevert(LockoutFactory.BadAgent.selector);
        factory.createAccount(address(this));
        vm.expectRevert(LockAccount.BadAgent.selector);
        account.setAgent(address(this));
        vm.expectRevert(LockAccount.AlreadyInitialized.selector);
        implementation.initialize(address(this), AGENT, address(this));
        assertFalse(factory.isAccount(address(implementation)));
        assertTrue(factory.isAccount(address(account)));
        factory.transferOwnership(OUTSIDER);
        assertEq(factory.owner(), address(this));
        vm.prank(OUTSIDER);
        factory.acceptOwnership();
        assertEq(factory.owner(), OUTSIDER);
        assertEq(account.owner(), address(this));
        vm.prank(OUTSIDER);
        vm.expectRevert(LockAccount.NotOwner.selector);
        account.setAgent(OUTSIDER);
        vm.prank(OUTSIDER);
        factory.renounceOwnership();
        assertEq(factory.owner(), address(0));
    }

    function testSameTimestampFeedSequence() public {
        (Token first, Feed firstFeed,,) = _market(false);
        (Token second, Feed secondFeed, Pool secondPool, bytes32 secondRef) = _market(false);
        factory.setFeedOnce(address(first), address(firstFeed));
        _seal(_rules());
        factory.setFeedOnce(address(second), address(secondFeed));
        assertEq(account.sessionFeed(address(first)), address(firstFeed));
        assertEq(account.sessionFeed(address(second)), address(0));
        assertLt(account.sealedFeedSeq(), factory.feedSeqOf(address(second)));
        secondPool.fill(90 * USD, SHARE);
        vm.expectRevert(abi.encodeWithSelector(LockAccount.AgentNeedsLiveFeed.selector, address(second)));
        vm.prank(AGENT);
        account.buy(address(second), 90 * USD, SHARE, secondRef);
        assertEq(account.buy(address(second), 90 * USD, SHARE, secondRef), SHARE);
        assertEq(account.heldAssets().length, 1);
        _bell();
        _seal(_rules());
        assertEq(account.sessionFeed(address(second)), address(secondFeed));
        assertEq(account.costBasisUsdg(address(second)), 100 * USD);
    }

    function testListingAndPoolPairChecks() public {
        vm.expectRevert(abi.encodeWithSelector(LockoutFactory.AssetAlreadyListed.selector, address(a)));
        factory.listAsset(address(a), address(0));
        vm.expectRevert(abi.encodeWithSelector(LockoutFactory.FeedAlreadySet.selector, address(a)));
        factory.setFeedOnce(address(a), address(feedB));
        vm.expectRevert(abi.encodeWithSelector(LockoutFactory.BadAsset.selector, address(bond)));
        factory.listAsset(address(bond), address(0));
        vm.expectRevert(abi.encodeWithSelector(LockoutFactory.PoolAlreadyListed.selector, refA));
        factory.listPool(address(a), Venue.UNI_V3, abi.encode(address(poolA)));
        vm.expectRevert(LockoutFactory.BadPool.selector);
        factory.listPool(address(a), Venue.UNI_V3, abi.encode(address(poolB)));
        Pool unregistered = new Pool(address(pools), address(cash), address(a));
        vm.expectRevert(LockoutFactory.BadPool.selector);
        factory.listPool(address(a), Venue.UNI_V3, abi.encode(address(unregistered)));
        vm.expectRevert(LockoutFactory.BadPool.selector);
        factory.listPool(address(a), Venue.METADEX_CL, abi.encode(address(unregistered)));
        (address low, address high) = address(a) < address(cash)
            ? (address(a), address(cash)) : (address(cash), address(a));
        PoolKey memory key = PoolKey(low, high, 500, 5, address(2));
        vm.expectRevert(LockoutFactory.BadPool.selector);
        factory.listPool(address(a), Venue.UNI_V4, abi.encode(key));
        key.hooks = address(0);
        key.fee = 0x800000;
        vm.expectRevert(LockoutFactory.BadPool.selector);
        factory.listPool(address(a), Venue.UNI_V4, abi.encode(key));
        key.fee = 500;
        vm.expectRevert(LockoutFactory.BadPool.selector);
        factory.listPool(address(a), Venue.UNI_V4, abi.encode(key));
    }

    function testRatchetZeroSlippageBothDirectionsAndLimitRange() public {
        Rules memory rules = _rules();
        rules.maxDailyLossUsdg = uint256(type(int256).max) + 1;
        vm.expectRevert(LockAccount.LimitTooLarge.selector);
        _seal(rules);
        rules.maxDailyLossUsdg = type(uint256).max;
        vm.expectRevert(LockAccount.LimitTooLarge.selector);
        _seal(rules);
        rules = _rules();
        rules.maxSlippageBps = 10_001;
        vm.expectRevert(LockAccount.RuleOutOfRange.selector);
        _seal(rules);
        rules.maxSlippageBps = 10_000;
        _seal(rules);
        rules.maxSlippageBps = 1;
        account.tighten(rules);
        account.tighten(rules);
        rules.maxSlippageBps = 0;
        vm.expectRevert(LockAccount.CannotLoosenWhileSealed.selector);
        account.tighten(rules);
        _bell();
        _seal(rules);
        rules.maxSlippageBps = 1;
        vm.expectRevert(LockAccount.CannotLoosenWhileSealed.selector);
        account.tighten(rules);
        vm.expectRevert(LockAccount.CannotLoosenWhileSealed.selector);
        account.setAgent(OUTSIDER);
    }

    function testTrackedFundsAndSweep() public {
        uint256 tracked = account.trackedUsdg();
        assertTrue(cash.transfer(address(account), USD));
        _seal(_rules());
        vm.expectRevert(LockAccount.SessionNotEnded.selector);
        account.sweep(address(cash));
        vm.warp(account.unlockAt());
        vm.expectRevert(LockAccount.SessionNotEnded.selector);
        account.withdraw(address(cash), USD);
        vm.prank(OUTSIDER);
        account.release();
        account.sweep(address(cash));
        assertEq(account.trackedUsdg(), tracked);
        assertEq(cash.balanceOf(address(account)), tracked);
    }

    function testRoundedLossAndDustMovesNoStreak() public {
        Rules memory rules = _rules();
        rules.cooldownSec = 100;
        rules.maxConsecutiveLosses = 1;
        _seal(rules);
        poolA.fill(100 * USD, SHARE);
        account.buy(address(a), 100 * USD, 1, refA);
        poolA.fill(1, 0);
        assertEq(account.sell(address(a), 1, 0, refA), 0);
        assertEq(account.realizedPnlUsdg(), -1);
        assertEq(account.consecutiveLosses(), 0);
        assertEq(account.cooldownUntil(), 0);
        assertFalse(account.halted());
    }

    function testNoFeedCarryGainExcludedAndResetsOnClose() public {
        (Token stock,, Pool pool, bytes32 ref) = _market(false);
        _seal(_rules());
        pool.fill(90 * USD, SHARE);
        account.buy(address(stock), 90 * USD, SHARE, ref);
        _bell();
        _seal(_rules());
        pool.fill(SHARE, 100 * USD);
        account.sell(address(stock), SHARE, 0, ref);
        assertEq(account.realizedPnlUsdg(), 0);
        assertEq(account.carriedUnrebased(address(stock)), 0);
        pool.fill(90 * USD, SHARE);
        account.buy(address(stock), 90 * USD, SHARE, ref);
        pool.fill(SHARE, 100 * USD);
        account.sell(address(stock), SHARE, 0, ref);
        // The fixture USD unit is 1e6.
        // forge-lint: disable-next-line(unsafe-typecast)
        assertEq(account.realizedPnlUsdg(), int256(10 * USD));
    }

    function testRecordedRoundRounding() public {
        feedA.set(74_093_000_000, block.timestamp, false);
        _seal(_rules());
        poolA.fill(741, 1e12);
        account.buy(address(a), 741, 1, refA);
        _bell();
        _seal(_rules());
        feedA.set(73_642_200_000, block.timestamp, false);
        assertEq(account.costBasisUsdg(address(a)), 741);
        assertEq(account.effectiveTotalLossUsdg(), 5);
        assertGe(account.effectiveTotalLossUsdg() * 1e20, (74_093_000_000 - 73_642_200_000) * 1e12);
    }

    function testRecoveredFirstMarkControlsRealizedLoss() public {
        _seal(_rules());
        poolA.fill(90 * USD, SHARE);
        account.buy(address(a), 90 * USD, 1, refA);
        _bell();
        feedA.set(0, 0, true);
        Rules memory next = _rules();
        next.maxDailyLossUsdg = USD / 2;
        next.maxSlippageBps = 100;
        _seal(next);
        feedA.set(100e8, block.timestamp, false);
        poolA.fill(SHARE, 99 * USD);
        vm.prank(AGENT);
        account.sell(address(a), SHARE, 0, refA);
        // The fixture USD unit is 1e6.
        // forge-lint: disable-next-line(unsafe-typecast)
        assertEq(account.realizedPnlUsdg(), -int256(USD));
        assertTrue(account.halted());
    }

    function testCalendarTransitionsAndMintEdges() public view {
        (uint256 s26, uint256 e26) = MintWindow.transitions(2026);
        (uint256 s27, uint256 e27) = MintWindow.transitions(2027);
        (uint256 s28, uint256 e28) = MintWindow.transitions(2028);
        assertEq(s26, 1_774_746_000);
        assertEq(e26, 1_792_890_000);
        assertEq(s27, 1_806_195_600);
        assertEq(e27, 1_824_944_400);
        assertEq(s28, 1_837_645_200);
        assertEq(e28, 1_856_394_000);
        _edge(s26 + 23 hours, true, false);
        _edge(e26 + 24 hours, true, false);
        _edge(s26 + 23 hours + 5 days, false, true);
        _edge(e26 + 24 hours + 5 days, false, true);
        _edge(e26, true, true);
        _edge(s27, true, true);
        _edge(e27, true, true);
    }

    function _edge(uint256 timestamp, bool before, bool after_) private view {
        (bool early, uint256 flipEarly) = lens.mintWindow(timestamp - 1);
        (bool atBoundary, uint256 flipAt) = lens.mintWindow(timestamp);
        (bool late,) = lens.mintWindow(timestamp + 1);
        assertEq(early, before);
        assertEq(atBoundary, after_);
        assertEq(late, after_);
        if (early != atBoundary) assertEq(flipEarly, timestamp);
        assertGt(flipAt, timestamp);
    }
}
