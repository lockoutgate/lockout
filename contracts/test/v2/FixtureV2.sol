// SPDX-License-Identifier: MIT
pragma solidity 0.8.35;

import {Test} from "forge-std/Test.sol";
import {Token, Feed, Pool, PoolRegistry, Registry} from "../utils/Fixtures.sol";
import {LockoutFactoryV2} from "../../src/v2/LockoutFactoryV2.sol";
import {LockoutAccountV2} from "../../src/v2/LockoutAccountV2.sol";
import {LockoutLensV2} from "../../src/v2/LockoutLensV2.sol";
import {Rules, Venue} from "../../src/interfaces/Markets.sol";

abstract contract FixtureV2 is Test {
    uint256 internal constant USD = 1e6;
    uint256 internal constant SHARE = 1e18;
    uint256 internal constant BOND = 1e18;
    address internal constant AGENT = address(0xa11);
    Token internal cash;
    Token internal bond;
    Registry internal registry;
    PoolRegistry internal pools;
    LockoutFactoryV2 internal factory;
    LockoutAccountV2 internal account;
    LockoutLensV2 internal lens;

    struct Asset {
        address stock;
        Feed feed;
        Pool pool;
        bytes32 ref;
    }

    Asset internal a;
    Asset internal b;
    Asset internal u;

    function setUp() public virtual {
        vm.warp(1_797_864_000);
        cash = new Token(6);
        bond = new Token(18);
        registry = new Registry();
        pools = new PoolRegistry();
        factory = new LockoutFactoryV2(
            address(cash), address(registry), address(new LockoutAccountV2()),
            address(pools), address(pools), address(pools)
        );
        lens = new LockoutLensV2(factory);
        bond.mint(address(this), 1e27);
        factory.setToken(address(bond), BOND);
        a = _asset(true);
        b = _asset(true);
        u = _asset(false);
        account = LockoutAccountV2(factory.createAccount(AGENT));
        cash.mint(address(this), 10_000 * USD);
        cash.approve(address(account), type(uint256).max);
        bond.approve(address(account), type(uint256).max);
        account.depositUsdg(10_000 * USD);
    }

    function _asset(bool priced) internal returns (Asset memory m) {
        m.stock = address(new Token(18));
        m.feed = new Feed();
        m.feed.set(100e8, block.timestamp, false);
        m.pool = new Pool(address(pools), address(cash), m.stock);
        pools.add(m.pool);
        factory.listAsset(m.stock, priced ? address(m.feed) : address(0));
        m.ref = factory.listPool(m.stock, Venue.UNI_V3, abi.encode(address(m.pool)));
        Token(m.stock).mint(address(m.pool), 1_000_000 * SHARE);
        cash.mint(address(m.pool), 100_000_000 * USD);
    }

    function _rules() internal pure returns (Rules memory) {
        return Rules(10 * USD, 500 * USD, 100_000 * USD, 0, 0, 0, 90_000, 200, false, false);
    }

    function _seal(Rules memory rules) internal {
        account.seal(rules, uint64(block.timestamp + 1 hours), BOND);
    }

    function _release() internal {
        vm.warp(account.unlockAt());
        account.release();
    }

    function _buyOne(Asset memory m) internal {
        m.pool.fill(100 * USD, SHARE);
        require(account.buy(m.stock, 100 * USD, SHARE, m.ref) == SHARE);
    }
}

abstract contract VerdictsV2 is FixtureV2 {
    function _ledger() internal view returns (bytes32) {
        return keccak256(abi.encode(lens.accountState(address(account)), account.totalOpenCostBasisUsdg(),
            cash.balanceOf(address(account)), bond.balanceOf(address(account))));
    }

    function _buyVerdict(address caller, Asset memory m, uint256 amount, uint256 minimum) private returns (bytes memory) {
        (LockoutLensV2.BuyVerdict verdict, uint8 index, bytes4 selector, uint8 code, uint256 shares) =
            lens.previewBuy(address(account), caller, m.stock, amount, minimum, m.ref);
        return abi.encode(verdict, index, selector, code, shares);
    }

    function _sellVerdict(address caller, Asset memory m, uint256 amount, uint256 minimum) private returns (bytes memory) {
        (LockoutLensV2.SellVerdict verdict, uint8 index, bytes4 selector, uint256 out, int256 pnl) =
            lens.previewSell(address(account), caller, m.stock, amount, minimum, m.ref);
        return abi.encode(verdict, index, selector, out, pnl);
    }

    function _rejectBuy(address caller, Asset memory m, uint256 amount, uint256 minimum, uint8 gate, bytes memory reason)
        internal
    {
        bytes32 before = _ledger();
        // forge-lint: disable-next-line(unsafe-typecast)
        bytes memory expected = abi.encode(LockoutLensV2.BuyVerdict.REVERT, gate, bytes4(reason), 0, 0);
        assertEq(_buyVerdict(caller, m, amount, minimum), expected);
        assertEq(_ledger(), before);
        vm.expectRevert(abi.encodeWithSelector(LockoutAccountV2.GateRevert.selector, gate, reason));
        account.simulateBuy(caller, m.stock, amount, minimum, m.ref);
        assertEq(_ledger(), before);
        vm.expectRevert(reason);
        vm.prank(caller);
        account.buy(m.stock, amount, minimum, m.ref);
        assertEq(_ledger(), before);
    }

    function _rejectSell(address caller, Asset memory m, uint256 amount, uint256 minimum, uint8 gate, bytes memory reason)
        internal
    {
        bytes32 before = _ledger();
        // forge-lint: disable-next-line(unsafe-typecast)
        bytes memory expected = abi.encode(LockoutLensV2.SellVerdict.REVERT, gate, bytes4(reason), 0, 0);
        assertEq(_sellVerdict(caller, m, amount, minimum), expected);
        assertEq(_ledger(), before);
        vm.expectRevert(abi.encodeWithSelector(LockoutAccountV2.GateRevert.selector, gate, reason));
        account.simulateSell(caller, m.stock, amount, minimum, m.ref);
        assertEq(_ledger(), before);
        vm.expectRevert(reason);
        vm.prank(caller);
        account.sell(m.stock, amount, minimum, m.ref);
        assertEq(_ledger(), before);
    }

    function _previewBuy(address caller, Asset memory m, uint256 request, uint256 paid, uint256 shares, uint8 reason)
        internal
    {
        bytes32 before = _ledger();
        LockoutLensV2.BuyVerdict verdict = shares == 0 ? LockoutLensV2.BuyVerdict.HALT_LATCHED : LockoutLensV2.BuyVerdict.PASS;
        assertEq(_buyVerdict(caller, m, request, 1), abi.encode(verdict, shares == 0 ? 5 : 0, bytes4(0), reason, shares));
        assertEq(_ledger(), before);
        vm.expectRevert(abi.encodeWithSelector(LockoutAccountV2.BuyPreview.selector, shares, paid, reason));
        account.simulateBuy(caller, m.stock, request, 1, m.ref);
        assertEq(_ledger(), before);
    }

    function _previewSell(address caller, Asset memory m, uint256 request, uint256 out, int256 pnl) internal {
        bytes32 before = _ledger();
        assertEq(_sellVerdict(caller, m, request, 1), abi.encode(LockoutLensV2.SellVerdict.PASS, 0, bytes4(0), out, pnl));
        assertEq(_ledger(), before);
        vm.expectRevert(abi.encodeWithSelector(LockoutAccountV2.SellPreview.selector, out, pnl));
        account.simulateSell(caller, m.stock, request, 1, m.ref);
        assertEq(_ledger(), before);
    }
}
