// SPDX-License-Identifier: MIT
pragma solidity 0.8.35;

import {Fixture} from "../utils/Fixtures.sol";
import {LockoutAccount as LockAccount} from "../../src/LockoutAccount.sol";
import {LockoutFactory} from "../../src/LockoutFactory.sol";
import {VenueSwap} from "../../src/lib/VenueSwap.sol";
import {Rules, Venue} from "../../src/interfaces/Markets.sol";

contract PermissionsTest is Fixture {
    address private constant FACTORY_OWNER = address(0xb055);

    enum Phase { Open, Armed, Cooling, Halted, Broken, Pending, Bell, Released }
    enum Operation {
        Deposit, SetAgent, RevokeAgent, Seal, Tighten, Halt, Trip, Release, Withdraw,
        EmergencyWithdraw, Sweep, Buy, Sell, Initialize, SimulateBuy, SimulateSell,
        ExecuteSwap, V3Callback, V4Callback
    }

    function testPermissionsBeforeSeal() public { _exercise(Phase.Open); }
    function testPermissionsWhileArmed() public { _exercise(Phase.Armed); }
    function testPermissionsDuringCooldown() public { _exercise(Phase.Cooling); }
    function testPermissionsAfterHalt() public { _exercise(Phase.Halted); }
    function testPermissionsAfterEmergencyExit() public { _exercise(Phase.Broken); }
    function testPermissionsWaitingForMark() public { _exercise(Phase.Pending); }
    function testPermissionsAtBellBeforeRelease() public { _exercise(Phase.Bell); }
    function testPermissionsAfterRelease() public { _exercise(Phase.Released); }

    function testAnyoneCanSimulateOwnerOrderWithoutChangingBalances() public {
        _seal(_rules());
        poolA.fill(100 * USD, SHARE);
        uint256 cashBefore = cash.balanceOf(address(account));
        uint256 poolStockBefore = a.balanceOf(address(poolA));
        vm.prank(OUTSIDER);
        vm.expectRevert(abi.encodeWithSelector(LockAccount.BuyPreview.selector, SHARE, 100 * USD, uint8(0)));
        account.simulateBuy(address(this), address(a), 100 * USD, 1, refA);
        assertEq(cash.balanceOf(address(account)), cashBefore);
        assertEq(account.trackedUsdg(), cashBefore);
        assertEq(a.balanceOf(address(poolA)), poolStockBefore);
        assertEq(account.trackedShares(address(a)), 0);
        assertEq(account.sessionTradeCount(), 0);
        vm.prank(OUTSIDER);
        vm.expectRevert(LockAccount.NotAuthorized.selector);
        account.buy(address(a), 100 * USD, 1, refA);
    }

    function testFactoryAdministrationAndPublicAccountCreationAcrossRoles() public {
        _assignFactoryOwner();
        address[4] memory actors = [address(this), AGENT, OUTSIDER, FACTORY_OWNER];
        bytes[7] memory calls = [
            abi.encodeCall(LockoutFactory.setToken, (address(bond), BOND)),
            abi.encodeCall(LockoutFactory.setMinBondPerDay, (BOND - 1)),
            abi.encodeCall(LockoutFactory.listAsset, (address(a), address(feedA))),
            abi.encodeCall(LockoutFactory.setFeedOnce, (address(a), address(feedA))),
            abi.encodeCall(LockoutFactory.listPool, (address(a), Venue.UNI_V3, abi.encode(address(poolA)))),
            abi.encodeWithSignature("transferOwnership(address)", OUTSIDER),
            abi.encodeWithSignature("renounceOwnership()")
        ];
        bytes4[7] memory adminResults = [
            LockoutFactory.TokenAlreadySet.selector,
            bytes4(0),
            LockoutFactory.AssetAlreadyListed.selector,
            LockoutFactory.FeedAlreadySet.selector,
            LockoutFactory.PoolAlreadyListed.selector,
            bytes4(0),
            bytes4(0)
        ];

        for (uint256 role = 0; role < actors.length; ++role) {
            address actor = actors[role];
            for (uint256 i = 0; i < calls.length; ++i) {
                uint256 snapshot = vm.snapshotState();
                bytes4 expected = role == 3 ? adminResults[i] : bytes4(keccak256("OwnableUnauthorizedAccount(address)"));
                _callAs(actor, address(factory), calls[i], expected);
                assertTrue(vm.revertToStateAndDelete(snapshot));
            }
            vm.prank(actor);
            address created = factory.createAccount(address(0));
            assertTrue(factory.isAccount(created));
            assertEq(LockAccount(created).owner(), actor);
        }
    }

    function _exercise(Phase phase) private {
        _prepare(phase);
        address[4] memory actors = [address(this), AGENT, OUTSIDER, FACTORY_OWNER];
        for (uint256 role = 0; role < actors.length; ++role) {
            for (uint256 operation = 0; operation <= uint256(Operation.V4Callback); ++operation) {
                _checkOperation(phase, role, actors[role], Operation(operation));
            }
        }
    }

    function _prepare(Phase phase) private {
        _assignFactoryOwner();
        if (phase != Phase.Open) {
            Rules memory rules = _rules();
            rules.cooldownSec = 600;
            _seal(rules);
            poolA.fill(100 * USD, SHARE);
            account.buy(address(a), 100 * USD, 1, refA);
            if (phase == Phase.Cooling) {
                poolA.fill(SHARE / 2, 49 * USD);
                account.sell(address(a), SHARE / 2, 1, refA);
                assertGt(account.cooldownUntil(), block.timestamp);
            }
            if (phase == Phase.Halted) account.manualHalt();
            if (phase == Phase.Broken) account.emergencyWithdraw(address(cash), USD);
            if (phase == Phase.Pending || phase == Phase.Released) _bell();
            if (phase == Phase.Pending) {
                feedA.set(100e8, block.timestamp, true);
                _seal(rules);
                assertEq(account.pendingRebaseSession(address(a)), account.sessionId());
            }
            if (phase == Phase.Bell) vm.warp(account.unlockAt());
        }
        assertTrue(cash.transfer(address(account), USD));
    }

    function _assignFactoryOwner() private {
        factory.transferOwnership(FACTORY_OWNER);
        vm.prank(FACTORY_OWNER);
        factory.acceptOwnership();
        assertEq(account.owner(), address(this));
        assertEq(factory.owner(), FACTORY_OWNER);
    }

    function _checkOperation(Phase phase, uint256 role, address actor, Operation operation) private {
        uint256 snapshot = vm.snapshotState();
        bytes memory data = _operationData(operation, actor);
        bytes4 expected = _expected(phase, role, operation);
        _callAs(actor, address(account), data, expected);
        assertTrue(vm.revertToStateAndDelete(snapshot));
    }

    function _operationData(Operation operation, address actor) private returns (bytes memory) {
        if (operation == Operation.Deposit) return abi.encodeCall(LockAccount.depositUsdg, (USD));
        if (operation == Operation.SetAgent) return abi.encodeCall(LockAccount.setAgent, (address(0xc0de)));
        if (operation == Operation.RevokeAgent) return abi.encodeCall(LockAccount.setAgent, (address(0)));
        if (operation == Operation.Seal) {
            return abi.encodeCall(LockAccount.seal, (_rules(), uint64(block.timestamp + 1 hours), BOND));
        }
        if (operation == Operation.Tighten) return abi.encodeCall(LockAccount.tighten, (account.sessionRules()));
        if (operation == Operation.Halt) return abi.encodeCall(LockAccount.manualHalt, ());
        if (operation == Operation.Trip) return abi.encodeCall(LockAccount.tripIfBreached, ());
        if (operation == Operation.Release) return abi.encodeCall(LockAccount.release, ());
        if (operation == Operation.Withdraw) return abi.encodeCall(LockAccount.withdraw, (address(cash), USD));
        if (operation == Operation.EmergencyWithdraw) {
            return abi.encodeCall(LockAccount.emergencyWithdraw, (address(cash), USD));
        }
        if (operation == Operation.Sweep) return abi.encodeCall(LockAccount.sweep, (address(cash)));
        if (operation == Operation.Buy || operation == Operation.SimulateBuy) {
            poolA.fill(100 * USD, SHARE);
            if (operation == Operation.Buy) return abi.encodeCall(LockAccount.buy, (address(a), 100 * USD, 1, refA));
            return abi.encodeCall(LockAccount.simulateBuy, (actor, address(a), 100 * USD, 1, refA));
        }
        if (operation == Operation.Sell || operation == Operation.SimulateSell) {
            poolA.fill(SHARE / 2, 50 * USD);
            if (operation == Operation.Sell) return abi.encodeCall(LockAccount.sell, (address(a), SHARE / 2, 1, refA));
            return abi.encodeCall(LockAccount.simulateSell, (actor, address(a), SHARE / 2, 1, refA));
        }
        if (operation == Operation.Initialize) {
            return abi.encodeCall(LockAccount.initialize, (actor, address(0), address(factory)));
        }
        if (operation == Operation.ExecuteSwap) {
            return abi.encodeCall(VenueSwap.executeSwap, (factory.pools(refA), address(cash), address(a), USD));
        }
        if (operation == Operation.V3Callback) return abi.encodeCall(VenueSwap.uniswapV3SwapCallback, (0, 0, ""));
        return abi.encodeCall(VenueSwap.unlockCallback, (""));
    }

    function _expected(Phase phase, uint256 role, Operation operation) private pure returns (bytes4) {
        bool isSealed = phase != Phase.Open && phase != Phase.Released;
        bool owner = role == 0;
        bool agent = role == 1;
        if (operation == Operation.Buy || operation == Operation.SimulateBuy) {
            bytes4 errorSelector = _buyError(phase, owner || agent, isSealed);
            if (operation == Operation.Buy) return errorSelector;
            return errorSelector == bytes4(0) ? LockAccount.BuyPreview.selector : LockAccount.GateRevert.selector;
        }
        if (operation == Operation.Sell || operation == Operation.SimulateSell) {
            bytes4 errorSelector = _sellError(phase, owner, agent, isSealed);
            if (operation == Operation.Sell) return errorSelector;
            return errorSelector == bytes4(0) ? LockAccount.SellPreview.selector : LockAccount.GateRevert.selector;
        }
        if (operation == Operation.Initialize) return LockAccount.AlreadyInitialized.selector;
        if (operation >= Operation.ExecuteSwap) return VenueSwap.BadCallback.selector;
        if (operation == Operation.Trip) return isSealed ? bytes4(0) : LockAccount.NotSealed.selector;
        if (operation == Operation.Release) {
            if (!isSealed) return LockAccount.NotSealed.selector;
            return phase == Phase.Bell ? bytes4(0) : LockAccount.SessionNotEnded.selector;
        }
        if (!owner) return LockAccount.NotOwner.selector;
        if (operation == Operation.SetAgent && isSealed) return LockAccount.CannotLoosenWhileSealed.selector;
        if (operation == Operation.Seal && isSealed) return LockAccount.AlreadySealed.selector;
        if (operation == Operation.Tighten || operation == Operation.Halt || operation == Operation.EmergencyWithdraw) {
            if (!isSealed) return LockAccount.NotSealed.selector;
            if (operation == Operation.EmergencyWithdraw && phase == Phase.Bell) return LockAccount.SessionEnded.selector;
        }
        if ((operation == Operation.Withdraw || operation == Operation.Sweep) && isSealed) {
            return LockAccount.SessionNotEnded.selector;
        }
        return bytes4(0);
    }

    function _buyError(Phase phase, bool trader, bool isSealed) private pure returns (bytes4) {
        if (!trader) return LockAccount.NotAuthorized.selector;
        if (!isSealed) return LockAccount.NotSealed.selector;
        if (phase == Phase.Bell) return LockAccount.SessionEnded.selector;
        if (phase == Phase.Halted || phase == Phase.Broken) return LockAccount.AccountHalted.selector;
        if (phase == Phase.Cooling) return LockAccount.CooldownActive.selector;
        if (phase == Phase.Pending) return LockAccount.MarkUnavailable.selector;
        return bytes4(0);
    }

    function _sellError(Phase phase, bool owner, bool agent, bool isSealed) private pure returns (bytes4) {
        if (!owner && !agent) return LockAccount.NotAuthorized.selector;
        if (phase == Phase.Open) return LockAccount.InsufficientTracked.selector;
        if (agent && !isSealed) return LockAccount.NotSealed.selector;
        if (agent && phase == Phase.Pending) return LockAccount.AgentNeedsLiveFeed.selector;
        return bytes4(0);
    }

    function _callAs(address actor, address target, bytes memory data, bytes4 expected) private {
        vm.prank(actor);
        (bool success, bytes memory result) = target.call(data);
        if (expected == bytes4(0)) {
            assertTrue(success);
        } else {
            assertFalse(success);
            // Revert data begins with the four-byte error selector.
            // forge-lint: disable-next-line(unsafe-typecast)
            assertEq(bytes4(result), expected);
        }
    }
}
