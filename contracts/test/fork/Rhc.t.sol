// SPDX-License-Identifier: MIT
pragma solidity 0.8.35;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {LockoutFactory} from "../../src/LockoutFactory.sol";
import {LockoutAccount as LockAccount} from "../../src/LockoutAccount.sol";
import {LockoutLens} from "../../src/LockoutLens.sol";
import {PoolKey, Rules, Venue, IV3Factory, IFeed, IStock} from "../../src/interfaces/Markets.sol";
import {VenueSwap} from "../../src/lib/VenueSwap.sol";
import {Rhc} from "../utils/Rhc.sol";

interface IV3Liquidity {
    function liquidity() external view returns (uint128);
}

interface IShareMultiplier {
    function uiMultiplier() external view returns (uint256);
}

abstract contract RhcForkFixture is Test {
    using SafeCast for uint256;

    uint256 internal constant USD = 1e6;
    uint256 internal constant BOND = 1e18;
    uint256 internal constant PRICE_SCALE = 1e20;
    address internal constant AGENT = address(0xb07);
    LockoutFactory internal factory;
    LockAccount internal account;
    LockoutLens internal lens;
    bytes32 internal nvda;

    function setUp() public {
        assertEq(block.chainid, 4663);
        emit log_named_uint("Fork block", block.number);
        // ArbSys is a native system contract on this chain.
        // The fork EVM needs its read result supplied for pool observation accounting.
        vm.mockCall(address(0x64), abi.encodeWithSignature("arbBlockNumber()"), abi.encode(block.number));
        factory = _factory();
        lens = new LockoutLens(factory);
        factory.setToken(Rhc.GRADUATED, BOND);
        factory.listAsset(Rhc.NVDA, Rhc.NVDA_FEED);
        nvda = factory.listPool(Rhc.NVDA, Venue.UNI_V3, abi.encode(Rhc.NVDA_V3));
        account = _account(factory, Rhc.GRADUATED);
    }

    function _factory() internal returns (LockoutFactory) {
        return new LockoutFactory(
            Rhc.USDG, Rhc.REGISTRY, address(new LockAccount()), Rhc.V3_FACTORY, Rhc.META_FACTORY, Rhc.V4_MANAGER
        );
    }

    function _account(LockoutFactory source, address bond) internal returns (LockAccount instance) {
        instance = LockAccount(source.createAccount(AGENT));
        deal(Rhc.USDG, address(this), 100_000 * USD);
        deal(bond, address(this), 3 * BOND);
        assertTrue(IERC20(Rhc.USDG).approve(address(instance), type(uint256).max));
        assertTrue(IERC20(bond).approve(address(instance), type(uint256).max));
        instance.depositUsdg(10_000 * USD);
    }

    function _rules() internal pure returns (Rules memory) {
        return Rules(500 * USD, 1_000 * USD, 10_000 * USD, 0, 0, 0, 90_000, 1_000, false, false);
    }

    function _seal(Rules memory rules) internal {
        uint256 beforeGas = gasleft();
        account.seal(rules, uint64(block.timestamp + 3 days), 3 * BOND);
        emit log_named_uint("seal", beforeGas - gasleft());
    }

    function _fundAndSeal() internal {
        _seal(_rules());
    }

    function _observe(address feed, int256 answer, uint256 timestamp, uint80 round) internal {
        vm.mockCall(feed, abi.encodeCall(IFeed.latestRoundData, ()), abi.encode(round, answer, timestamp, timestamp, round));
    }

    function _fresh(address feed) internal {
        (uint80 round, int256 mark,,,) = IFeed(feed).latestRoundData();
        _observe(feed, mark, block.timestamp, round);
    }

    function _fitNvdaMark(uint256 usdgIn) internal {
        (uint80 round, int256 mark,,,) = IFeed(Rhc.NVDA_FEED).latestRoundData();
        _observe(Rhc.NVDA_FEED, mark * 2, block.timestamp, round);
        (LockoutLens.BuyVerdict verdict,,,, uint256 shares) =
            lens.previewBuy(address(account), address(this), Rhc.NVDA, usdgIn, 1, nvda);
        assertEq(uint256(verdict), uint256(LockoutLens.BuyVerdict.PASS));
        _observe(Rhc.NVDA_FEED, Math.ceilDiv(usdgIn * PRICE_SCALE, shares).toInt256(), block.timestamp, round);
    }
}

contract RhcTest is RhcForkFixture {
    function _exercise(address stock, address feed, bytes32 ref) private {
        _fresh(feed);
        _fundAndSeal();
        uint256 start = gasleft();
        uint256 first = account.buy(stock, 200 * USD, 1, ref);
        emit log_named_uint("first buy", start - gasleft());
        vm.prank(AGENT);
        start = gasleft();
        uint256 again = account.buy(stock, 200 * USD, 1, ref);
        emit log_named_uint("repeat buy", start - gasleft());
        start = gasleft();
        uint256 proceeds = account.sell(stock, first, 1, ref);
        emit log_named_uint("owner sell", start - gasleft());
        vm.prank(AGENT);
        start = gasleft();
        uint256 rest = account.sell(stock, again, 1, ref);
        emit log_named_uint("agent sell", start - gasleft());
        assertGt(proceeds, 0);
        assertGt(rest, 0);
        assertEq(account.trackedShares(stock), 0);
        assertEq(IERC20(stock).balanceOf(address(account)), 0);
        assertEq(IERC20(Rhc.USDG).balanceOf(address(account)), account.trackedUsdg());
        vm.warp(account.unlockAt());
        start = gasleft();
        account.release();
        emit log_named_uint("release", start - gasleft());
    }

    function testVenueNvdaV3() public { _exercise(Rhc.NVDA, Rhc.NVDA_FEED, nvda); }

    function testVenueNvdaMeta() public {
        bytes32 ref = factory.listPool(Rhc.NVDA, Venue.METADEX_CL, abi.encode(Rhc.NVDA_META));
        _exercise(Rhc.NVDA, Rhc.NVDA_FEED, ref);
    }

    function testVenueSpyMeta() public {
        factory.listAsset(Rhc.SPY, Rhc.SPY_FEED);
        bytes32 ref = factory.listPool(Rhc.SPY, Venue.METADEX_CL, abi.encode(Rhc.SPY_META));
        _exercise(Rhc.SPY, Rhc.SPY_FEED, ref);
    }

    function testVenueSpyV4() public {
        factory.listAsset(Rhc.SPY, Rhc.SPY_FEED);
        PoolKey memory key = PoolKey(Rhc.SPY, Rhc.USDG, 500, 5, address(0));
        bytes32 ref = factory.listPool(Rhc.SPY, Venue.UNI_V4, abi.encode(key));
        assertEq(ref, 0xe5923c8a8be481ec89a2ca784a2bbfa4235de6d88f92260fd66b660c4babf907);
        _exercise(Rhc.SPY, Rhc.SPY_FEED, ref);
    }

    function testVenueMstrV4() public {
        factory.listAsset(Rhc.MSTR, Rhc.MSTR_FEED);
        PoolKey memory key = PoolKey(Rhc.USDG, Rhc.MSTR, 2500, 25, address(0));
        bytes32 ref = factory.listPool(Rhc.MSTR, Venue.UNI_V4, abi.encode(key));
        assertEq(ref, 0x319bac87e616a89e241c10aeb8afd4892a852cdd8b373cd9765ecddc40b87cfe);
        _exercise(Rhc.MSTR, Rhc.MSTR_FEED, ref);
    }

    function testEmptyPoolDoesNotChangeLedger() public {
        _fundAndSeal();
        uint256 shares = account.buy(Rhc.NVDA, 200 * USD, 1, nvda);
        bytes32 empty = factory.listPool(Rhc.NVDA, Venue.UNI_V3, abi.encode(Rhc.NVDA_EMPTY));
        uint256 snapshot = vm.snapshotState();
        assertEq(account.sell(Rhc.NVDA, shares, 0, empty), 0);
        assertEq(account.trackedShares(Rhc.NVDA), shares);
        assertTrue(vm.revertToStateAndDelete(snapshot));
        vm.expectRevert(LockAccount.MinOutNotMet.selector);
        account.sell(Rhc.NVDA, shares, 1, empty);
    }

    function testLiveFeedAgeAtWeekend() public {
        _fresh(Rhc.NVDA_FEED);
        _fundAndSeal();
        uint256 shares = account.buy(Rhc.NVDA, 200 * USD, 1, nvda);
        vm.warp(block.timestamp + 49 hours);
        vm.expectRevert(abi.encodeWithSelector(LockAccount.AgentNeedsLiveFeed.selector, Rhc.NVDA));
        vm.prank(AGENT);
        account.buy(Rhc.NVDA, USD, 1, nvda);
        vm.expectRevert(abi.encodeWithSelector(LockAccount.AgentNeedsLiveFeed.selector, Rhc.NVDA));
        vm.prank(AGENT);
        account.sell(Rhc.NVDA, shares, 0, nvda);
        assertGt(account.sell(Rhc.NVDA, shares, 1, nvda), 0);
    }

    function testEmergencyBurnAndNoEarlyRelease() public {
        _fundAndSeal();
        uint256 initial = IERC20(Rhc.GRADUATED).totalSupply();
        assertEq(account.bondToken(), Rhc.GRADUATED);
        assertEq(account.bondAmount(), 3 * BOND);
        assertEq(IERC20(Rhc.GRADUATED).balanceOf(address(account)), 3 * BOND);
        uint256 ownerUsdg = IERC20(Rhc.USDG).balanceOf(address(this));
        uint256 start = gasleft();
        account.emergencyWithdraw(Rhc.USDG, USD);
        emit log_named_uint("emergencyWithdraw", start - gasleft());
        assertEq(IERC20(Rhc.GRADUATED).totalSupply(), initial - 3 * BOND);
        assertEq(IERC20(Rhc.GRADUATED).balanceOf(address(account)), 0);
        assertEq(IERC20(Rhc.USDG).balanceOf(address(this)), ownerUsdg + USD);
        assertEq(account.bondAmount(), 0);
        LockoutLens.State memory state = lens.accountState(address(account));
        assertTrue(state.sessionBroken);
        assertTrue(state.halted);
        account.depositUsdg(USD);
        vm.expectRevert(LockAccount.AccountHalted.selector);
        account.buy(Rhc.NVDA, USD, 1, nvda);
        uint64 bell = account.unlockAt();
        vm.expectRevert(LockAccount.AlreadySealed.selector);
        account.seal(_rules(), bell, BOND);
        vm.expectRevert(LockAccount.SessionNotEnded.selector);
        account.release();
        vm.warp(account.unlockAt());
        account.release();
        assertFalse(account.sealed_());
        assertEq(IERC20(Rhc.GRADUATED).totalSupply(), initial - 3 * BOND);
    }

    function testCurveTokenRefundIsExact() public {
        LockoutFactory source = _factory();
        source.setToken(Rhc.CURVE, BOND);
        LockAccount instance = _account(source, Rhc.CURVE);
        uint256 start = IERC20(Rhc.CURVE).balanceOf(address(this));
        uint256 initialSupply = IERC20(Rhc.CURVE).totalSupply();
        instance.seal(_rules(), uint64(block.timestamp + 1 hours), BOND);
        assertEq(instance.bondToken(), Rhc.CURVE);
        assertEq(IERC20(Rhc.CURVE).balanceOf(address(this)), start - BOND);
        assertEq(IERC20(Rhc.CURVE).balanceOf(address(instance)), BOND);
        vm.expectRevert(LockAccount.SessionNotEnded.selector);
        instance.withdraw(Rhc.USDG, USD);
        vm.warp(instance.unlockAt());
        vm.prank(AGENT);
        instance.release();
        assertEq(IERC20(Rhc.CURVE).balanceOf(address(this)), start);
        assertEq(IERC20(Rhc.CURVE).totalSupply(), initialSupply);
        assertEq(IERC20(Rhc.CURVE).balanceOf(address(instance)), 0);
        uint256 ownerUsdg = IERC20(Rhc.USDG).balanceOf(address(this));
        instance.withdraw(Rhc.USDG, 10_000 * USD);
        assertEq(instance.trackedUsdg(), 0);
        assertEq(IERC20(Rhc.USDG).balanceOf(address(this)), ownerUsdg + 10_000 * USD);
    }

    function testMtmLatchAndNoRecovery() public {
        Rules memory rules = _rules();
        rules.maxDailyLossUsdg = 5 * USD;
        _seal(rules);
        _fitNvdaMark(200 * USD);
        (, int256 mark,,,) = IFeed(Rhc.NVDA_FEED).latestRoundData();
        uint256 firstBuy = account.buy(Rhc.NVDA, 200 * USD, 1, nvda);
        assertFalse(account.halted());
        _observe(Rhc.NVDA_FEED, mark * 7 / 10, block.timestamp, 2);
        uint256 balanceBefore = account.trackedUsdg();
        uint32 countBefore = account.sessionTradeCount();
        uint256 start = gasleft();
        uint256 shares = account.buy(Rhc.NVDA, USD, 1, nvda);
        emit log_named_uint("gate 05 latch", start - gasleft());
        assertEq(shares, 0);
        assertEq(account.trackedUsdg(), balanceBefore);
        assertEq(account.trackedShares(Rhc.NVDA), firstBuy);
        assertEq(account.sessionTradeCount(), countBefore);
        assertTrue(account.halted());
        LockoutLens.State memory state = lens.accountState(address(account));
        assertGt(state.unrealizedLossUsdg, rules.maxDailyLossUsdg);
        assertEq(state.realizedPnlUsdg, 0);
        _observe(Rhc.NVDA_FEED, mark, block.timestamp, 3);
        vm.expectRevert(LockAccount.AccountHalted.selector);
        account.buy(Rhc.NVDA, USD, 1, nvda);
    }

    function testSndkHistoricalMarksAndPause() public {
        address pool;
        uint24[4] memory fees = [uint24(500), 3000, 100, 10000];
        for (uint256 i; i < fees.length; ++i) {
            pool = IV3Factory(Rhc.V3_FACTORY).getPool(Rhc.USDG, Rhc.SNDK, fees[i]);
            if (pool != address(0) && IV3Liquidity(pool).liquidity() != 0) break;
            pool = address(0);
        }
        assertTrue(pool != address(0));
        factory.listAsset(Rhc.SNDK, Rhc.SNDK_FEED);
        bytes32 ref = factory.listPool(Rhc.SNDK, Venue.UNI_V3, abi.encode(pool));
        vm.warp(1_795_135_096);
        _observe(Rhc.SNDK_FEED, 74_093_000_000, block.timestamp, 10329);
        assertEq(IFeed(Rhc.SNDK_FEED).decimals(), 8);
        vm.warp(1_795_135_666);
        _observe(Rhc.SNDK_FEED, 73_642_200_000, block.timestamp, 10330);
        Rules memory rules = _rules();
        rules.maxSlippageBps = 0;
        deal(Rhc.GRADUATED, address(this), 3 * BOND);
        _seal(rules);
        uint256 shares = account.buy(Rhc.SNDK, 10 * USD, 1, ref);
        vm.warp(1_795_142_715);
        vm.mockCall(Rhc.SNDK, abi.encodeCall(IStock.oraclePaused, ()), abi.encode(true));
        assertEq(lens.accountState(address(account)).positions[0].answer, 73_642_200_000);
        vm.expectRevert(abi.encodeWithSelector(LockAccount.OracleFlagged.selector, Rhc.SNDK));
        account.buy(Rhc.SNDK, USD, 1, ref);
        vm.expectRevert(abi.encodeWithSelector(LockAccount.AgentNeedsLiveFeed.selector, Rhc.SNDK));
        vm.prank(AGENT);
        account.buy(Rhc.SNDK, USD, 1, ref);
        vm.expectRevert(abi.encodeWithSelector(LockAccount.AgentNeedsLiveFeed.selector, Rhc.SNDK));
        vm.prank(AGENT);
        account.sell(Rhc.SNDK, shares, 1, ref);
        assertGt(account.sell(Rhc.SNDK, shares / 2, 1, ref), 0);
        vm.warp(1_795_187_061);
        vm.mockCall(Rhc.SNDK, abi.encodeCall(IStock.oraclePaused, ()), abi.encode(false));
        _observe(Rhc.SNDK_FEED, 69_845_000_000, block.timestamp, 10331);
        assertEq(lens.accountState(address(account)).positions[0].answer, 69_845_000_000);
        assertEq(account.trackedShares(Rhc.SNDK), shares - shares / 2);
        vm.warp(1_795_187_121);
        _observe(Rhc.SNDK_FEED, 69_437_000_000, block.timestamp, 10332);
        assertEq(lens.accountState(address(account)).positions[0].answer, 69_437_000_000);
    }

    function testLensPendingRebaseOnFork() public {
        _fundAndSeal();
        account.buy(Rhc.NVDA, 200 * USD, 1, nvda);
        vm.warp(account.unlockAt());
        account.release();
        vm.mockCallRevert(Rhc.NVDA_FEED, abi.encodeCall(IFeed.latestRoundData, ()), "");
        _fundAndSeal();
        LockoutLens.State memory state = lens.accountState(address(account));
        assertTrue(state.positions[0].pending);
        assertEq(state.unavailable.length, 1);
        assertEq(state.unavailable[0], Rhc.NVDA);
        vm.clearMockedCalls();
        state = lens.accountState(address(account));
        assertTrue(state.positions[0].pending);
        assertGt(state.positions[0].answer, 0);
        assertEq(state.unavailable.length, 0);
        account.tripIfBreached();
        assertFalse(lens.accountState(address(account)).positions[0].pending);
    }

    function testWrongCallbackCaller() public {
        vm.expectRevert(VenueSwap.BadCallback.selector);
        account.uniswapV3SwapCallback(0, 0, "");
        vm.expectRevert(VenueSwap.BadCallback.selector);
        account.unlockCallback("");
    }

    function testLensAccountLifecycle() public {
        assertFalse(lens.accountState(address(0xa00)).exists);
        assertTrue(lens.accountState(address(account)).exists);
        assertFalse(lens.accountState(address(account)).sealed_);
        _fundAndSeal();
        assertTrue(lens.accountState(address(account)).sealed_);
        account.manualHalt();
        assertTrue(lens.accountState(address(account)).halted);
        vm.warp(account.unlockAt());
        LockoutLens.State memory state = lens.accountState(address(account));
        assertTrue(state.sealed_);
        assertEq(state.unlockAt, block.timestamp);
        account.release();
        assertFalse(lens.accountState(address(account)).sealed_);
    }
}
