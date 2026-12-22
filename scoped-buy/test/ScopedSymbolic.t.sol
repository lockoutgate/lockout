// SPDX-License-Identifier: MIT
pragma solidity 0.8.35;

import {Test} from "forge-std/Test.sol";
import {PoolInfo} from "lockout/src/interfaces/Markets.sol";
import {ScopedBuyDelegate as Delegate} from "../src/ScopedBuyDelegate.sol";

contract ExecutorModel {
    bool public nestedSuccess;
    bytes32 public id;

    function run(Delegate d, address account, bytes32 permission) external {
        id = permission;
        d.executeBuy(account, 1, permission, 0);
    }

    function duringBuy(address delegate) external {
        (nestedSuccess,) = delegate.call(abi.encodeCall(Delegate.executeBuy, (msg.sender, 1, id, 0)));
    }
}

contract RegistryModel {
    bool public removed;

    function delist(bool value) external {
        removed = value;
    }

    function isAccount(address) external view returns (bool) {
        return !removed;
    }

    function isListed(address stock) external pure returns (bool) {
        return stock == address(10);
    }

    function pools(bytes32 ref) external pure returns (PoolInfo memory info) {
        if (ref == bytes32(uint256(11))) {
            info.stock = address(10);
            info.pool = address(11);
        }
    }
}

/// @dev The external boundary can return anything, including zero, or revert.
contract AccountModel {
    address public owner;
    address public factory;
    address public agent;
    bool public sealed_;
    uint64 public sessionId;
    uint64 public unlockAt;
    uint256 public calls;
    uint256 public output;
    bool public reject;
    ExecutorModel public callback;

    function setCallback(ExecutorModel executor) external {
        callback = executor;
    }

    constructor(address registry) {
        factory = registry;
        owner = msg.sender;
    }

    function identity(address who, address registry) external {
        owner = who;
        factory = registry;
    }

    function setSession(address delegate, uint64 number, uint64 bell) external {
        sealed_ = number != 0;
        sessionId = number;
        agent = delegate;
        unlockAt = bell;
    }

    function result(bool fail, uint256 shares) external {
        reject = fail;
        output = shares;
    }

    function buy(address stock, uint256 amount, uint256 minimum, bytes32 ref) external returns (uint256) {
        assert(
            msg.sender == agent && stock == address(10) && amount == 5 && minimum == 3 && ref == bytes32(uint256(11))
        );
        ++calls;
        if (calls == 1 && address(callback) != address(0)) callback.duringBuy(msg.sender);
        if (reject) revert();
        return output;
    }
}

contract ScopedSymbolicTest is Test {
    Delegate private d;
    AccountModel private a;
    address private constant BOT = address(0xB07);
    address private registry;

    function setUp() public {
        vm.chainId(4663);
        vm.warp(100);
        d = new Delegate();
        registry = address(d.FACTORY());
        vm.etch(registry, type(RegistryModel).runtimeCode);
        a = new AccountModel(registry);
    }

    function _terms() private pure returns (Delegate.Terms memory t) {
        t = Delegate.Terms(BOT, 200, 5, new Delegate.Candidate[](1));
        t.candidates[0] = Delegate.Candidate(address(10), bytes32(uint256(11)), 3);
    }

    function _open() private returns (bytes32 id) {
        id = d.configureGrant(address(a), 1, 0, _terms());
        a.setSession(address(d), 1, 250);
    }

    function _execute(address who, uint64 session, bytes32 id, uint8 choice) private returns (bool ok) {
        vm.prank(who);
        (ok,) = address(d).call(abi.encodeCall(Delegate.executeBuy, (address(a), session, id, choice)));
    }

    function check_edit(address actor, uint64 session, bool active) public {
        if (active) a.setSession(address(d), 1, 250);
        // Keep equal session keys concrete on both sides of the storage lookup.
        // The other branch still passes the full range of mismatching numbers.
        bool ok;
        vm.prank(actor);
        if (session == 1) {
            (ok,) = address(d).call(abi.encodeCall(Delegate.configureGrant, (address(a), 1, 0, _terms())));
        } else {
            (ok,) = address(d).call(abi.encodeCall(Delegate.configureGrant, (address(a), session, 0, _terms())));
        }
        assert(ok == (actor == address(this) && !active && session == 1));
        assert(d.grant(address(a), 1).revision == (ok ? 1 : 0));
    }

    function check_cancel(address actor, bool active, bool exact) public {
        bytes32 id = d.configureGrant(address(a), 1, 0, _terms());
        if (active) a.setSession(address(d), 1, 250);
        vm.prank(actor);
        (bool ok,) = address(d).call(abi.encodeCall(Delegate.cancelGrant, (address(a), 1, exact ? id : ~id)));
        assert(ok == (actor == address(this) && !active && exact));
        Delegate.Grant memory g = d.grant(address(a), 1);
        assert(g.cancelled == ok && g.revision == (ok ? 2 : 1));
        a.setSession(address(d), 1, 250);
        assert(_execute(BOT, 1, id, 0) != ok);
    }

    function check_authority(address actor, uint64 session, uint8 choice, bool exact) public {
        bytes32 id = _open();
        bytes32 requested = exact ? id : ~id;
        bool ok = session == 1 ? _execute(actor, 1, requested, choice) : _execute(actor, session, requested, choice);
        assert(ok == (actor == BOT && session == 1 && choice == 0 && exact));
        assert(d.grant(address(a), 1).consumed == ok && a.calls() == (ok ? 1 : 0));
    }

    function check_account(bool member, bool ownerMatches, bool factoryMatches, bool assigned, uint64 current) public {
        bytes32 id = _open();
        a.setSession(assigned ? address(d) : address(0), current, 250);
        a.identity(ownerMatches ? address(this) : BOT, factoryMatches ? registry : BOT);
        RegistryModel(registry).delist(!member);
        bool ok = _execute(BOT, 1, id, 0);
        assert(ok == (member && ownerMatches && factoryMatches && assigned && current == 1));
        assert(a.calls() == (ok ? 1 : 0));
    }

    function check_deadlines(uint64 when, uint64 bell) public {
        bytes32 id = _open();
        a.setSession(address(d), 1, bell);
        vm.warp(when);
        bool ok = _execute(BOT, 1, id, 0);
        assert(ok == (when < 200 && when < bell));
        assert(d.grant(address(a), 1).consumed == ok);
    }

    function testConcreteOwnerAndExecutorPaths() public {
        check_edit(address(this), 1, false);
        bytes32 id = d.grant(address(a), 1).id;
        a.setSession(address(d), 1, 250);
        assert(_execute(BOT, 1, id, 0));
        assert(d.grant(address(a), 1).consumed);
    }

    function check_singleUse(bool fail, uint256 shares) public {
        bytes32 id = _open();
        a.result(fail, shares);
        bool first = _execute(BOT, 1, id, 0);
        assert(first != fail);
        Delegate.Grant memory g = d.grant(address(a), 1);
        assert(g.consumed == first && g.sharesOut == (first ? shares : 0));
        assert(a.calls() == (first ? 1 : 0));
        a.result(false, 0);
        bool second = _execute(BOT, 1, id, 0);
        assert(second == fail && !(_execute(BOT, 1, id, 0)));
        assert(d.grant(address(a), 1).consumed && a.calls() == 1);
    }

    function check_sibling(bool useSiblingId) public {
        bytes32 first = _open();
        AccountModel sibling = new AccountModel(registry);
        bytes32 other = d.configureGrant(address(sibling), 1, 0, _terms());
        sibling.setSession(address(d), 1, 250);
        vm.prank(BOT);
        (bool ok,) =
            address(d).call(abi.encodeCall(Delegate.executeBuy, (address(sibling), 1, useSiblingId ? other : first, 0)));
        assert(ok == useSiblingId && d.grant(address(sibling), 1).consumed == ok);
        assert(!d.grant(address(a), 1).consumed && a.calls() == 0);
        assert(_execute(BOT, 1, first, 0));
    }

    function check_reentryAndZero(bool zero) public {
        ExecutorModel executor = new ExecutorModel();
        Delegate.Terms memory t = _terms();
        t.executor = address(executor);
        bytes32 id = d.configureGrant(address(a), 1, 0, t);
        a.setSession(address(d), 1, 250);
        a.result(false, zero ? 0 : 7);
        a.setCallback(executor);
        executor.run(d, address(a), id);
        assert(a.calls() == 1 && !executor.nestedSuccess());
        Delegate.Grant memory g = d.grant(address(a), 1);
        assert(g.consumed && g.sharesOut == (zero ? 0 : 7));
    }
}
