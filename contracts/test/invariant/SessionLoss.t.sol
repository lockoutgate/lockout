// SPDX-License-Identifier: MIT
pragma solidity 0.8.35;

import {Test} from "forge-std/Test.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {Fixture, Pool, Feed} from "../utils/Fixtures.sol";
import {LockoutAccount} from "../../src/LockoutAccount.sol";
import {Rules} from "../../src/interfaces/Markets.sol";

contract SessionPath is Test {
    using SafeCast for uint256;

    uint256 public constant SCALE = 1e20;
    uint256 public constant BPS = 10_000;
    uint256 public constant BAND = 200;
    uint256 public constant LIMIT = 100e6;
    uint256 public constant PER_TRADE = 1_000e6;
    address public immutable agent;
    LockoutAccount public immutable account;
    Pool private immutable pool;
    Feed private immutable feed;
    address private immutable stock;
    bytes32 private immutable ref;
    uint256 public immutable initial;
    uint256 public price = 100e8;
    bool public hadBuy;
    int256 public marketMovement;
    uint256 public fairSold;
    int256 public maxAdjustedLoss;
    uint256 public maxEffectiveLoss;

    constructor(LockoutAccount account_, Pool pool_, Feed feed_, address stock_, bytes32 ref_, address agent_) {
        account = account_;
        pool = pool_;
        feed = feed_;
        stock = stock_;
        ref = ref_;
        agent = agent_;
        initial = value();
    }

    function value() public view returns (uint256) {
        return account.trackedUsdg() * SCALE + account.trackedShares(stock) * price;
    }

    function move(uint256 sample) external {
        uint256 next = bound(sample, 50e8, 200e8);
        marketMovement += account.trackedShares(stock).toInt256() * (next.toInt256() - price.toInt256());
        price = next;
        feed.set(next.toInt256(), block.timestamp, false);
        _sample();
    }

    function buy(uint256 requested, uint256 premium) external {
        if (account.halted()) return;
        uint256 available = account.trackedUsdg();
        if (available == 0) return;
        uint256 paid = bound(requested, 1, Math.min(available, PER_TRADE));
        uint256 shares = Math.ceilDiv(paid * SCALE * BPS, price * (BPS + bound(premium, 0, BAND)));
        pool.fill(paid, shares);
        vm.prank(agent);
        if (account.buy(stock, paid, shares, ref) != 0) {
            marketMovement = 0;
            fairSold = 0;
            hadBuy = true;
        }
        _sample();
    }

    function sell(uint256 requested, uint256 discount) external {
        uint256 held = account.trackedShares(stock);
        if (held == 0) return;
        uint256 shares = bound(requested, 1, held);
        uint256 fair = shares * price;
        uint256 output = Math.ceilDiv(fair * (BPS - bound(discount, 0, BAND)), BPS * SCALE);
        pool.fill(shares, output);
        vm.prank(agent);
        assertEq(account.sell(stock, shares, output, ref), output);
        fairSold += fair;
        _sample();
    }

    function adjustedLoss() public view returns (int256) {
        return initial.toInt256() - value().toInt256() + marketMovement;
    }

    function _sample() private {
        int256 loss = adjustedLoss();
        uint256 effectiveLoss = account.effectiveTotalLossUsdg();
        if (loss > maxAdjustedLoss) maxAdjustedLoss = loss;
        if (effectiveLoss > maxEffectiveLoss) maxEffectiveLoss = effectiveLoss;
    }
}

contract SessionLossTest is Fixture {
    using SafeCast for uint256;

    struct Measurements {
        int256 adjustedLoss;
        uint256 adjustedSeed;
        uint256 adjustedStep;
        uint256 effectiveLoss;
        uint256 effectiveSeed;
        uint256 effectiveStep;
    }

    SessionPath private path;

    function setUp() public override {
        super.setUp();
        Rules memory rules = _rules();
        rules.maxDailyLossUsdg = 100e6;
        rules.maxPerTradeUsdg = 1_000e6;
        rules.maxSlippageBps = 200;
        _seal(rules);
        poolA.fill(1_000e6, 10e18);
        account.buy(address(a), 1_000e6, 10e18, refA);
        _bell();
        account.withdraw(address(cash), account.trackedUsdg() - 1_000e6);
        _seal(rules);
        path = new SessionPath(account, poolA, feedA, address(a), refA, AGENT);
        targetContract(address(path));
        bytes4[] memory selectors = new bytes4[](3);
        selectors[0] = SessionPath.move.selector;
        selectors[1] = SessionPath.buy.selector;
        selectors[2] = SessionPath.sell.selector;
        targetSelector(FuzzSelector(address(path), selectors));
    }

    function invariantExactLossAndAgentBand() public view {
        assertGe(
            (account.effectiveTotalLossUsdg() * path.SCALE()).toInt256(),
            path.initial().toInt256() - path.value().toInt256()
        );
        _checkBound();
        assertEq(account.trackedUsdg(), cash.balanceOf(address(account)));
        assertEq(account.trackedShares(address(a)), a.balanceOf(address(account)));
        assertEq(bond.balanceOf(address(account)), BOND);
    }

    function _checkBound() private view {
        uint256 scale = path.BPS() * (path.BPS() + path.BAND());
        assertLe(path.adjustedLoss() * scale.toInt256(), _scaledBound().toInt256());
    }

    function _scaledBound() private view returns (uint256 cap) {
        uint256 base = path.BPS();
        uint256 bps = path.BAND();
        uint256 scale = path.SCALE();
        uint256 lhsScale = base * (base + bps);
        cap = path.LIMIT() * scale * lhsScale;
        if (path.hadBuy()) cap += bps * path.PER_TRADE() * scale * base;
        cap += bps * path.fairSold() * (base + bps);
    }

    function testDeterministicFixedFeedMeasurements() public {
        for (uint256 i; i < 30; ++i) {
            path.buy(1_000e6, 200);
            path.sell(10e18, 200);
            _checkBound();
        }
        assertTrue(account.halted());
        emit log_named_int("max adjusted loss scaled by 1e20", path.maxAdjustedLoss());
        emit log_named_uint("max effective loss in micro-USDG", path.maxEffectiveLoss());
    }

    function testDeterministicAdvancingFeedMeasurements() public {
        path.move(150e8);
        uint256 markedBefore = path.value();
        path.sell(10e18, 200);
        assertEq(account.realizedPnlUsdg(), 470e6);
        for (uint256 i; i < 30; ++i) {
            path.buy(1_000e6, 200);
            path.sell(account.trackedShares(address(a)), 200);
            _checkBound();
        }
        assertTrue(account.halted());
        uint256 executionShortfall = markedBefore - path.value();
        uint256 scale = path.BPS() * (path.BPS() + path.BAND());
        assertGt(executionShortfall * scale, _scaledBound());
        emit log_named_uint("execution shortfall scaled by 1e20", executionShortfall);
        emit log_named_int("max adjusted loss scaled by 1e20", path.maxAdjustedLoss());
        emit log_named_uint("max effective loss in micro-USDG", path.maxEffectiveLoss());
    }

    function testSeededAccountingEnvelope() public {
        Measurements memory maxima;
        for (uint256 seed = 1; seed <= 16; ++seed) {
            uint256 snapshot = vm.snapshotState();
            for (uint256 step = 0; step < 64; ++step) {
                uint256 sample = uint256(keccak256(abi.encode(seed, step)));
                uint256 action = sample % 3;
                if (action == 0) path.move(sample);
                if (action == 1) path.buy(sample, sample >> 128);
                if (action == 2) path.sell(sample, sample >> 128);
                invariantExactLossAndAgentBand();

                int256 adjusted = path.adjustedLoss();
                uint256 effective = account.effectiveTotalLossUsdg();
                if (adjusted > maxima.adjustedLoss) {
                    maxima.adjustedLoss = adjusted;
                    maxima.adjustedSeed = seed;
                    maxima.adjustedStep = step;
                }
                if (effective > maxima.effectiveLoss) {
                    maxima.effectiveLoss = effective;
                    maxima.effectiveSeed = seed;
                    maxima.effectiveStep = step;
                }
            }
            assertTrue(vm.revertToStateAndDelete(snapshot));
        }
        emit log_named_int("max adjusted loss scaled by 1e20", maxima.adjustedLoss);
        emit log_named_uint("adjusted loss seed", maxima.adjustedSeed);
        emit log_named_uint("adjusted loss step", maxima.adjustedStep);
        emit log_named_uint("max effective loss in micro-USDG", maxima.effectiveLoss);
        emit log_named_uint("effective loss seed", maxima.effectiveSeed);
        emit log_named_uint("effective loss step", maxima.effectiveStep);
    }
}
