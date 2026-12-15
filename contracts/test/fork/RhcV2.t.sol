// SPDX-License-Identifier: MIT
pragma solidity 0.8.35;

import {Vm} from "forge-std/Vm.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {RhcForkFixture} from "./Rhc.t.sol";
import {Rhc} from "../utils/Rhc.sol";
import {Rules, Venue, PoolKey} from "../../src/interfaces/Markets.sol";
import {LockoutAccount as AccountV1} from "../../src/LockoutAccount.sol";
import {LockoutLens as LensV1} from "../../src/LockoutLens.sol";
import {LockoutAccountV2 as AccountV2} from "../../src/v2/LockoutAccountV2.sol";
import {LockoutFactoryV2 as FactoryV2} from "../../src/v2/LockoutFactoryV2.sol";
import {LockoutLensV2 as LensV2} from "../../src/v2/LockoutLensV2.sol";

contract RhcV2Test is RhcForkFixture {
    FactoryV2 private second;
    AccountV2 private next;
    LensV2 private reader;
    bytes32 private nextNvda;

    function _creation(address source, address clone, address implementation) private view {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(logs.length, 1);
        assertEq(logs[0].emitter, source);
        assertEq(logs[0].topics[0], keccak256("AccountCreated(address,address,address)"));
        assertEq(logs[0].topics[1], bytes32(uint256(uint160(address(this)))));
        assertEq(logs[0].topics[2], bytes32(uint256(uint160(clone))));
        assertEq(logs[0].data, abi.encode(AGENT));
        bytes memory code = clone.code;
        assertEq(code.length, 45);
        uint160 embedded;
        for (uint256 i = 10; i < 30; ++i) embedded = (embedded << 8) | uint8(code[i]);
        assertEq(address(embedded), implementation);
    }

    function _pair() private {
        assertTrue(factory.isAccount(address(account)));
        assertEq(address(account.factory()), address(factory));
        second = new FactoryV2(
            Rhc.USDG, Rhc.REGISTRY, address(new AccountV2()), Rhc.V3_FACTORY, Rhc.META_FACTORY, Rhc.V4_MANAGER
        );
        reader = new LensV2(second);
        second.setToken(Rhc.GRADUATED, BOND);
        second.listAsset(Rhc.SPY, Rhc.SPY_FEED);
        second.listAsset(Rhc.NVDA, Rhc.NVDA_FEED);
        nextNvda = second.listPool(Rhc.NVDA, Venue.UNI_V3, abi.encode(Rhc.NVDA_V3));
        vm.recordLogs();
        next = AccountV2(second.createAccount(AGENT));
        _creation(address(second), address(next), second.accountImplementation());
        deal(Rhc.GRADUATED, address(this), 6 * BOND);
        assertTrue(IERC20(Rhc.GRADUATED).approve(address(next), 3 * BOND));
        assertTrue(IERC20(Rhc.USDG).approve(address(next), 10_000 * USD));
        next.depositUsdg(10_000 * USD);
    }

    function _rulesV2(bool required) private pure returns (Rules memory r) {
        r = _rules();
        r.requireLiveFeed = required;
        r.maxSlippageBps = 200;
    }

    function _open(bool required) private {
        next.seal(_rulesV2(required), uint64(block.timestamp + 3 days), 3 * BOND);
    }

    function _unknown(address who) private {
        assertFalse(reader.accountState(who).exists);
        (LensV2.BuyVerdict verdict, uint8 gate, bytes4 errorSelector,,) =
            reader.previewBuy(who, address(this), Rhc.NVDA, USD, 1, nextNvda);
        assertEq(uint8(verdict), uint8(LensV2.BuyVerdict.REVERT));
        assertEq(gate, 0);
        assertEq(errorSelector, LensV2.UnknownAccount.selector);
        (LensV2.SellVerdict sale,, bytes4 sellError,,) = reader.previewSell(who, AGENT, Rhc.NVDA, 1, 1, nextNvda);
        assertEq(uint8(sale), uint8(LensV2.SellVerdict.REVERT));
        assertEq(sellError, LensV2.UnknownAccount.selector);
        vm.expectRevert(abi.encodeWithSelector(LensV2.UnknownAccount.selector, who));
        reader.chainGates(Rhc.NVDA, who, _rulesV2(true));
    }

    function testFactoriesAndSameSessionNumber() public {
        vm.recordLogs();
        AccountV1 other = AccountV1(factory.createAccount(AGENT));
        _creation(address(factory), address(other), factory.accountImplementation());
        assertTrue(lens.accountState(address(other)).exists);
        factory.listAsset(Rhc.SPY, Rhc.SPY_FEED);
        _pair();
        assertNotEq(address(factory), address(second));
        assertNotEq(factory.accountImplementation(), second.accountImplementation());
        assertEq(factory.usdg(), second.usdg());
        assertEq(factory.token(), second.token());
        assertEq(factory.registry(), second.registry());
        assertEq(nvda, nextNvda);
        assertEq(account.owner(), next.owner());
        assertNotEq(address(account), address(next));
        assertEq(address(next.factory()), address(reader.factory()));
        assertEq(address(second), address(reader.factory()));
        assertTrue(second.isAccount(address(next)));
        assertFalse(second.isAccount(address(other)));
        assertFalse(factory.isAccount(address(next)));
        assertEq(factory.feedSeqOf(Rhc.NVDA), 1);
        assertEq(second.feedSeqOf(Rhc.NVDA), 2);
        _fundAndSeal();
        _open(true);
        assertEq(lens.accountState(address(account)).sessionId, 1);
        assertEq(reader.accountState(address(next)).sessionId, 1);
        assertEq(account.sessionFeed(Rhc.NVDA), next.sessionFeed(Rhc.NVDA));
        _unknown(address(account));
        _unknown(address(other));
        _unknown(address(0xabba));
        _unknown(second.accountImplementation());
        assertFalse(lens.accountState(address(next)).exists);
        (LensV1.BuyVerdict verdict,, bytes4 errorSelector,,) =
            lens.previewBuy(address(next), AGENT, Rhc.NVDA, USD, 1, nvda);
        assertEq(uint8(verdict), uint8(LensV1.BuyVerdict.REVERT));
        assertEq(errorSelector, LensV1.UnknownAccount.selector);
        next.manualHalt();
        assertFalse(account.halted());
        vm.warp(next.unlockAt());
        account.release();
        account.withdraw(Rhc.USDG, account.trackedUsdg());
        assertEq(account.trackedUsdg(), 0);
        assertTrue(next.sealed_() && next.halted());
        next.release();
        assertEq(IERC20(Rhc.GRADUATED).balanceOf(address(this)), 6 * BOND);
    }

    function _roundTrip(address stock, address price, bytes32 ref) private {
        _fresh(price);
        _open(true);
        uint256 before = next.trackedUsdg();
        (LensV2.BuyVerdict verdict,,,, uint256 quoted) =
            reader.previewBuy(address(next), AGENT, stock, 200 * USD, 1, ref);
        assertEq(uint8(verdict), uint8(LensV2.BuyVerdict.PASS));
        vm.expectRevert(abi.encodeWithSelector(AccountV2.BuyPreview.selector, quoted, 200 * USD, uint8(0)));
        next.simulateBuy(AGENT, stock, 200 * USD, 1, ref);
        assertEq(next.trackedUsdg(), before);
        vm.prank(AGENT);
        uint256 shares = next.buy(stock, 200 * USD, 1, ref);
        assertEq(shares, quoted);
        assertGt(shares, 1);
        assertEq(next.trackedUsdg(), before - 200 * USD);
        assertEq(next.trackedShares(stock), shares);
        assertEq(next.sessionTradeCount(), 1);
        next.manualHalt();
        (LensV2.SellVerdict sale,,, uint256 proceeds, int256 pnl) =
            reader.previewSell(address(next), AGENT, stock, shares / 2, 1, ref);
        assertEq(uint8(sale), uint8(LensV2.SellVerdict.PASS));
        vm.expectRevert(abi.encodeWithSelector(AccountV2.SellPreview.selector, proceeds, pnl));
        next.simulateSell(AGENT, stock, shares / 2, 1, ref);
        assertEq(next.trackedShares(stock), shares);
        vm.prank(AGENT);
        assertEq(next.sell(stock, shares / 2, 1, ref), proceeds);
        assertEq(next.realizedPnlUsdg(), pnl);
        assertGt(next.sell(stock, shares - shares / 2, 1, ref), 0);
        assertEq(next.trackedShares(stock), 0);
        assertEq(IERC20(stock).balanceOf(address(next)), 0);
        assertEq(next.trackedUsdg(), IERC20(Rhc.USDG).balanceOf(address(next)));
        assertEq(next.totalOpenCostBasisUsdg(), 0);
        assertTrue(next.halted());
        emit log_named_uint("shares bought", shares);
        emit log_named_uint("agent sale proceeds", proceeds);
        emit log_named_uint("final tracked USDG", next.trackedUsdg());
    }

    function testNvdaV3() public {
        _pair();
        _roundTrip(Rhc.NVDA, Rhc.NVDA_FEED, nextNvda);
    }

    function testNvdaMetaDex() public {
        _pair();
        bytes32 ref = second.listPool(Rhc.NVDA, Venue.METADEX_CL, abi.encode(Rhc.NVDA_META));
        _roundTrip(Rhc.NVDA, Rhc.NVDA_FEED, ref);
    }

    function testSpyHooklessV4() public {
        _pair();
        PoolKey memory key = PoolKey(Rhc.SPY, Rhc.USDG, 500, 5, address(0));
        bytes32 ref = second.listPool(Rhc.SPY, Venue.UNI_V4, abi.encode(key));
        _roundTrip(Rhc.SPY, Rhc.SPY_FEED, ref);
    }

    function testRequiredFeedDiffersAtSameBlock() public {
        factory.listAsset(Rhc.ANT, address(0));
        bytes32 oldRef = factory.listPool(Rhc.ANT, Venue.UNI_V3, abi.encode(Rhc.ANT_V3));
        _pair();
        second.listAsset(Rhc.ANT, address(0));
        bytes32 ref = second.listPool(Rhc.ANT, Venue.UNI_V3, abi.encode(Rhc.ANT_V3));
        Rules memory r = _rulesV2(true);
        _seal(r);
        _open(true);
        assertFalse(lens.chainGates(Rhc.ANT, address(account), r).feedRequiredOrStale);
        assertTrue(reader.chainGates(Rhc.ANT, address(next), r).feedRequiredOrStale);
        assertEq(oldRef, ref);
        assertGt(account.buy(Rhc.ANT, 200 * USD, 1, ref), 0);
        vm.expectRevert(abi.encodeWithSelector(AccountV2.FeedRequiredOrStale.selector, Rhc.ANT, type(uint256).max));
        next.buy(Rhc.ANT, 200 * USD, 1, ref);
        assertEq(next.trackedShares(Rhc.ANT), 0);
        assertEq(next.sessionTradeCount(), 0);
    }

    function testUnpricedHoldingClearsOnSale() public {
        _pair();
        second.listAsset(Rhc.ANT, address(0));
        bytes32 ref = second.listPool(Rhc.ANT, Venue.UNI_V3, abi.encode(Rhc.ANT_V3));
        _open(false);
        uint256 shares = next.buy(Rhc.ANT, 200 * USD, 1, ref);
        next.tighten(_rulesV2(true));
        (LensV2.BuyVerdict verdict, uint8 gate, bytes4 selector,,) =
            reader.previewBuy(address(next), AGENT, Rhc.NVDA, USD, 1, nextNvda);
        assertEq(uint8(verdict), uint8(LensV2.BuyVerdict.REVERT));
        assertEq(gate, 5);
        assertEq(selector, AccountV2.UnpricedHolding.selector);
        vm.expectRevert(abi.encodeWithSelector(AccountV2.UnpricedHolding.selector, Rhc.ANT));
        next.buy(Rhc.NVDA, USD, 1, nextNvda);
        assertGt(next.sell(Rhc.ANT, shares, 1, ref), 0);
        assertFalse(next.halted());
        _fresh(Rhc.NVDA_FEED);
        vm.prank(AGENT);
        assertGt(next.buy(Rhc.NVDA, 200 * USD, 1, nextNvda), 0);
    }
}
