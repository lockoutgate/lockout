// SPDX-License-Identifier: MIT
pragma solidity 0.8.35;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {RhcForkFixture} from "./Rhc.t.sol";
import {Rhc} from "../utils/Rhc.sol";
import {Rules, Venue, IFeed, IStock} from "../../src/interfaces/Markets.sol";
import {LockoutAccount as LockAccount} from "../../src/LockoutAccount.sol";

contract ForkSessionScenariosTest is RhcForkFixture {
    function testScenario01RealizedLossClosesBothBuyers() public {
        Rules memory rules = _rules();
        rules.maxDailyLossUsdg = 1;
        _seal(rules);
        _fitNvdaMark(200 * USD);
        uint256 shares = account.buy(Rhc.NVDA, 200 * USD, 1, nvda);
        assertFalse(account.halted());
        account.sell(Rhc.NVDA, shares, 1, nvda);
        assertLt(account.realizedPnlUsdg(), 0);
        assertTrue(account.halted());
        vm.expectRevert(LockAccount.AccountHalted.selector);
        account.buy(Rhc.NVDA, USD, 1, nvda);
        vm.expectRevert(LockAccount.AccountHalted.selector);
        vm.prank(AGENT);
        account.buy(Rhc.NVDA, USD, 1, nvda);
    }

    function testScenario02OwnerSellsHaltedFlaggedAfterBell() public {
        _fundAndSeal();
        uint256 shares = account.buy(Rhc.NVDA, 200 * USD, 1, nvda);
        account.manualHalt();
        vm.mockCall(Rhc.NVDA, abi.encodeCall(IStock.oraclePaused, ()), abi.encode(true));
        vm.mockCallRevert(Rhc.NVDA_FEED, abi.encodeCall(IFeed.latestRoundData, ()), "");
        vm.warp(account.unlockAt());
        assertGt(account.sell(Rhc.NVDA, shares, 1, nvda), 0);
        assertTrue(account.halted());
    }

    function testScenario03WithdrawalLockedUntilRelease() public {
        _fundAndSeal();
        vm.expectRevert(LockAccount.SessionNotEnded.selector);
        account.withdraw(Rhc.USDG, USD);
        vm.warp(account.unlockAt());
        vm.expectRevert(LockAccount.SessionNotEnded.selector);
        account.withdraw(Rhc.USDG, USD);
        account.release();
        account.withdraw(Rhc.USDG, USD);
        assertEq(account.trackedUsdg(), 9_999 * USD);
    }

    function testScenario04NativeBurnKeepsSessionClosed() public {
        _fundAndSeal();
        uint256 supply = IERC20(Rhc.GRADUATED).totalSupply();
        account.emergencyWithdraw(Rhc.USDG, USD);
        assertEq(IERC20(Rhc.GRADUATED).totalSupply(), supply - 3 * BOND);
        account.depositUsdg(USD);
        vm.expectRevert(LockAccount.AccountHalted.selector);
        account.buy(Rhc.NVDA, USD, 1, nvda);
        assertTrue(account.sessionBroken());
    }

    function testScenario05MarkLossLatchesWithoutFill() public {
        _fundAndSeal();
        uint256 shares = account.buy(Rhc.NVDA, 1_000 * USD, 1, nvda);
        _observe(Rhc.NVDA_FEED, 1, block.timestamp, 2);
        assertEq(account.buy(Rhc.NVDA, 0, 0, nvda), 0);
        assertEq(account.trackedShares(Rhc.NVDA), shares);
        assertTrue(account.halted());
    }

    function testScenario06UnpricedOpenCostCap() public {
        factory.listAsset(Rhc.ANT, address(0));
        bytes32 ref = factory.listPool(Rhc.ANT, Venue.UNI_V3, abi.encode(Rhc.ANT_V3));
        Rules memory rules = _rules();
        rules.maxOpenCostBasisUsdg = 400 * USD;
        _seal(rules);
        account.buy(Rhc.ANT, 200 * USD, 1, ref);
        account.buy(Rhc.ANT, 200 * USD, 1, ref);
        vm.expectRevert(LockAccount.OverOpenCostCap.selector);
        account.buy(Rhc.ANT, USD, 1, ref);
    }

    function testScenario07AgentFillCheckedAgainstFeed() public {
        _fundAndSeal();
        (, int256 answer,,,) = IFeed(Rhc.NVDA_FEED).latestRoundData();
        _observe(Rhc.NVDA_FEED, answer / 2, block.timestamp, 2);
        vm.expectRevert(LockAccount.SlippageVsFeedExceeded.selector);
        vm.prank(AGENT);
        account.buy(Rhc.NVDA, 200 * USD, 1, nvda);
        assertEq(account.trackedShares(Rhc.NVDA), 0);
    }

    function testScenario08RulesTightenInPlace() public {
        _fundAndSeal();
        Rules memory rules = _rules();
        rules.maxPerTradeUsdg += 1;
        vm.expectRevert(LockAccount.CannotLoosenWhileSealed.selector);
        account.tighten(rules);
        rules.maxPerTradeUsdg = 500 * USD;
        account.tighten(rules);
        assertEq(account.sessionRules().maxPerTradeUsdg, 500 * USD);
    }

    function testScenario09QuietFeedThenWeekendAge() public {
        factory.listAsset(Rhc.SPY, Rhc.SPY_FEED);
        bytes32 ref = factory.listPool(Rhc.SPY, Venue.METADEX_CL, abi.encode(Rhc.SPY_META));
        (, int256 answer,,,) = IFeed(Rhc.SPY_FEED).latestRoundData();
        _observe(Rhc.SPY_FEED, answer, block.timestamp - 75_456, 2);
        _fundAndSeal();
        vm.prank(AGENT);
        uint256 shares = account.buy(Rhc.SPY, 200 * USD, 1, ref);
        assertGt(shares, 0);
        vm.warp(block.timestamp + 49 hours);
        vm.expectRevert(abi.encodeWithSelector(LockAccount.AgentNeedsLiveFeed.selector, Rhc.SPY));
        vm.prank(AGENT);
        account.buy(Rhc.SPY, USD, 1, ref);
        assertGt(account.sell(Rhc.SPY, shares, 1, ref), 0);
    }

    function testScenario10ShareMultiplierDoesNotChangeMark() public {
        _fundAndSeal();
        account.buy(Rhc.NVDA, 200 * USD, 1, nvda);
        uint256 quantity = account.trackedShares(Rhc.NVDA);
        uint256 loss = account.currentUnrealizedLossUsdg();
        vm.mockCall(Rhc.NVDA, abi.encodeWithSignature("uiMultiplier()"), abi.encode(8e18));
        assertEq(account.trackedShares(Rhc.NVDA), quantity);
        assertEq(account.currentUnrealizedLossUsdg(), loss);
    }

    function testScenario11DirectTransfersExcludedFromLedger() public {
        uint256 tracked = account.trackedUsdg();
        assertTrue(IERC20(Rhc.USDG).transfer(address(account), 5_000 * USD));
        _fundAndSeal();
        vm.expectRevert(LockAccount.InsufficientTracked.selector);
        account.buy(Rhc.NVDA, tracked + USD, 1, nvda);
        assertEq(account.trackedUsdg(), tracked);
    }

    function testScenario12FlaggedMarketDoesNotBlockAnotherExit() public {
        factory.listAsset(Rhc.SPY, Rhc.SPY_FEED);
        bytes32 ref = factory.listPool(Rhc.SPY, Venue.METADEX_CL, abi.encode(Rhc.SPY_META));
        _fundAndSeal();
        uint256 shares = account.buy(Rhc.SPY, 200 * USD, 1, ref);
        vm.mockCall(Rhc.NVDA, abi.encodeCall(IStock.paused, ()), abi.encode(true));
        assertGt(account.sell(Rhc.SPY, shares, 1, ref), 0);
        vm.warp(account.unlockAt());
        account.release();
        assertFalse(account.sealed_());
    }

    function testScenario13LossStreakAndCooldown() public {
        Rules memory rules = _rules();
        rules.maxConsecutiveLosses = 2;
        rules.cooldownSec = 100;
        _seal(rules);
        _fitNvdaMark(200 * USD);
        uint256 shares = account.buy(Rhc.NVDA, 200 * USD, 1, nvda);
        account.sell(Rhc.NVDA, shares, 1, nvda);
        assertEq(account.consecutiveLosses(), 1);
        vm.expectRevert(abi.encodeWithSelector(LockAccount.CooldownActive.selector, account.cooldownUntil()));
        account.buy(Rhc.NVDA, USD, 1, nvda);
        vm.warp(block.timestamp + 101);
        _fresh(Rhc.NVDA_FEED);
        shares = account.buy(Rhc.NVDA, 200 * USD, 1, nvda);
        account.sell(Rhc.NVDA, shares, 1, nvda);
        assertEq(account.consecutiveLosses(), 2);
        assertTrue(account.halted());
    }

    function testScenario14BondRefundAndFullWithdrawal() public {
        _fundAndSeal();
        uint256 amount = account.bondAmount();
        uint256 before = IERC20(Rhc.GRADUATED).balanceOf(address(this));
        vm.warp(account.unlockAt());
        vm.prank(AGENT);
        account.release();
        assertEq(IERC20(Rhc.GRADUATED).balanceOf(address(this)), before + amount);
        account.withdraw(Rhc.USDG, account.trackedUsdg());
        assertEq(account.trackedUsdg(), 0);
    }

    function testScenario15SplitSellsKeepRealizedLedgerExact() public {
        _fundAndSeal();
        uint256 shares = account.buy(Rhc.NVDA, 200 * USD, 1, nvda);
        uint256 cost = account.costBasisUsdg(Rhc.NVDA);
        uint256 cashBefore = account.trackedUsdg();
        for (uint256 i; i < 99; ++i) account.sell(Rhc.NVDA, shares / 100, 0, nvda);
        account.sell(Rhc.NVDA, account.trackedShares(Rhc.NVDA), 0, nvda);
        assertEq(account.totalOpenCostBasisUsdg(), 0);
        assertEq(account.costBasisUsdg(Rhc.NVDA), 0);
        // This scenario starts with 200 USDG, far below the signed integer limit.
        // forge-lint: disable-next-line(unsafe-typecast)
        assertEq(account.realizedPnlUsdg(), int256(account.trackedUsdg() - cashBefore) - int256(cost));
    }
}
