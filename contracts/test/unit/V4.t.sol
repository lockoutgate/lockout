// SPDX-License-Identifier: MIT
pragma solidity 0.8.35;

import {Fixture} from "../utils/Fixtures.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {LockoutFactory} from "../../src/LockoutFactory.sol";
import {LockoutAccount as LockAccount} from "../../src/LockoutAccount.sol";
import {LockoutLens} from "../../src/LockoutLens.sol";
import {PoolKey, IV4Manager, Venue} from "../../src/interfaces/Markets.sol";

interface IUnlock {
    function unlockCallback(bytes calldata data) external returns (bytes memory);
}

contract SettlementManager {
    uint256 private _synced;
    address private _currency;
    bool private _active;
    uint256 public input;
    uint256 public output;
    bytes[] private _probes;

    function probe(bytes calldata data) external { _probes.push(data); }

    function fill(uint256 input_, uint256 output_) external { (input, output) = (input_, output_); }
    function extsload(bytes32) external pure returns (bytes32) { return bytes32(uint256(1)); }
    function unlock(bytes calldata data) external returns (bytes memory) {
        require(!_active);
        _active = true;
        for (uint256 i; i < _probes.length; ++i) {
            (bool success, bytes memory reason) = msg.sender.call(_probes[i]);
            // Only the four-byte error selector is needed for this assertion.
            // forge-lint: disable-next-line(unsafe-typecast)
            require(!success && bytes4(reason) == LockAccount.Reentrancy.selector);
        }
        bytes memory result = IUnlock(msg.sender).unlockCallback(data);
        _active = false;
        return result;
    }

    function swap(PoolKey calldata, IV4Manager.SwapParams calldata params, bytes calldata)
        external view returns (int256 delta)
    {
        require(_active && params.amountSpecified < 0);
        require(input <= uint256(int256(type(int128).max)) && output <= uint256(int256(type(int128).max)));
        // Both quantities were bounded by int128.max above.
        // forge-lint: disable-next-line(unsafe-typecast)
        int256 paid = -int256(input);
        // forge-lint: disable-next-line(unsafe-typecast)
        int256 received = int256(output);
        (int256 d0, int256 d1) = params.zeroForOne ? (paid, received) : (received, paid);
        assembly ("memory-safe") { delta := or(shl(128, d0), and(d1, sub(shl(128, 1), 1))) }
    }

    function sync(address currency) external {
        _currency = currency;
        _synced = IERC20(currency).balanceOf(address(this));
    }
    function settle() external view returns (uint256) { return IERC20(_currency).balanceOf(address(this)) - _synced; }
    function take(address currency, address to, uint256 amount) external {
        require(_active);
        require(IERC20(currency).transfer(to, amount));
    }
}

contract V4SettlementTest is Fixture {
    SettlementManager private manager;
    bytes32 private ref;

    function setUp() public override {
        super.setUp();
        manager = new SettlementManager();
        factory = new LockoutFactory(address(cash), address(registry), address(implementation),
            address(pools), address(pools), address(manager));
        factory.setToken(address(bond), BOND);
        factory.listAsset(address(a), address(feedA));
        (address first, address second) = address(cash) < address(a)
            ? (address(cash), address(a)) : (address(a), address(cash));
        PoolKey memory key = PoolKey(first, second, 500, 5, address(0));
        ref = factory.listPool(address(a), Venue.UNI_V4, abi.encode(key));
        account = LockAccount(factory.createAccount(AGENT));
        lens = new LockoutLens(factory);
        assertTrue(cash.approve(address(account), type(uint256).max));
        assertTrue(bond.approve(address(account), type(uint256).max));
        account.depositUsdg(10_000 * USD);
        a.mint(address(manager), 100 * SHARE);
        cash.mint(address(manager), 100_000 * USD);
        _seal(_rules());
    }

    function testV4LockedDuringManagerUnlock() public {
        manager.probe(abi.encodeCall(LockAccount.release, ()));
        manager.probe(abi.encodeCall(LockAccount.tripIfBreached, ()));
        manager.fill(100 * USD, SHARE);
        assertEq(account.buy(address(a), 100 * USD, SHARE, ref), SHARE);
        manager.fill(SHARE, 100 * USD);
        assertEq(account.sell(address(a), SHARE, 1, ref), 100 * USD);
    }

    function testV4ExactInputSettlementAndZeroDeltas() public {
        manager.fill(100 * USD, SHARE);
        vm.prank(AGENT);
        assertEq(account.buy(address(a), 100 * USD, SHARE, ref), SHARE);
        assertEq(cash.balanceOf(address(account)), account.trackedUsdg());
        manager.fill(0, 0);
        assertEq(account.sell(address(a), SHARE, 0, ref), 0);
        assertEq(account.trackedShares(address(a)), SHARE);
        vm.expectRevert(LockAccount.MinOutNotMet.selector);
        account.sell(address(a), SHARE, 1, ref);
        manager.fill(SHARE, 100 * USD);
        vm.prank(AGENT);
        assertEq(account.sell(address(a), SHARE, 1, ref), 100 * USD);
        assertEq(account.trackedShares(address(a)), 0);
        assertEq(a.balanceOf(address(account)), 0);
        assertEq(cash.balanceOf(address(account)), account.trackedUsdg());
    }
}
