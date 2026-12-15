// SPDX-License-Identifier: MIT
pragma solidity 0.8.35;

import {Test} from "forge-std/Test.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {Token, Pool, Feed} from "../utils/Fixtures.sol";
import {SessionPath} from "../invariant/SessionLoss.t.sol";
import {FixtureV2} from "./FixtureV2.sol";
import {LockoutAccount} from "../../src/LockoutAccount.sol";
import {LockoutAccountV2 as AccountV2} from "../../src/v2/LockoutAccountV2.sol";
import {LockoutLensV2 as LensV2} from "../../src/v2/LockoutLensV2.sol";
import {Rules} from "../../src/interfaces/Markets.sol";

contract SessionLossV2Test is FixtureV2 {
    using SafeCast for uint256;
    SessionPath private path;

    function setUp() public override {
        super.setUp();
        Rules memory r = _rules();
        r.maxDailyLossUsdg = 100 * USD;
        r.maxPerTradeUsdg = 1_000 * USD;
        _seal(r);
        a.pool.fill(1_000 * USD, 10 * SHARE);
        account.buy(a.stock, 1_000 * USD, 1, a.ref);
        _release();
        account.withdraw(address(cash), account.trackedUsdg() - 1_000 * USD);
        _seal(r);
        // Use the common trading ABI with the same price and execution driver on the new clone.
        path = new SessionPath(LockoutAccount(address(account)), a.pool, a.feed, a.stock, a.ref, AGENT);
        assertEq(path.BAND(), r.maxSlippageBps);
        assertEq(address(path.account()), address(account));
        targetContract(address(path));
        bytes4[] memory actions = new bytes4[](3);
        actions[0] = SessionPath.move.selector;
        actions[1] = SessionPath.buy.selector;
        actions[2] = SessionPath.sell.selector;
        targetSelector(FuzzSelector(address(path), actions));
    }

    function invariantExactLossAndAgentBand() public view {
        uint256 base = path.BPS();
        uint256 band = path.BAND();
        uint256 scale = base * (base + band);
        uint256 cap = path.LIMIT() * path.SCALE() * scale + band * path.fairSold() * (base + band);
        if (path.hadBuy()) cap += band * path.PER_TRADE() * path.SCALE() * base;
        assertLe(path.adjustedLoss() * scale.toInt256(), cap.toInt256());
        assertGe((account.effectiveTotalLossUsdg() * path.SCALE()).toInt256(),
            path.initial().toInt256() - path.value().toInt256());
        assertEq(account.trackedUsdg(), cash.balanceOf(address(account)));
        assertEq(account.trackedShares(a.stock), Token(a.stock).balanceOf(address(account)));
        assertEq(bond.balanceOf(address(account)), BOND);
    }
}

contract HoldingPathV2 is Test {
    AccountV2 private immutable account;
    Feed private immutable feed;
    address private immutable stock;
    Pool private immutable pool;
    bytes32 private immutable ref;
    uint256 public price = 100e8;
    bool public offline;
    bool public latched;

    constructor(AccountV2 instance, Feed source, FixtureV2.Asset memory unpriced) {
        account = instance;
        feed = source;
        stock = unpriced.stock;
        pool = unpriced.pool;
        ref = unpriced.ref;
    }

    function move(uint256 quote, bool unavailable) external {
        price = bound(quote, 88e8, 110e8);
        offline = unavailable;
        feed.set(SafeCast.toInt256(price), block.timestamp, offline);
    }

    function observe() external {
        account.tripIfBreached();
        if (!offline && price / 100 <= 90e6) latched = true;
    }

    function sell(uint256 requested, bool all) external {
        uint256 shares = account.trackedShares(stock);
        if (shares == 0) return;
        uint256 amount = all ? shares : bound(requested, 1, shares);
        uint256 basis = Math.mulDiv(account.costBasisUsdg(stock), amount, shares, Math.Rounding.Ceil);
        pool.fill(amount, basis);
        vm.prank(account.owner());
        account.sell(stock, amount, 0, ref);
        if (!offline && price / 100 <= 90e6) latched = true;
    }
}

contract HoldingPriorityV2Test is FixtureV2 {
    HoldingPathV2 private path;

    function setUp() public override {
        super.setUp();
        Rules memory r = _rules();
        _seal(r);
        _buyOne(u);
        _buyOne(a);
        r.requireLiveFeed = true;
        account.tighten(r);
        path = new HoldingPathV2(account, a.feed, u);
        targetContract(address(path));
        bytes4[] memory actions = new bytes4[](3);
        actions[0] = HoldingPathV2.move.selector;
        actions[1] = HoldingPathV2.observe.selector;
        actions[2] = HoldingPathV2.sell.selector;
        targetSelector(FuzzSelector(address(path), actions));
    }

    function invariantHoldAndHaltOrder() public {
        assertEq(account.halted(), path.latched());
        assertEq(account.realizedPnlUsdg(), 0);
        assertEq(account.sessionTradeCount(), 2);
        assertEq(account.trackedShares(u.stock), Token(u.stock).balanceOf(address(account)));
        uint256 mark = path.price() / 100;
        uint256 loss = path.offline() || mark >= 100 * USD ? 0 : 100 * USD - mark;
        assertEq(account.effectiveTotalLossUsdg(), loss);
        for (uint256 i; i < 2; ++i) {
            (LensV2.BuyVerdict verdict, uint8 gate, bytes4 selector, uint8 reason, uint256 shares) =
                lens.previewBuy(address(account), i == 0 ? address(this) : AGENT, a.stock, 0, 0, a.ref);
            assertEq(shares, 0);
            if (!path.latched() && loss >= 10 * USD) {
                assertEq(uint8(verdict), uint8(LensV2.BuyVerdict.HALT_LATCHED));
                assertEq(gate, 5);
                assertEq(reason, 2);
                assertEq(selector, bytes4(0));
            } else {
                assertEq(uint8(verdict), uint8(LensV2.BuyVerdict.REVERT));
                assertEq(reason, 0);
                if (path.latched()) {
                    assertEq(gate, 3);
                    assertEq(selector, AccountV2.AccountHalted.selector);
                } else if (path.offline()) {
                    assertEq(gate, 5);
                    assertEq(selector, AccountV2.MarkUnavailable.selector);
                } else if (account.trackedShares(u.stock) > 0) {
                    assertEq(gate, 5);
                    assertEq(selector, AccountV2.UnpricedHolding.selector);
                } else {
                    assertEq(gate, 6);
                    assertEq(selector, AccountV2.ZeroAmount.selector);
                }
            }
        }
        assertEq(account.halted(), path.latched());
    }
}
