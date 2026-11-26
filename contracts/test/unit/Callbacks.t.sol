// SPDX-License-Identifier: MIT
// Four-byte conversions intentionally extract revert selectors.
pragma solidity 0.8.35;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Fixture, Pool} from "../utils/Fixtures.sol";
import {LockoutAccount as LockAccount} from "../../src/LockoutAccount.sol";
import {LockoutLens} from "../../src/LockoutLens.sol";
import {VenueSwap} from "../../src/lib/VenueSwap.sol";
import {Venue, PoolInfo, PoolKey, Rules} from "../../src/interfaces/Markets.sol";

interface ICallAccount {
    function uniswapV3SwapCallback(int256 a, int256 b, bytes calldata data) external;
}

contract CallbackPool {
    address public immutable factory;
    address public immutable token0;
    address public immutable token1;
    uint24 public constant fee = 500;
    int24 public constant tickSpacing = 10;
    uint256 public mode;
    uint256 public output;
    bytes[] private _probes;

    constructor(address source, address a, address b) {
        factory = source;
        (token0, token1) = a < b ? (a, b) : (b, a);
    }

    function configure(uint256 next, uint256 amount) external { mode = next; output = amount; }
    function probe(bytes calldata data) external { _probes.push(data); }

    function swap(address recipient, bool direction, int256 amount, uint160, bytes calldata)
        external returns (int256, int256)
    {
        if (mode == 4) revert LockAccount.BuyPreview(1e18, 100e6, 0);
        if (mode == 5) {
            for (uint256 i; i < _probes.length; ++i) {
                (bool ok, bytes memory reason) = msg.sender.call(_probes[i]);
                // forge-lint: disable-next-line(unsafe-typecast)
                require(!ok && bytes4(reason) == LockAccount.Reentrancy.selector, "entry must be locked");
            }
        }
        address outputToken = direction ? token1 : token0;
        if (output != 0) require(IERC20(outputToken).transfer(recipient, output));
        if (mode == 3) {
            ICallAccount(msg.sender).uniswapV3SwapCallback(amount, amount, "");
        } else if (mode == 1) {
            _callback(direction, amount + 1);
        } else if (mode == 2) {
            _callback(direction, amount);
            _callback(direction, 1);
        } else {
            _callback(direction, amount);
        }
        return (0, 0);
    }

    function _callback(bool direction, int256 amount) private {
        ICallAccount(msg.sender).uniswapV3SwapCallback(direction ? amount : int256(0), direction ? int256(0) : amount, "");
    }
}

contract CallbackTest is Fixture {
    CallbackPool private controlled;
    bytes32 private ref;

    function setUp() public override {
        super.setUp();
        controlled = new CallbackPool(address(pools), address(a), address(cash));
        pools.add(Pool(address(controlled)));
        ref = factory.listPool(address(a), Venue.UNI_V3, abi.encode(address(controlled)));
        a.mint(address(controlled), 1_000 * SHARE);
        cash.mint(address(controlled), 100_000 * USD);
        _seal(_rules());
    }

    function testCallbackAuthenticationAndMaximumAggregatePayment() public {
        vm.expectRevert(VenueSwap.BadCallback.selector);
        account.uniswapV3SwapCallback(0, 0, "");
        vm.expectRevert(VenueSwap.BadCallback.selector);
        account.unlockCallback("");
        for (uint256 mode = 1; mode <= 3; ++mode) {
            controlled.configure(mode, SHARE);
            (LockoutLens.BuyVerdict verdict, uint8 gate, bytes4 selector,,) =
                lens.previewBuy(address(account), AGENT, address(a), 100 * USD, 1, ref);
            assertEq(uint8(verdict), uint8(LockoutLens.BuyVerdict.REVERT));
            assertEq(gate, 255);
            assertEq(selector, VenueSwap.BadCallback.selector);
            vm.expectRevert(VenueSwap.BadCallback.selector);
            account.buy(address(a), 100 * USD, 1, ref);
            assertEq(account.trackedUsdg(), 10_000 * USD);
            assertEq(account.trackedShares(address(a)), 0);
        }
    }

    function testUntrustedPreviewBytesAreWrappedAtSwapBoundary() public {
        controlled.configure(4, 0);
        (LockoutLens.BuyVerdict verdict, uint8 gate, bytes4 selector,, uint256 shares) =
            lens.previewBuy(address(account), AGENT, address(a), 100 * USD, 1, ref);
        assertEq(uint8(verdict), uint8(LockoutLens.BuyVerdict.REVERT));
        assertEq(gate, 255);
        assertEq(selector, LockAccount.BuyPreview.selector);
        assertEq(shares, 0);
        vm.expectRevert(abi.encodeWithSelector(LockAccount.BuyPreview.selector, SHARE, 100 * USD, uint8(0)));
        account.buy(address(a), 100 * USD, 1, ref);
    }

    function testUntrustedFlagBytesAreWrappedAtFlagBoundary() public {
        vm.mockCallRevert(address(a), abi.encodeWithSignature("paused()"),
            abi.encodeWithSelector(LockAccount.BuyPreview.selector, SHARE, 100 * USD, uint8(0)));
        (LockoutLens.BuyVerdict verdict, uint8 gate, bytes4 selector,, uint256 shares) =
            lens.previewBuy(address(account), address(this), address(a), 100 * USD, 1, ref);
        assertEq(uint8(verdict), uint8(LockoutLens.BuyVerdict.REVERT));
        assertEq(gate, 14);
        assertEq(selector, LockAccount.BuyPreview.selector);
        assertEq(shares, 0);
    }

    function testAllAccountWritesLockedDuringSwap() public {
        _checkWritesLocked();
    }

    function testMetaDexPathLocksAllAccountWrites() public {
        controlled = new CallbackPool(address(pools), address(a), address(cash));
        pools.add(Pool(address(controlled)));
        ref = factory.listPool(address(a), Venue.METADEX_CL, abi.encode(address(controlled)));
        a.mint(address(controlled), 1_000 * SHARE);
        cash.mint(address(controlled), 100_000 * USD);
        _checkWritesLocked();
    }

    function _checkWritesLocked() private {
        Rules memory r = _rules();
        controlled.probe(abi.encodeCall(LockAccount.buy, (address(a), USD, 1, ref)));
        controlled.probe(abi.encodeCall(LockAccount.sell, (address(a), 1, 0, ref)));
        controlled.probe(abi.encodeCall(LockAccount.release, ()));
        controlled.probe(abi.encodeCall(LockAccount.tripIfBreached, ()));
        controlled.probe(abi.encodeCall(LockAccount.seal, (r, uint64(block.timestamp + 1 hours), BOND)));
        controlled.probe(abi.encodeCall(LockAccount.tighten, (r)));
        controlled.probe(abi.encodeCall(LockAccount.manualHalt, ()));
        controlled.probe(abi.encodeCall(LockAccount.withdraw, (address(cash), USD)));
        controlled.probe(abi.encodeCall(LockAccount.emergencyWithdraw, (address(cash), USD)));
        controlled.probe(abi.encodeCall(LockAccount.sweep, (address(cash))));
        controlled.probe(abi.encodeCall(LockAccount.depositUsdg, (USD)));
        controlled.probe(abi.encodeCall(LockAccount.setAgent, (address(0))));
        controlled.probe(abi.encodeCall(LockAccount.simulateBuy, (address(this), address(a), USD, 1, ref)));
        controlled.probe(abi.encodeCall(LockAccount.simulateSell, (address(this), address(a), 1, 0, ref)));
        controlled.configure(5, SHARE);
        assertEq(account.buy(address(a), 100 * USD, SHARE, ref), SHARE);
        assertEq(account.trackedShares(address(a)), SHARE);
        controlled.configure(5, 100 * USD);
        assertEq(account.sell(address(a), SHARE, 0, ref), 100 * USD);
    }

    function testSimulationCallerArgumentNeverGrantsFunds() public {
        controlled.configure(0, SHARE);
        uint256 before = cash.balanceOf(address(account));
        vm.prank(OUTSIDER);
        vm.expectRevert(abi.encodeWithSelector(LockAccount.BuyPreview.selector, SHARE, 100 * USD, uint8(0)));
        account.simulateBuy(address(this), address(a), 100 * USD, SHARE, ref);
        assertEq(cash.balanceOf(address(account)), before);
        assertEq(account.trackedShares(address(a)), 0);
        assertEq(account.sessionTradeCount(), 0);
    }
}
