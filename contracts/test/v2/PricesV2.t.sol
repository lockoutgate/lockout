// SPDX-License-Identifier: MIT
pragma solidity 0.8.35;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {VerdictsV2} from "./FixtureV2.sol";
import {LockoutAccountV2 as AccountV2} from "../../src/v2/LockoutAccountV2.sol";
import {Rules} from "../../src/interfaces/Markets.sol";

contract PricesV2Test is VerdictsV2 {
    using SafeCast for uint256;

    function _band(uint16 width, uint256 maxPaid, uint256 minReceived) private {
        Rules memory r = _rules();
        r.maxSlippageBps = width;
        r.maxDailyLossUsdg = 500 * USD;
        _seal(r);
        uint256 before = account.trackedUsdg();
        bytes memory outside = abi.encodeWithSelector(AccountV2.SlippageVsFeedExceeded.selector);
        for (uint256 i; i < 2; ++i) {
            address caller = i == 0 ? address(this) : AGENT;
            a.pool.fill(maxPaid + 1, SHARE);
            _rejectBuy(caller, a, 150 * USD, 1, 21, outside);
            a.pool.fill(maxPaid, SHARE);
            _previewBuy(caller, a, 150 * USD, maxPaid, SHARE, 0);
            vm.prank(caller);
            assertEq(account.buy(a.stock, 150 * USD, 1, a.ref), SHARE);
        }
        assertEq(account.trackedUsdg(), before - 2 * maxPaid);
        assertEq(account.costBasisUsdg(a.stock), 2 * maxPaid);
        assertEq(account.trackedShares(a.stock), 2 * SHARE);
        a.pool.fill(SHARE, minReceived - 1);
        _rejectSell(AGENT, a, 2 * SHARE, 1, 7, outside);
        a.pool.fill(SHARE, minReceived);
        _previewSell(AGENT, a, 2 * SHARE, minReceived, minReceived.toInt256() - maxPaid.toInt256());
        vm.prank(AGENT);
        assertEq(account.sell(a.stock, 2 * SHARE, 1, a.ref), minReceived);
        assertEq(account.trackedShares(a.stock), SHARE);
        assertEq(account.costBasisUsdg(a.stock), maxPaid);
        assertEq(account.trackedUsdg(), before - 2 * maxPaid + minReceived);
        a.pool.fill(SHARE, minReceived - 1);
        assertEq(account.sell(a.stock, SHARE, 1, a.ref), minReceived - 1);
        assertEq(account.trackedShares(a.stock), 0);
        assertEq(account.totalOpenCostBasisUsdg(), 0);
    }

    function testExactBandAtMaximum() public { _band(1_000, 110 * USD, 90 * USD); }
    function testExactBandAtDefault() public { _band(200, 102 * USD, 98 * USD); }
    function testExactBandAtOneBp() public { _band(1, 100_010_000, 99_990_000); }

    function testFuzzRoundingAtLastMicro(uint256 size, uint256 width) public {
        size = bound(size, 1e12, 2 * SHARE);
        width = bound(width, 1, 1_000);
        Rules memory r = _rules();
        r.maxSlippageBps = width.toUint16();
        r.maxDailyLossUsdg = 500 * USD;
        _seal(r);
        // Price is exactly 100 USDG. Floor the maximum cost and round minimum proceeds up.
        uint256 ceiling = size * (100 * USD) * (10_000 + width) / (SHARE * 10_000);
        uint256 floor = Math.ceilDiv(size * (100 * USD) * (10_000 - width), SHARE * 10_000);
        a.pool.fill(ceiling + 1, size);
        vm.expectRevert(AccountV2.SlippageVsFeedExceeded.selector);
        vm.prank(AGENT);
        account.buy(a.stock, ceiling + 1, 1, a.ref);
        a.pool.fill(ceiling, size);
        vm.prank(AGENT);
        assertEq(account.buy(a.stock, ceiling + 1, 1, a.ref), size);
        a.pool.fill(size, floor - 1);
        vm.expectRevert(AccountV2.SlippageVsFeedExceeded.selector);
        vm.prank(AGENT);
        account.sell(a.stock, size, 1, a.ref);
        a.pool.fill(size, floor);
        vm.prank(AGENT);
        assertEq(account.sell(a.stock, size, 1, a.ref), floor);
        assertEq(account.realizedPnlUsdg(), floor.toInt256() - ceiling.toInt256());
    }

    function _ages(uint32 configured, uint256 limit) private {
        Rules memory r = _rules();
        r.maxFeedAgeSec = configured;
        r.requireLiveFeed = true;
        _seal(r);
        _buyOne(a);
        a.feed.set(100e8, block.timestamp - limit, false);
        assertFalse(lens.chainGates(a.stock, address(account), r).agentNeedsLiveFeed);
        _previewBuy(AGENT, a, 100 * USD, 100 * USD, SHARE, 0);
        vm.prank(AGENT);
        assertEq(account.buy(a.stock, 100 * USD, 1, a.ref), SHARE);
        a.pool.fill(SHARE, 100 * USD);
        _previewSell(AGENT, a, SHARE, 100 * USD, 0);
        vm.prank(AGENT);
        assertEq(account.sell(a.stock, SHARE, 1, a.ref), 100 * USD);
        a.feed.set(99e8, block.timestamp - limit - 1, false);
        assertEq(account.currentUnrealizedLossUsdg(), USD);
        assertEq(lens.accountState(address(account)).unavailable.length, 0);
        assertTrue(lens.chainGates(a.stock, address(account), r).agentNeedsLiveFeed);
        bytes memory reason = abi.encodeWithSelector(AccountV2.AgentNeedsLiveFeed.selector, a.stock);
        _rejectBuy(AGENT, a, 100 * USD, 1, 13, reason);
        _rejectSell(AGENT, a, SHARE, 1, 5, reason);
        if (configured == limit) {
            _rejectBuy(address(this), a, 100 * USD, 1, 18,
                abi.encodeWithSelector(AccountV2.FeedRequiredOrStale.selector, a.stock, limit + 1));
        } else {
            assertFalse(lens.chainGates(a.stock, address(account), r).feedRequiredOrStale);
            _buyOne(a);
        }
        b.feed.set(0, 0, true);
        _rejectBuy(address(this), b, USD, 1, 18,
            abi.encodeWithSelector(AccountV2.FeedRequiredOrStale.selector, b.stock, type(uint256).max));
    }

    function testAgeAtZeroStillCapsAgent() public { _ages(0, 90_000); }
    function testAgeAtShorterLimit() public { _ages(300, 300); }
    function testAgeAtAgentLimit() public { _ages(90_000, 90_000); }
    function testAgeAtLongerOwnerLimit() public { _ages(100_000, 90_000); }

    function testOptionalStaleMarkCanLatch() public {
        Rules memory r = _rules();
        r.maxFeedAgeSec = 60;
        _seal(r);
        _buyOne(a);
        a.feed.set(90e8, block.timestamp - 61, false);
        _previewBuy(address(this), a, USD, 0, 0, 2);
        assertEq(account.buy(a.stock, USD, 1, a.ref), 0);
        assertTrue(account.halted());
    }
}
