// SPDX-License-Identifier: MIT
pragma solidity 0.8.35;

import {Vm} from "forge-std/Vm.sol";
import {FixtureV2} from "lockout/test/v2/FixtureV2.sol";
import {Token, Registry, PoolRegistry} from "lockout/test/utils/Fixtures.sol";
import {LockoutAccount} from "lockout/src/LockoutAccount.sol";
import {LockoutFactory} from "lockout/src/LockoutFactory.sol";
import {LockoutFactoryV2} from "lockout/src/v2/LockoutFactoryV2.sol";
import {LockoutAccountV2 as V2Account} from "lockout/src/v2/LockoutAccountV2.sol";
import {Rules} from "lockout/src/interfaces/Markets.sol";
import {ScopedBuyDelegate as Delegate} from "../src/ScopedBuyDelegate.sol";

contract ScopedBuyDelegateTest is FixtureV2 {
    Delegate private d;
    Asset private c;
    address private constant BOT = address(0xB07);
    address private constant OTHER = address(0xB08);
    address private constant OFFICIAL = 0x0d0Ec8F1FcE3b6c24dF96EaE6e321d170be90Ca2;

    function setUp() public override {
        vm.chainId(4663);
        vm.warp(1_797_864_000);
        d = new Delegate();
        assertEq(address(d.FACTORY()), OFFICIAL);
        cash = new Token(6);
        bond = new Token(18);
        registry = new Registry();
        pools = new PoolRegistry();
        address markets = address(pools);
        LockoutFactoryV2 fresh =
            new LockoutFactoryV2(address(cash), address(registry), address(new V2Account()), markets, markets, markets);
        // Place the freshly constructed factory and its Ownable slot at the fixed test address.
        vm.etch(OFFICIAL, address(fresh).code);
        vm.store(OFFICIAL, bytes32(0), vm.load(address(fresh), bytes32(0)));
        factory = LockoutFactoryV2(OFFICIAL);
        assertEq(factory.owner(), address(this));
        bond.mint(address(this), 1e27);
        factory.setToken(address(bond), BOND);
        a = _asset(true);
        b = _asset(true);
        c = _asset(true);
        a.pool.fill(100 * USD, SHARE);
        b.pool.fill(100 * USD, SHARE);
        c.pool.fill(100 * USD, SHARE);
        account = _newAccount(address(this));
    }

    function _newAccount(address who) private returns (V2Account result) {
        cash.mint(who, 10_000 * USD);
        bond.mint(who, 10 * BOND);
        vm.startPrank(who);
        result = V2Account(factory.createAccount(address(0)));
        cash.approve(address(result), 10_000 * USD);
        bond.approve(address(result), 10 * BOND);
        result.depositUsdg(10_000 * USD);
        vm.stopPrank();
    }

    function _terms(uint256 count) private view returns (Delegate.Terms memory t) {
        t = Delegate.Terms(BOT, uint64(block.timestamp + 2 hours), 100 * USD, new Delegate.Candidate[](count));
        if (count > 0) t.candidates[0] = Delegate.Candidate(a.stock, a.ref, 1);
        if (count > 1) t.candidates[1] = Delegate.Candidate(b.stock, b.ref, 2);
        if (count > 2) t.candidates[2] = Delegate.Candidate(c.stock, c.ref, SHARE);
    }

    function _configure(uint256 count) private returns (bytes32) {
        return d.configureGrant(address(account), 1, 0, _terms(count));
    }

    function _start(uint256 count) private returns (bytes32 id) {
        id = _configure(count);
        account.setAgent(address(d));
        _seal(_rules());
    }

    function _buy(bytes32 id, uint8 choice) private returns (uint256) {
        vm.prank(BOT);
        return d.executeBuy(address(account), 1, id, choice);
    }

    function _state() private view returns (Delegate.Grant memory) {
        return d.grant(address(account), 1);
    }

    function _rejected(Delegate.Terms memory t, bytes4 expectedError) private {
        vm.expectRevert(expectedError);
        d.configureGrant(address(account), 1, 0, t);
        assertEq(_state().revision, 0);
    }

    function testInvalidExecutorAmountExpiryAndCount() public {
        address[4] memory bad = [address(0), address(account), address(this), address(d)];
        for (uint256 i; i < bad.length; ++i) {
            Delegate.Terms memory t = _terms(1);
            t.executor = bad[i];
            _rejected(t, Delegate.InvalidTerms.selector);
        }
        _rejected(_terms(0), Delegate.InvalidTerms.selector);
        _rejected(_terms(4), Delegate.InvalidTerms.selector);
        Delegate.Terms memory next = _terms(1);
        next.expiresAt = uint64(block.timestamp);
        _rejected(next, Delegate.InvalidTerms.selector);
        --next.expiresAt;
        _rejected(next, Delegate.InvalidTerms.selector);
        next = _terms(1);
        next.usdgIn = 0;
        _rejected(next, Delegate.InvalidTerms.selector);
        next.usdgIn = uint256(type(int256).max) + 1;
        _rejected(next, Delegate.InvalidTerms.selector);
    }

    function testRejectBadStockPoolMinimumAndDuplicate() public {
        Delegate.Terms memory t = _terms(3);
        t.candidates[2] = t.candidates[0];
        _rejected(t, Delegate.InvalidCandidate.selector);
        t = _terms(2);
        t.candidates[1].stock = address(0);
        _rejected(t, Delegate.InvalidCandidate.selector);
        t.candidates[1].stock = address(cash);
        _rejected(t, Delegate.InvalidCandidate.selector);
        t.candidates[1].stock = b.stock;
        t.candidates[1].poolRef = a.ref;
        _rejected(t, Delegate.InvalidCandidate.selector);
        t.candidates[1].poolRef = bytes32(uint256(1));
        _rejected(t, Delegate.InvalidCandidate.selector);
        t.candidates[1].poolRef = bytes32(0);
        _rejected(t, Delegate.InvalidCandidate.selector);
        t = _terms(3);
        t.candidates[1].minSharesOut = 0;
        _rejected(t, Delegate.InvalidCandidate.selector);
    }

    function testOnlyRegisteredV2() public {
        address m = address(pools);
        LockoutFactory v1 = new LockoutFactory(address(cash), address(registry), address(new LockoutAccount()), m, m, m);
        address legacy = v1.createAccount(address(d));
        assertTrue(v1.isAccount(legacy));
        address[4] memory rejected = [legacy, address(0), address(this), factory.accountImplementation()];
        for (uint256 i; i < rejected.length; ++i) {
            vm.expectRevert(Delegate.UnknownAccount.selector);
            d.configureGrant(rejected[i], 1, 0, _terms(1));
            vm.expectRevert(Delegate.UnknownAccount.selector);
            d.executeBuy(rejected[i], 1, bytes32(0), 0);
        }
        vm.mockCall(address(account), abi.encodeWithSignature("factory()"), abi.encode(address(v1)));
        vm.expectRevert(Delegate.UnknownAccount.selector);
        _configure(1);
        vm.clearMockedCalls();
        vm.mockCall(address(account), abi.encodeWithSignature("owner()"), abi.encode(address(0)));
        vm.expectRevert(Delegate.UnknownAccount.selector);
        _configure(1);
    }

    function testRejectWrongChainThroughAllEntryPoints() public {
        bytes32 id = _configure(1);
        vm.chainId(1);
        vm.expectRevert(Delegate.WrongChain.selector);
        d.configureGrant(address(account), 1, 1, _terms(2));
        vm.expectRevert(Delegate.WrongChain.selector);
        d.cancelGrant(address(account), 1, id);
        vm.expectRevert(Delegate.WrongChain.selector);
        d.grant(address(account), 1);
        vm.expectRevert(Delegate.WrongChain.selector);
        _buy(id, 0);
    }

    function testOnlyOwnerBeforeSealAndIntendedSession() public {
        vm.expectRevert(Delegate.NotOwner.selector);
        vm.prank(BOT);
        _configure(1);
        vm.expectRevert(Delegate.WrongSession.selector);
        d.configureGrant(address(account), 2, 0, _terms(1));
        vm.expectRevert(Delegate.WrongSession.selector);
        d.configureGrant(address(account), 0, 0, _terms(1));
        bytes32 id = _configure(1);
        vm.expectRevert(Delegate.WrongSession.selector);
        _buy(id, 0);
        vm.expectRevert(Delegate.NotOwner.selector);
        vm.prank(OTHER);
        d.cancelGrant(address(account), 1, id);
        vm.expectRevert(Delegate.WrongSession.selector);
        d.cancelGrant(address(account), 2, id);
        _seal(_rules());
        vm.expectRevert(Delegate.WrongAgent.selector);
        _buy(id, 0);
        vm.expectRevert(Delegate.WrongSession.selector);
        d.cancelGrant(address(account), 1, id);
        vm.expectRevert(Delegate.WrongSession.selector);
        d.configureGrant(address(account), 1, 1, _terms(3));
        vm.expectRevert(Delegate.WrongSession.selector);
        d.configureGrant(address(account), 2, 0, _terms(3));
        _release();
        vm.expectRevert(Delegate.WrongSession.selector);
        d.configureGrant(address(account), 1, 1, _terms(3));
        vm.expectRevert(Delegate.WrongSession.selector);
        d.cancelGrant(address(account), 1, id);
        assertEq(_state().id, id);
    }

    function testCancellationReplacementAndDelayedRequests() public {
        bytes32 first = _configure(3);
        vm.expectEmit(true, true, true, true, address(d));
        emit Delegate.GrantCancelled(address(account), 1, address(this), first, 2);
        d.cancelGrant(address(account), 1, first);
        assertTrue(_state().cancelled);
        vm.expectRevert(Delegate.StaleGrant.selector);
        d.cancelGrant(address(account), 1, first);
        vm.expectRevert(Delegate.StaleGrant.selector);
        d.configureGrant(address(account), 1, 1, _terms(1));
        bytes32 second = d.configureGrant(address(account), 1, 2, _terms(3));
        assertTrue(first != second);
        Delegate.Terms memory t = _terms(1);
        t.executor = OTHER;
        bytes32 last = d.configureGrant(address(account), 1, 3, t);
        assertFalse(_state().cancelled);
        assertEq(_state().terms.candidates.length, 1);
        vm.expectRevert(Delegate.StaleGrant.selector);
        d.cancelGrant(address(account), 1, second);
        account.setAgent(address(d));
        _seal(_rules());
        vm.expectRevert(Delegate.StaleGrant.selector);
        _buy(first, 0);
        vm.expectRevert(Delegate.WrongExecutor.selector);
        _buy(last, 0);
        vm.prank(OTHER);
        assertEq(d.executeBuy(address(account), 1, last, 0), SHARE);
    }

    function testRegistrationIsSeparateFromGrant() public {
        bytes32 id = _configure(1);
        account.setAgent(address(d));
        account.setAgent(address(0));
        assertEq(_state().id, id);
        assertFalse(_state().cancelled);
        account.setAgent(address(d));
        d.cancelGrant(address(account), 1, id);
        assertEq(account.agent(), address(d));
        _seal(_rules());
        vm.expectRevert(Delegate.StaleGrant.selector);
        _buy(id, 0);
        _release();
        _seal(_rules());
        assertEq(account.agent(), address(d));
        vm.expectRevert(Delegate.WrongSession.selector);
        _buy(id, 0);
        vm.expectRevert(Delegate.StaleGrant.selector);
        vm.prank(BOT);
        d.executeBuy(address(account), 2, id, 0);
    }

    function testSameOwnerAndOtherOwnersAreIsolatedEvenWithSharedBot() public {
        V2Account second = _newAccount(address(this));
        V2Account third = _newAccount(OTHER);
        bytes32 id = _start(1);
        Delegate.Terms memory t = _terms(1);
        bytes32 sibling = d.configureGrant(address(second), 1, 0, t);
        second.setAgent(address(d));
        second.seal(_rules(), uint64(block.timestamp + 1 hours), BOND);
        vm.expectRevert(Delegate.NotOwner.selector);
        d.configureGrant(address(third), 1, 0, t);
        vm.startPrank(OTHER);
        bytes32 separate = d.configureGrant(address(third), 1, 0, t);
        third.setAgent(address(d));
        third.seal(_rules(), uint64(block.timestamp + 1 hours), BOND);
        vm.stopPrank();
        vm.startPrank(BOT);
        vm.expectRevert(Delegate.StaleGrant.selector);
        d.executeBuy(address(second), 1, id, 0);
        vm.expectRevert(Delegate.StaleGrant.selector);
        d.executeBuy(address(third), 1, sibling, 0);
        assertEq(d.executeBuy(address(third), 1, separate, 0), SHARE);
        assertEq(d.executeBuy(address(second), 1, sibling, 0), SHARE);
        vm.stopPrank();
        assertFalse(_state().consumed);
        assertEq(_buy(id, 0), SHARE);
    }

    function testUnusedGrantExpiresAcrossReleaseAndNextSession() public {
        bytes32 first = _start(2);
        _release();
        assertEq(account.agent(), address(d));
        bytes32 second = d.configureGrant(address(account), 2, 0, _terms(2));
        _seal(_rules());
        vm.expectRevert(Delegate.WrongSession.selector);
        _buy(first, 0);
        vm.startPrank(BOT);
        vm.expectRevert(Delegate.StaleGrant.selector);
        d.executeBuy(address(account), 2, first, 0);
        assertEq(d.executeBuy(address(account), 2, second, 1), SHARE);
        vm.stopPrank();
        assertFalse(_state().consumed);
        assertTrue(d.grant(address(account), 2).consumed);
    }

    function testFuzzCandidateSelectionAndCompetition(uint8 size, uint8 pick, uint8 competitor) public {
        uint8 n = 1 + size % 3;
        uint8 choice = pick % n;
        Delegate.Terms memory t = _terms(n);
        bytes32 key = keccak256(abi.encode(uint256(4663), factory, address(this), account, uint64(1)));
        bytes32 expected = keccak256(abi.encode(d, key, uint64(1), t));
        vm.expectEmit(true, true, true, true, address(d));
        emit Delegate.GrantConfigured(address(account), 1, address(this), expected, 1, t);
        bytes32 id = _start(n);
        assertEq(id, expected);
        vm.expectRevert(Delegate.InvalidCandidate.selector);
        _buy(id, n);
        vm.expectRevert(Delegate.WrongExecutor.selector);
        d.executeBuy(address(account), 1, id, choice);
        vm.expectEmit(true, true, true, true, address(d));
        emit Delegate.GrantConsumed(address(account), 1, BOT, id, choice, SHARE);
        assertEq(_buy(id, choice), SHARE);
        Delegate.Grant memory g = _state();
        assertTrue(g.consumed);
        assertEq(g.sharesOut, SHARE);
        assertEq(g.choice, choice);
        assertEq(abi.encode(g.terms), abi.encode(t));
        assertEq(account.trackedShares(t.candidates[choice].stock), SHARE);
        vm.expectRevert(Delegate.AlreadyConsumed.selector);
        _buy(id, competitor % n);
        assertEq(account.sessionTradeCount(), 1);
    }

    function testAtExpiry() public {
        Delegate.Terms memory t = _terms(1);
        t.expiresAt = uint64(block.timestamp + 30);
        bytes32 id = d.configureGrant(address(account), 1, 0, t);
        account.setAgent(address(d));
        _seal(_rules());
        vm.warp(t.expiresAt);
        vm.expectRevert(Delegate.Expired.selector);
        _buy(id, 0);
        assertFalse(_state().consumed);
    }

    function testBeforeExpiry() public {
        Delegate.Terms memory t = _terms(1);
        t.expiresAt = uint64(block.timestamp + 30);
        bytes32 id = d.configureGrant(address(account), 1, 0, t);
        account.setAgent(address(d));
        _seal(_rules());
        vm.warp(t.expiresAt - 1);
        assertEq(_buy(id, 0), SHARE);
    }

    function testBellAndOwnerRefund() public {
        bytes32 id = _start(1);
        vm.warp(account.unlockAt());
        vm.expectRevert(Delegate.Expired.selector);
        _buy(id, 0);
        uint256 beforeBalance = bond.balanceOf(address(this));
        vm.prank(OTHER);
        account.release();
        assertEq(bond.balanceOf(address(this)), beforeBalance + BOND);
        assertFalse(_state().consumed);
    }

    function testBeforeBell() public {
        bytes32 id = _start(1);
        vm.warp(account.unlockAt() - 1);
        assertEq(_buy(id, 0), SHARE);
    }

    function testSealedRevocationAndOwnerEmergencyBurn() public {
        bytes32 id = _start(1);
        account.setAgent(address(0));
        vm.expectRevert(Delegate.WrongAgent.selector);
        _buy(id, 0);
        vm.expectRevert(V2Account.CannotLoosenWhileSealed.selector);
        account.setAgent(address(d));
        vm.expectRevert(V2Account.CannotLoosenWhileSealed.selector);
        account.setAgent(BOT);
        assertFalse(_state().consumed);
        uint256 supply = bond.totalSupply();
        account.emergencyWithdraw(address(cash), USD);
        assertEq(bond.totalSupply(), supply - BOND);
        assertTrue(account.sessionBroken() && account.halted());
        assertEq(cash.balanceOf(address(this)), USD);
        vm.expectRevert(V2Account.AccountHalted.selector);
        account.buy(a.stock, 100 * USD, 1, a.ref);
    }

    function testOwnerBurnLeavesAgentUnableToBuy() public {
        bytes32 id = _start(1);
        account.emergencyWithdraw(address(cash), USD);
        vm.expectRevert(V2Account.AccountHalted.selector);
        _buy(id, 0);
        assertFalse(_state().consumed);
    }

    function testOwnerFirstPartialFillAndOwnerSale() public {
        bytes32 id = _start(3);
        _buyOne(a);
        vm.startPrank(BOT);
        vm.expectRevert(V2Account.NotAuthorized.selector);
        account.buy(a.stock, 100 * USD, 1, a.ref);
        vm.expectRevert(V2Account.NotAuthorized.selector);
        account.sell(a.stock, SHARE, 1, a.ref);
        vm.stopPrank();
        b.pool.fill(40 * USD, 4e17);
        vm.expectEmit(true, true, true, true, address(account));
        emit V2Account.BuyExecuted(1, address(d), b.stock, 40 * USD, 4e17, b.ref);
        assertEq(_buy(id, 1), 4e17);
        assertEq(account.trackedUsdg(), 9_860 * USD);
        assertEq(account.sessionTradeCount(), 2);
        assertEq(account.trackedShares(b.stock), 4e17);
        vm.expectRevert(Delegate.AlreadyConsumed.selector);
        _buy(id, 0);
        b.pool.fill(4e17, 40 * USD);
        assertEq(account.sell(b.stock, 4e17, 40 * USD, b.ref), 40 * USD);
        assertEq(account.trackedShares(b.stock), 0);
        assertEq(cash.balanceOf(address(d)), 0);
        assertEq(Token(b.stock).balanceOf(address(d)), 0);
        assertEq(bond.balanceOf(address(d)), 0);
        assertEq(cash.allowance(address(account), address(d)), 0);
    }

    function testOwnerFirstOpenCostAndTighteningGates() public {
        bytes32 id = _start(2);
        _buyOne(a);
        Rules memory next = _rules();
        next.maxOpenCostBasisUsdg = 150 * USD;
        account.tighten(next);
        vm.expectRevert(V2Account.OverOpenCostCap.selector);
        _buy(id, 1);
        next.maxPerTradeUsdg = 50 * USD;
        account.tighten(next);
        vm.expectRevert(V2Account.OverPerTradeCap.selector);
        _buy(id, 1);
        account.manualHalt();
        vm.expectRevert(V2Account.AccountHalted.selector);
        _buy(id, 0);
        assertFalse(_state().consumed);
    }

    function testRevertRollsBackConsumptionAndChoice() public {
        bytes32 id = _start(3);
        c.pool.fill(50 * USD, 5e17);
        vm.expectRevert(V2Account.MinOutNotMet.selector);
        _buy(id, 2);
        assertFalse(_state().consumed);
        assertEq(_state().choice, 0);
        assertEq(account.trackedUsdg(), 10_000 * USD);
        assertEq(account.trackedShares(c.stock), 0);
        assertEq(account.sessionTradeCount(), 0);
        assertEq(_buy(id, 1), SHARE);
        assertEq(_state().choice, 1);
    }

    function testGate05ReturnsZeroAndKeepsHalt() public {
        bytes32 id = _start(2);
        _buyOne(a);
        a.feed.set(50e8, block.timestamp, false);
        vm.recordLogs();
        assertEq(_buy(id, 1), 0);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(logs.length, 2);
        assertEq(logs[0].emitter, address(account));
        assertEq(logs[0].topics[0], V2Account.LockoutTriggered.selector);
        assertEq(uint256(logs[0].topics[2]), 2);
        assertEq(logs[1].emitter, address(d));
        assertEq(logs[1].topics[0], Delegate.GrantConsumed.selector);
        assertEq(logs[1].data, abi.encode(id, uint8(1), uint256(0)));
        assertTrue(_state().consumed && account.halted());
        assertEq(_state().sharesOut, 0);
        assertEq(account.sessionTradeCount(), 1);
        assertEq(account.trackedShares(b.stock), 0);
        assertEq(account.trackedUsdg(), 9_900 * USD);
        a.feed.set(100e8, block.timestamp, false);
        vm.expectRevert(Delegate.AlreadyConsumed.selector);
        _buy(id, 0);
        vm.expectRevert(V2Account.AccountHalted.selector);
        account.buy(b.stock, 100 * USD, 1, b.ref);
    }

    function testPositiveFillThenMaxTradesHalt() public {
        bytes32 id = _configure(3);
        account.setAgent(address(d));
        Rules memory r = _rules();
        r.maxTradesPerSession = 1;
        _seal(r);
        vm.expectEmit(true, true, true, true, address(account));
        emit V2Account.BuyExecuted(1, address(d), c.stock, 100 * USD, SHARE, c.ref);
        vm.expectEmit(true, true, true, true, address(account));
        emit V2Account.LockoutTriggered(1, 4, 0, 0);
        assertEq(_buy(id, 2), SHARE);
        assertTrue(account.halted() && _state().consumed);
        assertEq(_state().sharesOut, SHARE);
        assertEq(account.sessionTradeCount(), 1);
    }
}
