// SPDX-License-Identifier: MIT
pragma solidity 0.8.35;

import {FixtureV2, VerdictsV2} from "./FixtureV2.sol";
import {Token} from "../utils/Fixtures.sol";
import {LockoutAccountV2 as AccountV2} from "../../src/v2/LockoutAccountV2.sol";
import {LockoutLensV2 as LensV2} from "../../src/v2/LockoutLensV2.sol";
import {Rules} from "../../src/interfaces/Markets.sol";

contract SealV2Test is FixtureV2 {
    function testRuntimeAndSeparateLimits() public view {
        assertLe(factory.accountImplementation().code.length, 24_576);
        assertLe(address(factory).code.length, 24_576);
        assertLe(address(lens).code.length, 24_576);
        assertEq(account.MAX_SLIPPAGE_BPS(), 1_000);
        assertEq(_rules().maxSlippageBps, 200);
    }

    function _rejectedSeal(uint16 width) private {
        Rules memory r = _rules();
        r.maxSlippageBps = width;
        uint256 before = bond.balanceOf(address(this));
        bytes memory state = abi.encode(lens.accountState(address(account)));
        vm.expectRevert(AccountV2.RuleOutOfRange.selector);
        _seal(r);
        assertEq(abi.encode(lens.accountState(address(account))), state);
        assertEq(bond.balanceOf(address(this)), before);
        assertEq(bond.balanceOf(address(account)), 0);
    }

    function testSealDomainAndRefund() public {
        uint16[4] memory allowed = [uint16(0), 1, 200, 1_000];
        uint16[4] memory invalid = [uint16(1_001), 9_999, 10_000, type(uint16).max];
        uint256 initial = bond.balanceOf(address(this));
        for (uint256 i; i < allowed.length; ++i) {
            bond.approve(address(account), 0);
            _rejectedSeal(invalid[i]);
            assertEq(account.sessionId(), i);
            bond.approve(address(account), BOND);
            Rules memory r = _rules();
            r.maxSlippageBps = allowed[i];
            _seal(r);
            assertEq(account.sessionId(), i + 1);
            assertEq(account.sessionRules().maxSlippageBps, allowed[i]);
            assertEq(bond.balanceOf(address(account)), BOND);
            assertEq(bond.balanceOf(address(this)), initial - BOND);
            _release();
            assertEq(bond.balanceOf(address(this)), initial);
        }
    }

    function _cannotLoosen(Rules memory r) private {
        Rules memory old = account.sessionRules();
        vm.expectRevert(AccountV2.CannotLoosenWhileSealed.selector);
        account.tighten(r);
        assertEq(abi.encode(account.sessionRules()), abi.encode(old));
    }

    function testTightenZeroAndPositiveIntervals() public {
        Rules memory r = _rules();
        r.maxSlippageBps = 0;
        _seal(r);
        account.tighten(r);
        r.maxSlippageBps = 1;
        _cannotLoosen(r);
        _release();
        r.maxSlippageBps = 1_000;
        _seal(r);
        r.maxSlippageBps = 200;
        account.tighten(r);
        account.tighten(r);
        r.maxSlippageBps = 201;
        _cannotLoosen(r);
        r.maxSlippageBps = 1;
        r.requireLiveFeed = true;
        account.tighten(r);
        r.maxSlippageBps = 0;
        _cannotLoosen(r);
        r.maxSlippageBps = 1;
        r.requireLiveFeed = false;
        _cannotLoosen(r);
    }

    function testFuzzSealAndTighten(uint16 width, uint16 next, bool startAtZero) public {
        if (width > 1_000) _rejectedSeal(width);
        Rules memory r = _rules();
        width = startAtZero ? 0 : uint16(bound(width, 1, 1_000));
        r.maxSlippageBps = width;
        _seal(r);
        r.maxSlippageBps = next;
        if (next > width || (next == 0) != (width == 0)) _cannotLoosen(r);
        else {
            account.tighten(r);
            assertEq(account.sessionRules().maxSlippageBps, next);
        }
    }
}

contract NewOrdersV2Test is VerdictsV2 {
    function testMissingFeedPriorityAndLateRegistration() public {
        Rules memory r = _rules();
        r.requireLiveFeed = true;
        _seal(r);
        bytes memory missing = abi.encodeWithSelector(AccountV2.FeedRequiredOrStale.selector, u.stock, type(uint256).max);
        _rejectBuy(address(this), u, USD, 0, 18, missing);
        _rejectBuy(address(this), u, USD, 1, 18, missing);
        _rejectBuy(AGENT, u, USD, 1, 13, abi.encodeWithSelector(AccountV2.AgentNeedsLiveFeed.selector, u.stock));
        LensV2.ChainGates memory gates = lens.chainGates(u.stock, address(account), r);
        assertTrue(gates.feedRequiredOrStale && gates.agentNeedsLiveFeed);
        assertEq(gates.age, type(uint256).max);
        assertEq(gates.answer, 0);
        assertTrue(lens.markets(r)[2].gates.feedRequiredOrStale);
        factory.setFeedOnce(u.stock, address(u.feed));
        assertGt(factory.feedSeqOf(u.stock), account.sealedFeedSeq());
        assertEq(account.sessionFeed(u.stock), address(0));
        assertTrue(lens.chainGates(u.stock, address(account), r).feedRequiredOrStale);
        assertFalse(lens.markets(r)[2].gates.feedRequiredOrStale);
        _rejectBuy(address(this), u, USD, 1, 18, missing);
        _release();
        _seal(r);
        assertEq(account.sessionFeed(u.stock), address(u.feed));
        assertFalse(lens.chainGates(u.stock, address(account), r).feedRequiredOrStale);
        _buyOne(u);
    }

    function testOptionalMissingFeedKeepsCostCapAndRealization() public {
        Rules memory r = _rules();
        r.maxOpenCostBasisUsdg = 100 * USD;
        _seal(r);
        assertFalse(lens.chainGates(u.stock, address(account), r).feedRequiredOrStale);
        _rejectBuy(AGENT, u, USD, 1, 13, abi.encodeWithSelector(AccountV2.AgentNeedsLiveFeed.selector, u.stock));
        _rejectBuy(address(this), u, USD, 0, 19, abi.encodeWithSelector(AccountV2.MinOutNotMet.selector));
        _buyOne(u);
        assertEq(account.effectiveTotalLossUsdg(), 0);
        _rejectBuy(address(this), u, 1, 1, 12, abi.encodeWithSelector(AccountV2.OverOpenCostCap.selector));
        u.pool.fill(SHARE, 110 * USD);
        _previewSell(address(this), u, SHARE, 110 * USD, 10e6);
        assertEq(account.sell(u.stock, SHARE, 1, u.ref), 110 * USD);
        assertEq(account.realizedPnlUsdg(), 10e6);
    }

    function testFeedRequirementAtZeroBpsStillFollowsMarketChecks() public {
        vm.warp(1_798_329_600);
        Rules memory r = _rules();
        r.maxSlippageBps = 0;
        r.requireLiveFeed = true;
        r.blockOutsideMintWindow = true;
        _seal(r);
        Token(u.stock).setFlags(true, true);
        _rejectBuy(AGENT, u, USD, 1, 13, abi.encodeWithSelector(AccountV2.AgentNeedsLiveFeed.selector, u.stock));
        _rejectBuy(address(this), u, USD, 1, 14, abi.encodeWithSelector(AccountV2.TokenPaused.selector, u.stock));
        Token(u.stock).setFlags(false, true);
        _rejectBuy(address(this), u, USD, 1, 15, abi.encodeWithSelector(AccountV2.OracleFlagged.selector, u.stock));
        Token(u.stock).setFlags(false, false);
        registry.set(address(account), true);
        _rejectBuy(address(this), u, USD, 1, 16, abi.encodeWithSelector(AccountV2.AccountBlocked.selector));
        registry.set(address(account), false);
        _rejectBuy(address(this), u, USD, 1, 17, abi.encodeWithSelector(AccountV2.OutsideMintWindow.selector));
        _release();
        r.blockOutsideMintWindow = false;
        _seal(r);
        _rejectBuy(address(this), u, USD, 1, 18,
            abi.encodeWithSelector(AccountV2.FeedRequiredOrStale.selector, u.stock, type(uint256).max));
        a.feed.set(100e8, block.timestamp, false);
        a.pool.fill(125 * USD, SHARE);
        _rejectBuy(AGENT, a, 125 * USD, 1, 13, abi.encodeWithSelector(AccountV2.AgentNeedsLiveFeed.selector, a.stock));
        assertEq(account.buy(a.stock, 125 * USD, 1, a.ref), SHARE);
        _rejectSell(AGENT, a, SHARE, 1, 5, abi.encodeWithSelector(AccountV2.AgentNeedsLiveFeed.selector, a.stock));
    }
}
