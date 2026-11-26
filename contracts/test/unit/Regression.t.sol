// SPDX-License-Identifier: MIT
pragma solidity 0.8.35;

import {Vm} from "forge-std/Vm.sol";
import {Fixture, Pool, Token} from "../utils/Fixtures.sol";
import {LockoutAccount as LockAccount} from "../../src/LockoutAccount.sol";
import {LockoutLens as Lens} from "../../src/LockoutLens.sol";
import {Rules} from "../../src/interfaces/Markets.sol";

contract RegressionTest is Fixture {
    function testEachRuleRejectsLooseningAndAllowsTightening() public {
        Rules memory baseline = Rules(100 * USD, 500 * USD, 10_000 * USD, 4, 8, 60, 90_000, 100, true, true);
        _seal(baseline);
        for (uint256 field = 0; field < 10; ++field) {
            Rules memory next = account.sessionRules();
            if (field == 0) ++next.maxDailyLossUsdg;
            if (field == 1) ++next.maxPerTradeUsdg;
            if (field == 2) ++next.maxOpenCostBasisUsdg;
            if (field == 3) ++next.maxConsecutiveLosses;
            if (field == 4) ++next.maxTradesPerSession;
            if (field == 5) --next.cooldownSec;
            if (field == 6) ++next.maxFeedAgeSec;
            if (field == 7) ++next.maxSlippageBps;
            if (field == 8) next.requireLiveFeed = false;
            if (field == 9) next.blockOutsideMintWindow = false;
            _assertCannotLoosen(next);
        }

        Rules memory disabled = account.sessionRules();
        disabled.maxConsecutiveLosses = 0;
        _assertCannotLoosen(disabled);
        disabled = account.sessionRules();
        disabled.maxTradesPerSession = 0;
        _assertCannotLoosen(disabled);
        disabled = account.sessionRules();
        disabled.maxFeedAgeSec = 0;
        _assertCannotLoosen(disabled);

        assertEq(abi.encode(account.sessionRules()), abi.encode(baseline));
        account.tighten(baseline);
        Rules memory tighter = Rules(90 * USD, 400 * USD, 9_000 * USD, 3, 7, 61, 89_000, 99, true, true);
        account.tighten(tighter);
        assertEq(abi.encode(account.sessionRules()), abi.encode(tighter));
    }

    function testTightenEnablesPreviouslyDisabledLimitsAndBooleanRules() public {
        Rules memory baseline = _rules();
        baseline.maxFeedAgeSec = 0;
        _seal(baseline);
        baseline.maxConsecutiveLosses = 3;
        baseline.maxTradesPerSession = 4;
        baseline.maxFeedAgeSec = 90_000;
        baseline.requireLiveFeed = true;
        baseline.blockOutsideMintWindow = true;
        account.tighten(baseline);
        assertEq(abi.encode(account.sessionRules()), abi.encode(baseline));
    }

    function testSealAcceptsOneBpAndAgentTradesAtExactBand() public {
        Rules memory rules = _rules();
        rules.maxSlippageBps = 1;
        _seal(rules);
        poolA.fill(100_010_000, SHARE);
        vm.prank(AGENT);
        assertEq(account.buy(address(a), 100_010_000, 1, refA), SHARE);
        poolA.fill(SHARE, 99_990_000);
        vm.prank(AGENT);
        assertEq(account.sell(address(a), SHARE, 1, refA), 99_990_000);
        assertEq(account.realizedPnlUsdg(), -20_000);
    }

    function testMtmLatchPrecedesOrderChecksAndCooldown() public {
        Rules memory rules = _rules();
        rules.cooldownSec = 600;
        _seal(rules);
        _buyOneA(100 * USD);
        poolA.fill(SHARE / 2, 49 * USD);
        account.sell(address(a), SHARE / 2, 1, refA);
        assertGt(account.cooldownUntil(), block.timestamp);
        feedA.set(80e8, block.timestamp, false);
        assertFalse(account.halted());
        assertEq(account.effectiveTotalLossUsdg(), 11 * USD);

        for (uint256 scenario = 0; scenario < 5; ++scenario) {
            uint256 snapshot = vm.snapshotState();
            address stock = scenario == 4 ? address(0xa000) : address(a);
            uint256 pay = 100 * USD;
            if (scenario == 1) pay = account.trackedUsdg() + 1;
            if (scenario == 2) pay = rules.maxPerTradeUsdg + 1;
            if (scenario == 3) pay = 0;

            _assertPreviewLatch(stock, pay, refA);
            uint256 tracked = account.trackedUsdg();
            uint32 trades = account.sessionTradeCount();
            vm.recordLogs();
            assertEq(account.buy(stock, pay, 1, refA), 0);
            Vm.Log[] memory logs = vm.getRecordedLogs();
            assertEq(logs.length, 1);
            assertEq(logs[0].topics[0], keccak256("LockoutTriggered(uint64,uint8,int256,uint256)"));
            assertEq(logs[0].topics[2], bytes32(uint256(account.REASON_MTM_LOSS())));
            assertEq(account.trackedUsdg(), tracked);
            assertEq(account.sessionTradeCount(), trades);

            feedA.set(100e8, block.timestamp, false);
            account.depositUsdg(USD);
            account.setAgent(address(0));
            _assertHaltedBuy();
            assertTrue(vm.revertToStateAndDelete(snapshot));
        }
    }

    function testMissingMarkAndKnownLossStillLatch() public {
        _carryBoth();
        feedB.set(80e8, block.timestamp, false);
        _assertPreviewLatch(address(b), USD, refB);
        vm.recordLogs();
        assertEq(account.buy(address(b), USD, 1, refB), 0);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(logs.length, 1);
        assertEq(logs[0].topics[0], keccak256("LockoutTriggered(uint64,uint8,int256,uint256)"));
        assertEq(account.pendingRebaseSession(address(a)), account.sessionId());
        _assertHaltedBuy();
    }

    function testSealAllowsEachUnavailableFeedResult() public {
        _seal(_rules());
        _buyOneA(100 * USD);
        _bell();

        for (uint256 scenario = 0; scenario < 3; ++scenario) {
            uint256 snapshot = vm.snapshotState();
            if (scenario == 0) feedA.set(100e8, block.timestamp, true);
            if (scenario == 1) feedA.set(0, block.timestamp, false);
            if (scenario == 2) feedA.set(100e8, 0, false);
            _seal(_rules());
            assertTrue(account.sealed_());
            assertEq(account.pendingRebaseSession(address(a)), account.sessionId());
            assertEq(account.costBasisUsdg(address(a)), 100 * USD);
            assertEq(lens.accountState(address(account)).unavailable[0], address(a));
            assertTrue(vm.revertToStateAndDelete(snapshot));
        }
    }

    function testManagementAndOwnerSellWorkDuringFeedFailure() public {
        _carryBoth();
        assertFalse(account.tripIfBreached());
        account.tighten(_rules());
        account.manualHalt();
        assertTrue(account.halted());

        a.setFlags(false, true);
        uint256 before = cash.balanceOf(address(this));
        account.emergencyWithdraw(address(cash), USD);
        assertEq(cash.balanceOf(address(this)), before + USD);
        assertEq(account.pendingRebaseSession(address(a)), account.sessionId());

        poolA.fill(SHARE / 2, 60 * USD);
        assertEq(account.sell(address(a), SHARE / 2, 1, refA), 60 * USD);
        assertEq(account.realizedPnlUsdg(), 0);
        assertEq(account.pendingRebaseSession(address(a)), account.sessionId());

        poolA.fill(SHARE / 2, 50 * USD);
        assertEq(account.sell(address(a), SHARE / 2, 1, refA), 50 * USD);
        // The fixture USD unit is 1e6.
        // forge-lint: disable-next-line(unsafe-typecast)
        assertEq(account.realizedPnlUsdg(), -5 * int256(USD));
        assertEq(account.pendingRebaseSession(address(a)), 0);
    }

    function testEachSuccessRoutePersistsFirstMark() public {
        _carryBoth();
        feedA.set(100e8, block.timestamp, false);
        assertEq(account.costBasisUsdg(address(a)), 110 * USD);
        assertEq(lens.accountState(address(account)).positions[0].markCost, 100 * USD);
        uint64 currentSession = account.sessionId();
        poolB.fill(100 * USD, SHARE);

        for (uint256 route = 0; route < 5; ++route) {
            uint256 snapshot = vm.snapshotState();
            vm.expectEmit(true, true, false, true, address(account));
            emit LockAccount.CostRebased(currentSession, address(a), 110 * USD, 100 * USD);
            if (route == 0) assertEq(account.buy(address(b), 100 * USD, 1, refB), SHARE);
            if (route == 1) assertFalse(account.tripIfBreached());
            if (route == 2) account.tighten(_rules());
            if (route == 3) account.manualHalt();
            if (route == 4) account.emergencyWithdraw(address(cash), USD);
            assertEq(account.costBasisUsdg(address(a)), 100 * USD);
            assertEq(account.pendingRebaseSession(address(a)), 0);
            assertTrue(vm.revertToStateAndDelete(snapshot));
        }
    }

    function testFirstRecoveredQuoteAfterRevertingBuyUsesRecordedPrice() public {
        feedA.set(74_093_000_000, block.timestamp, false);
        _seal(_rules());
        poolA.fill(740, 1e12);
        account.buy(address(a), 740, 1, refA);
        _bell();
        feedA.set(0, 0, true);
        _seal(_rules());
        uint64 currentSession = account.sessionId();

        feedA.set(74_093_000_000, block.timestamp, false);
        assertEq(lens.accountState(address(account)).positions[0].markCost, 741);
        (Lens.BuyVerdict verdict, uint8 gate, bytes4 errorSelector,,) =
            lens.previewBuy(address(account), address(this), address(a), 0, 1, refA);
        assertEq(uint256(verdict), uint256(Lens.BuyVerdict.REVERT));
        assertEq(gate, 6);
        assertEq(errorSelector, LockAccount.ZeroAmount.selector);
        vm.expectRevert(LockAccount.ZeroAmount.selector);
        account.buy(address(a), 0, 1, refA);
        assertEq(account.costBasisUsdg(address(a)), 740);
        assertEq(account.pendingRebaseSession(address(a)), currentSession);

        feedA.set(73_642_200_000, block.timestamp, false);
        assertEq(lens.accountState(address(account)).positions[0].markCost, 737);
        vm.expectEmit(true, true, false, true, address(account));
        emit LockAccount.CostRebased(currentSession, address(a), 740, 737);
        assertFalse(account.tripIfBreached());
        assertEq(account.costBasisUsdg(address(a)), 737);
        assertEq(account.pendingRebaseSession(address(a)), 0);
        assertEq(account.effectiveTotalLossUsdg(), 1);
        feedA.set(73_500_000_000, block.timestamp, false);
        assertEq(account.effectiveTotalLossUsdg(), 2);
    }

    function testFirstRecoveredMarkAndFlatSaleRealizeZero() public {
        _seal(_rules());
        _buyOneA(90 * USD);
        _bell();
        feedA.set(0, 0, true);
        _seal(_rules());
        feedA.set(100e8, block.timestamp, false);
        poolA.fill(SHARE, 100 * USD);
        vm.prank(AGENT);
        assertEq(account.sell(address(a), SHARE, 1, refA), 100 * USD);
        assertEq(account.realizedPnlUsdg(), 0);
        assertFalse(account.halted());
    }

    function testUnfedCarryLossIsCountedAndBasisClearsOnExit() public {
        (Token stock,, Pool pool, bytes32 ref) = _market(false);
        _seal(_rules());
        pool.fill(90 * USD, SHARE);
        account.buy(address(stock), 90 * USD, SHARE, ref);
        _bell();
        _seal(_rules());
        assertEq(account.carriedUnrebased(address(stock)), account.sessionId());
        pool.fill(SHARE, 85 * USD);
        assertEq(account.sell(address(stock), SHARE, 1, ref), 85 * USD);
        // The fixture USD unit is 1e6.
        // forge-lint: disable-next-line(unsafe-typecast)
        assertEq(account.realizedPnlUsdg(), -5 * int256(USD));
        assertEq(account.carriedUnrebased(address(stock)), 0);

        pool.fill(90 * USD, SHARE);
        account.buy(address(stock), 90 * USD, SHARE, ref);
        pool.fill(SHARE, 100 * USD);
        assertEq(account.sell(address(stock), SHARE, 1, ref), 100 * USD);
        // The fixture USD unit is 1e6.
        // forge-lint: disable-next-line(unsafe-typecast)
        assertEq(account.realizedPnlUsdg(), 5 * int256(USD));
    }

    function testHundredSlicesCannotRoundThroughExactSaleBand() public {
        Rules memory rules = _rules();
        rules.maxSlippageBps = 1;
        _seal(rules);
        uint256 sharesPerSlice = 2e10;
        poolA.fill(200, sharesPerSlice * 100);
        account.buy(address(a), 200, 1, refA);
        uint256 before = account.trackedUsdg();

        for (uint256 i = 0; i < 100; ++i) {
            poolA.fill(sharesPerSlice, 1);
            vm.prank(AGENT);
            vm.expectRevert(LockAccount.SlippageVsFeedExceeded.selector);
            account.sell(address(a), sharesPerSlice, 0, refA);
            assertEq(account.trackedShares(address(a)), sharesPerSlice * (100 - i));
            poolA.fill(sharesPerSlice, 2);
            vm.prank(AGENT);
            assertEq(account.sell(address(a), sharesPerSlice, 0, refA), 2);
        }
        assertEq(account.trackedUsdg(), before + 200);
        assertEq(account.realizedPnlUsdg(), 0);
        assertEq(account.trackedShares(address(a)), 0);
    }

    function _assertCannotLoosen(Rules memory next) private {
        vm.expectRevert(LockAccount.CannotLoosenWhileSealed.selector);
        account.tighten(next);
    }

    function _buyOneA(uint256 pay) private {
        poolA.fill(pay, SHARE);
        assertEq(account.buy(address(a), pay, 1, refA), SHARE);
    }

    function _assertPreviewLatch(address stock, uint256 pay, bytes32 ref) private {
        (Lens.BuyVerdict verdict, uint8 gate, bytes4 selector, uint8 reason, uint256 shares) =
            lens.previewBuy(address(account), address(this), stock, pay, 1, ref);
        assertEq(uint256(verdict), uint256(Lens.BuyVerdict.HALT_LATCHED));
        assertEq(gate, 5);
        assertEq(selector, bytes4(0));
        assertEq(reason, account.REASON_MTM_LOSS());
        assertEq(shares, 0);
        assertFalse(account.halted());
    }

    function _assertHaltedBuy() private {
        (Lens.BuyVerdict verdict, uint8 gate, bytes4 selector,,) =
            lens.previewBuy(address(account), address(this), address(a), USD, 1, refA);
        assertEq(uint256(verdict), uint256(Lens.BuyVerdict.REVERT));
        assertEq(gate, 3);
        assertEq(selector, LockAccount.AccountHalted.selector);
        vm.expectRevert(LockAccount.AccountHalted.selector);
        account.buy(address(a), USD, 1, refA);
    }
}
