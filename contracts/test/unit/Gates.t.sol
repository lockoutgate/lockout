// SPDX-License-Identifier: MIT
// Four-byte conversions intentionally extract revert selectors.
pragma solidity 0.8.35;

import {Vm} from "forge-std/Vm.sol";
import {Fixture, Pool, Token, Feed} from "../utils/Fixtures.sol";
import {LockoutAccount as LockAccount} from "../../src/LockoutAccount.sol";
import {LockoutLens as Lens} from "../../src/LockoutLens.sol";
import {Rules} from "../../src/interfaces/Markets.sol";

contract GatesTest is Fixture {
    function _buyFailure(
        address caller, address stock, uint256 amount, uint256 minOut, bytes32 ref, uint8 gate, bytes memory reason
    ) private {
        (Lens.BuyVerdict verdict, uint8 index, bytes4 selector, uint8 code, uint256 shares) =
            lens.previewBuy(address(account), caller, stock, amount, minOut, ref);
        assertEq(uint8(verdict), uint8(Lens.BuyVerdict.REVERT));
        assertEq(index, gate);
        // forge-lint: disable-next-line(unsafe-typecast)
        assertEq(selector, bytes4(reason));
        assertEq(code, 0);
        assertEq(shares, 0);
        vm.expectRevert(reason);
        vm.prank(caller);
        account.buy(stock, amount, minOut, ref);
    }

    function _sellFailure(
        address caller, address stock, uint256 amount, uint256 minOut, bytes32 ref, uint8 gate, bytes memory reason
    ) private {
        (Lens.SellVerdict verdict, uint8 index, bytes4 selector,,) =
            lens.previewSell(address(account), caller, stock, amount, minOut, ref);
        assertEq(uint8(verdict), uint8(Lens.SellVerdict.REVERT));
        assertEq(index, gate);
        // forge-lint: disable-next-line(unsafe-typecast)
        assertEq(selector, bytes4(reason));
        vm.expectRevert(reason);
        vm.prank(caller);
        account.sell(stock, amount, minOut, ref);
    }

    function testBuy01NotSealed() public {
        _buyFailure(AGENT, address(a), USD, 1, refA, 1, abi.encodeWithSelector(LockAccount.NotSealed.selector));
    }

    function testBuy02Bell() public {
        _seal(_rules());
        vm.warp(account.unlockAt());
        _buyFailure(AGENT, address(a), USD, 1, refA, 2, abi.encodeWithSelector(LockAccount.SessionEnded.selector));
    }

    function testBuy03Halted() public {
        _seal(_rules());
        account.manualHalt();
        _buyFailure(AGENT, address(a), USD, 1, refA, 3, abi.encodeWithSelector(LockAccount.AccountHalted.selector));
    }

    function testBuy04DefensiveTradeCount() public {
        Rules memory rules = _rules();
        rules.maxTradesPerSession = 1;
        _seal(rules);
        poolA.fill(100 * USD, SHARE);
        account.buy(address(a), 100 * USD, 1, refA);
        assertTrue(account.halted());
        // Only the separate halt bit is cleared to exercise the unreachable defense under normal calls.
        bytes32 slot = vm.load(address(account), bytes32(uint256(2)));
        vm.store(address(account), bytes32(uint256(2)), slot & ~bytes32(uint256(0xff) << 168));
        assertFalse(account.halted());
        _buyFailure(AGENT, address(a), USD, 1, refA, 4, abi.encodeWithSelector(LockAccount.AccountHalted.selector));
    }

    function testFirstObservationRebaseThenLatchInOneCall() public {
        _carryBoth();
        feedA.set(100e8, block.timestamp, false);
        feedB.set(80e8, block.timestamp, false);
        uint256 tracked = account.trackedUsdg();
        uint32 count = account.sessionTradeCount();

        (Lens.BuyVerdict verdict, uint8 gate, bytes4 errorSelector, uint8 reason, uint256 shares) =
            lens.previewBuy(address(account), AGENT, address(a), 0, 0, refA);
        assertEq(uint8(verdict), uint8(Lens.BuyVerdict.HALT_LATCHED));
        assertEq(gate, 5);
        assertEq(errorSelector, bytes4(0));
        assertEq(reason, account.REASON_MTM_LOSS());
        assertEq(shares, 0);
        assertEq(account.costBasisUsdg(address(a)), 110 * USD);
        assertEq(account.pendingRebaseSession(address(a)), account.sessionId());
        assertFalse(account.halted());

        vm.recordLogs();
        vm.prank(AGENT);
        assertEq(account.buy(address(a), 0, 0, refA), 0);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(logs.length, 2);
        assertEq(logs[0].topics[0], keccak256("CostRebased(uint64,address,uint256,uint256)"));
        assertEq(logs[0].topics[2], bytes32(uint256(uint160(address(a)))));
        assertEq(logs[0].data, abi.encode(110 * USD, 100 * USD));
        assertEq(logs[1].topics[0], keccak256("LockoutTriggered(uint64,uint8,int256,uint256)"));
        assertEq(logs[1].topics[2], bytes32(uint256(reason)));
        assertEq(logs[1].data, abi.encode(int256(0), 20 * USD));
        assertEq(account.costBasisUsdg(address(a)), 100 * USD);
        assertEq(account.totalOpenCostBasisUsdg(), 200 * USD);
        assertEq(account.pendingRebaseSession(address(a)), 0);
        assertEq(account.trackedUsdg(), tracked);
        assertEq(account.trackedShares(address(a)), SHARE);
        assertEq(account.trackedShares(address(b)), SHARE);
        assertEq(account.sessionTradeCount(), count);
        assertTrue(account.halted());
        feedB.set(100e8, block.timestamp, false);
        account.depositUsdg(1);
        account.setAgent(address(0));
        _buyFailure(address(this), address(a), USD, 1, refA, 3, abi.encodeWithSelector(LockAccount.AccountHalted.selector));
    }

    function testFirstObservationRollsBackAfterGate05() public {
        _carryBoth();
        feedA.set(100e8, block.timestamp, false);
        Lens.State memory state = lens.accountState(address(account));
        assertEq(state.positions[0].markCost, 100 * USD);
        assertTrue(state.positions[0].pending);
        _buyFailure(AGENT, address(a), 0, 1, refA, 6, abi.encodeWithSelector(LockAccount.ZeroAmount.selector));
        assertEq(account.costBasisUsdg(address(a)), 110 * USD);
        assertEq(account.pendingRebaseSession(address(a)), account.sessionId());
        feedA.set(99e8, block.timestamp, false);
        assertFalse(account.tripIfBreached());
        assertEq(account.costBasisUsdg(address(a)), 99 * USD);
        assertEq(account.pendingRebaseSession(address(a)), 0);
    }

    function testGate05MissingMarkAndSellAcrossPositions() public {
        _carryBoth();
        _buyFailure(AGENT, address(b), 100 * USD, 1, refB, 5,
            abi.encodeWithSelector(LockAccount.MarkUnavailable.selector, address(a)));
        _sellFailure(AGENT, address(b), SHARE, 0, refB, 5,
            abi.encodeWithSelector(LockAccount.AgentNeedsLiveFeed.selector, address(a)));
        poolB.fill(SHARE / 2, 50 * USD);
        assertEq(account.sell(address(b), SHARE / 2, 0, refB), 50 * USD);
        feedA.set(100e8, block.timestamp, false);
        vm.prank(AGENT);
        assertEq(account.sell(address(b), SHARE / 2, 0, refB), 50 * USD);
        assertEq(account.pendingRebaseSession(address(a)), 0);
    }

    function testBuy06To09() public {
        _seal(_rules());
        _buyFailure(AGENT, address(a), 0, 1, refA, 6, abi.encodeWithSelector(LockAccount.ZeroAmount.selector));
        _buyFailure(AGENT, address(a), 10_001 * USD, 1, refA, 7,
            abi.encodeWithSelector(LockAccount.InsufficientTracked.selector));
        _buyFailure(AGENT, OUTSIDER, USD, 1, refA, 8,
            abi.encodeWithSelector(LockAccount.AssetNotListed.selector, OUTSIDER));
        _buyFailure(AGENT, address(a), USD, 1, refB, 9,
            abi.encodeWithSelector(LockAccount.PoolNotListed.selector, address(a), refB));
    }

    function testBuy10Cooldown() public {
        Rules memory rules = _rules();
        rules.cooldownSec = 100;
        _seal(rules);
        poolA.fill(100 * USD, SHARE);
        account.buy(address(a), 100 * USD, 1, refA);
        poolA.fill(SHARE, 99 * USD);
        account.sell(address(a), SHARE, 0, refA);
        _buyFailure(AGENT, address(a), USD, 1, refA, 10,
            abi.encodeWithSelector(LockAccount.CooldownActive.selector, account.cooldownUntil()));
    }

    function testBuy11And12() public {
        Rules memory rules = _rules();
        rules.maxOpenCostBasisUsdg = 499 * USD;
        _seal(rules);
        _buyFailure(AGENT, address(a), 501 * USD, 1, refA, 11, abi.encodeWithSelector(LockAccount.OverPerTradeCap.selector));
        _buyFailure(AGENT, address(a), 500 * USD, 1, refA, 12, abi.encodeWithSelector(LockAccount.OverOpenCostCap.selector));
    }

    function testBuy13To16And18() public {
        Rules memory rules = _rules();
        rules.maxFeedAgeSec = 100;
        rules.requireLiveFeed = true;
        _seal(rules);
        a.setFlags(false, true);
        _buyFailure(AGENT, address(a), USD, 1, refA, 13, abi.encodeWithSelector(LockAccount.AgentNeedsLiveFeed.selector, address(a)));
        a.setFlags(true, true);
        _buyFailure(address(this), address(a), USD, 1, refA, 14, abi.encodeWithSelector(LockAccount.TokenPaused.selector, address(a)));
        a.setFlags(false, true);
        _buyFailure(address(this), address(a), USD, 1, refA, 15, abi.encodeWithSelector(LockAccount.OracleFlagged.selector, address(a)));
        a.setFlags(false, false);
        registry.set(address(account), true);
        _buyFailure(address(this), address(a), USD, 1, refA, 16, abi.encodeWithSelector(LockAccount.AccountBlocked.selector));
        registry.set(address(account), false);
        vm.warp(block.timestamp + 101);
        _buyFailure(address(this), address(a), USD, 1, refA, 18,
            abi.encodeWithSelector(LockAccount.FeedRequiredOrStale.selector, address(a), uint256(101)));
    }

    function testBuy17OutsideWindow() public {
        vm.warp(1_798_329_600); // Sunday
        (bool outside,) = lens.mintWindow(block.timestamp);
        assertTrue(outside);
        Rules memory rules = _rules();
        rules.blockOutsideMintWindow = true;
        _seal(rules);
        _buyFailure(address(this), address(a), USD, 1, refA, 17, abi.encodeWithSelector(LockAccount.OutsideMintWindow.selector));
    }

    function testBuy19To21() public {
        (Token unpriced,,, bytes32 ref) = _market(false);
        _seal(_rules());
        _buyFailure(address(this), address(unpriced), USD, 0, ref, 19, abi.encodeWithSelector(LockAccount.MinOutNotMet.selector));
        poolA.fill(0, 0);
        _buyFailure(address(this), address(a), USD, 0, refA, 20, abi.encodeWithSelector(LockAccount.MinOutNotMet.selector));
        poolA.fill(121 * USD, SHARE);
        _buyFailure(AGENT, address(a), 121 * USD, SHARE, refA, 21, abi.encodeWithSelector(LockAccount.SlippageVsFeedExceeded.selector));
    }

    function testPostFillLatchAndPreview() public {
        _seal(_rules());
        poolA.fill(110 * USD, SHARE);
        (Lens.BuyVerdict verdict, uint8 gate,, uint8 reason, uint256 amount) =
            lens.previewBuy(address(account), AGENT, address(a), 110 * USD, SHARE, refA);
        assertEq(uint8(verdict), uint8(Lens.BuyVerdict.PASS));
        assertEq(gate, 0);
        assertEq(reason, account.REASON_MTM_LOSS());
        assertEq(amount, SHARE);
        assertFalse(account.halted());
        vm.recordLogs();
        vm.prank(AGENT);
        assertEq(account.buy(address(a), 110 * USD, SHARE, refA), SHARE);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(logs[logs.length - 2].topics[0],
            keccak256("BuyExecuted(uint64,address,address,uint256,uint256,bytes32)"));
        assertEq(logs[logs.length - 1].topics[0], keccak256("LockoutTriggered(uint64,uint8,int256,uint256)"));
        _buyFailure(AGENT, address(a), USD, 1, refA, 3, abi.encodeWithSelector(LockAccount.AccountHalted.selector));
    }

    function testSell01To07AndNoFill() public {
        _seal(_rules());
        poolA.fill(100 * USD, SHARE);
        account.buy(address(a), 100 * USD, 1, refA);
        _sellFailure(AGENT, address(a), 0, 0, refA, 1, abi.encodeWithSelector(LockAccount.ZeroAmount.selector));
        _sellFailure(AGENT, address(a), SHARE + 1, 0, refA, 2, abi.encodeWithSelector(LockAccount.InsufficientTracked.selector));
        _sellFailure(AGENT, address(a), SHARE, 0, refB, 3,
            abi.encodeWithSelector(LockAccount.PoolNotListed.selector, address(a), refB));
        _bell();
        _sellFailure(AGENT, address(a), SHARE, 0, refA, 4, abi.encodeWithSelector(LockAccount.NotSealed.selector));
        _seal(_rules());
        a.setFlags(false, true);
        _sellFailure(AGENT, address(a), SHARE, 0, refA, 5,
            abi.encodeWithSelector(LockAccount.AgentNeedsLiveFeed.selector, address(a)));
        a.setFlags(false, false);
        poolA.fill(0, 0);
        _sellFailure(address(this), address(a), SHARE, 1, refA, 6, abi.encodeWithSelector(LockAccount.MinOutNotMet.selector));
        vm.recordLogs();
        assertEq(account.sell(address(a), SHARE, 0, refA), 0);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(logs.length, 1);
        assertEq(logs[0].data, abi.encode(uint256(0), uint256(0), int256(0), refA));
        assertEq(account.trackedShares(address(a)), SHARE);
        poolA.fill(SHARE, 79 * USD);
        _sellFailure(AGENT, address(a), SHARE, 0, refA, 7, abi.encodeWithSelector(LockAccount.SlippageVsFeedExceeded.selector));
        assertEq(account.sell(address(a), SHARE, 0, refA), 79 * USD);
    }
}
