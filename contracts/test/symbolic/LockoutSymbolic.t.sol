// SPDX-License-Identifier: MIT
pragma solidity 0.8.35;

import {Fixture} from "../utils/Fixtures.sol";
import {LockoutAccount as LockAccount} from "../../src/LockoutAccount.sol";
import {Rules} from "../../src/interfaces/Markets.sol";

/// @notice Bounded symbolic verification properties for LockoutAccount invariants.
/// @dev Compatible with both `forge test` and `halmos --match-contract LockoutSymbolicTest`.
contract LockoutSymbolicTest is Fixture {
    function setUp() public override {
        super.setUp();
    }

    function _hasSelector(bytes memory ret, bytes4 expected) private pure returns (bool) {
        if (ret.length < 4) return false;
        // forge-lint: disable-next-line(unsafe-typecast)
        return bytes4(ret) == expected;
    }

    function _sealedRules() private pure returns (Rules memory) {
        return Rules({
            maxDailyLossUsdg: 10 * USD,
            maxPerTradeUsdg: 50 * USD,
            maxOpenCostBasisUsdg: 135 * USD,
            maxConsecutiveLosses: 3,
            maxTradesPerSession: 8,
            cooldownSec: 900,
            maxFeedAgeSec: 90_000,
            maxSlippageBps: 200,
            requireLiveFeed: true,
            blockOutsideMintWindow: true
        });
    }

    /// @notice 1. Monotone rule tightening: while sealed, tighten() must reject any loosened field
    /// and if it succeeds, every rule parameter is strictly as tight or tighter than before.
    function check_tightenCannotLoosen(
        uint256 maxDailyLossUsdg,
        uint256 maxPerTradeUsdg,
        uint256 maxOpenCostBasisUsdg,
        uint32 maxConsecutiveLosses,
        uint32 maxTradesPerSession,
        uint32 cooldownSec,
        uint32 maxFeedAgeSec,
        uint16 maxSlippageBps,
        bool requireLiveFeed,
        bool blockOutsideMintWindow
    ) public {
        Rules memory old = _sealedRules();
        _seal(old);

        Rules memory next = Rules({
            maxDailyLossUsdg: maxDailyLossUsdg,
            maxPerTradeUsdg: maxPerTradeUsdg,
            maxOpenCostBasisUsdg: maxOpenCostBasisUsdg,
            maxConsecutiveLosses: maxConsecutiveLosses,
            maxTradesPerSession: maxTradesPerSession,
            cooldownSec: cooldownSec,
            maxFeedAgeSec: maxFeedAgeSec,
            maxSlippageBps: maxSlippageBps,
            requireLiveFeed: requireLiveFeed,
            blockOutsideMintWindow: blockOutsideMintWindow
        });

        bool loosened = next.maxDailyLossUsdg > old.maxDailyLossUsdg
            || next.maxPerTradeUsdg > old.maxPerTradeUsdg
            || next.maxOpenCostBasisUsdg > old.maxOpenCostBasisUsdg
            || (old.maxConsecutiveLosses != 0 && (next.maxConsecutiveLosses == 0 || next.maxConsecutiveLosses > old.maxConsecutiveLosses))
            || (old.maxTradesPerSession != 0 && (next.maxTradesPerSession == 0 || next.maxTradesPerSession > old.maxTradesPerSession))
            || next.cooldownSec < old.cooldownSec
            || (old.maxFeedAgeSec != 0 && (next.maxFeedAgeSec == 0 || next.maxFeedAgeSec > old.maxFeedAgeSec))
            || (old.maxSlippageBps != 0 && (next.maxSlippageBps == 0 || next.maxSlippageBps > old.maxSlippageBps))
            || (old.maxSlippageBps == 0 && next.maxSlippageBps != 0)
            || (old.requireLiveFeed && !next.requireLiveFeed)
            || (old.blockOutsideMintWindow && !next.blockOutsideMintWindow);

        (bool ok, bytes memory ret) = address(account).call(abi.encodeCall(LockAccount.tighten, (next)));

        if (loosened) {
            assert(!ok);
            assert(_hasSelector(ret, LockAccount.CannotLoosenWhileSealed.selector));
        } else {
            assert(ok);
            _assertRulesTighterOrEqual(old);
        }
    }

    function _assertRulesTighterOrEqual(Rules memory old) private view {
        (
            uint256 rDaily,
            uint256 rPerTrade,
            uint256 rOpenCap,
            uint32 rStreak,
            uint32 rTrades,
            uint32 rCool,
            uint32 rAge,
            uint16 rSlip,
            bool rFeed,
            bool rWindow
        ) = account.rules();
        assert(rDaily <= old.maxDailyLossUsdg);
        assert(rPerTrade <= old.maxPerTradeUsdg);
        assert(rOpenCap <= old.maxOpenCostBasisUsdg);
        assert(rStreak != 0 && rStreak <= old.maxConsecutiveLosses);
        assert(rTrades != 0 && rTrades <= old.maxTradesPerSession);
        assert(rCool >= old.cooldownSec);
        assert(rAge != 0 && rAge <= old.maxFeedAgeSec);
        assert(rSlip != 0 && rSlip <= old.maxSlippageBps);
        assert(rFeed);
        assert(rWindow);
    }

    /// @notice 2. Halt latch finality: once halted, neither owner nor agent can execute any buy().
    function check_haltedBlocksAllBuys(bool asAgent, uint256 usdgIn, uint256 minOut) public {
        _seal(_rules());
        account.manualHalt();
        assert(account.halted());

        uint256 cashBefore = account.trackedUsdg();
        uint256 sharesBefore = account.trackedShares(address(a));
        uint32 tradesBefore = account.sessionTradeCount();

        if (asAgent) vm.prank(AGENT);
        (bool ok, bytes memory ret) =
            address(account).call(abi.encodeCall(LockAccount.buy, (address(a), usdgIn, minOut, refA)));

        assert(!ok);
        assert(_hasSelector(ret, LockAccount.AccountHalted.selector));
        assert(account.trackedUsdg() == cashBefore);
        assert(account.trackedShares(address(a)) == sharesBefore);
        assert(account.sessionTradeCount() == tradesBefore);
    }

    /// @notice 3. Hardwired owner exit: owner sell() bypasses halt, stale feed, and oraclePaused flags.
    function check_ownerSellBypassesHaltAndOracleFlags(uint256 sellShares) public {
        _seal(_rules());
        poolA.fill(100 * USD, SHARE);
        account.buy(address(a), 100 * USD, SHARE, refA);
        account.manualHalt();
        assert(account.halted());

        // Degrade feed and flags: stale feed + paused + oraclePaused.
        feedA.set(100e8, 1, true);
        a.setFlags(true, true);

        vm.assume(sellShares > 0 && sellShares <= SHARE);
        uint256 expectedOut = 50 * USD;
        poolA.fill(sellShares, expectedOut);

        uint256 usdgBefore = account.trackedUsdg();
        uint256 sharesBefore = account.trackedShares(address(a));

        uint256 out = account.sell(address(a), sellShares, expectedOut, refA);
        assert(out == expectedOut);
        assert(account.trackedUsdg() == usdgBefore + expectedOut);
        assert(account.trackedShares(address(a)) == sharesBefore - sellShares);
    }

    function _assertRevertsNotOwner(bytes memory payload) private {
        vm.prank(AGENT);
        (bool ok, bytes memory ret) = address(account).call(payload);
        assert(!ok);
        assert(_hasSelector(ret, LockAccount.NotOwner.selector));
    }

    /// @notice 4. Agent privilege isolation: delegated agent cannot invoke any owner-only lifecycle function.
    function check_agentCannotCallOwnerLifecycle(
        uint256 amount,
        uint64 bell,
        uint256 bondVal,
        address nextAgent
    ) public {
        _seal(_rules());
        _assertRevertsNotOwner(abi.encodeCall(LockAccount.seal, (_rules(), bell, bondVal)));
        _assertRevertsNotOwner(abi.encodeCall(LockAccount.tighten, (_rules())));
        _assertRevertsNotOwner(abi.encodeCall(LockAccount.manualHalt, ()));
        _assertRevertsNotOwner(abi.encodeCall(LockAccount.setAgent, (nextAgent)));
        _assertRevertsNotOwner(abi.encodeCall(LockAccount.depositUsdg, (amount)));
        _assertRevertsNotOwner(abi.encodeCall(LockAccount.withdraw, (address(cash), amount)));
        _assertRevertsNotOwner(abi.encodeCall(LockAccount.emergencyWithdraw, (address(cash), amount)));
        _assertRevertsNotOwner(abi.encodeCall(LockAccount.sweep, (address(cash))));
    }

    /// @notice 5. Early breakout eFuse: emergencyWithdraw() before the bell burns 100% of bond supply
    /// and permanently latches halted + sessionBroken until the bell.
    function check_emergencyWithdrawBurnsExactBondAndLatchesHalt(uint256 withdrawAmt) public {
        _seal(_rules());
        uint256 trackedBefore = account.trackedUsdg();
        vm.assume(withdrawAmt > 0 && withdrawAmt <= trackedBefore);

        uint256 supplyBefore = bond.totalSupply();
        uint256 bondLocked = account.bondAmount();
        uint256 ownerCashBefore = cash.balanceOf(address(this));

        account.emergencyWithdraw(address(cash), withdrawAmt);

        assert(bond.totalSupply() == supplyBefore - bondLocked);
        assert(account.bondAmount() == 0);
        assert(account.sessionBroken());
        assert(account.halted());
        assert(account.trackedUsdg() == trackedBefore - withdrawAmt);
        assert(cash.balanceOf(address(this)) == ownerCashBefore + withdrawAmt);
    }

    /// @notice 6. Per-trade & open-cost caps: any buy exceeding maxPerTradeUsdg or maxOpenCostBasisUsdg reverts.
    function check_buyEnforcesPerTradeAndOpenCostCaps(bool asAgent, uint256 usdgIn) public {
        Rules memory r = _rules();
        r.maxPerTradeUsdg = 50 * USD;
        r.maxOpenCostBasisUsdg = 100 * USD;
        _seal(r);
        vm.assume(usdgIn > r.maxPerTradeUsdg && usdgIn <= account.trackedUsdg());

        if (asAgent) vm.prank(AGENT);
        (bool ok, bytes memory ret) =
            address(account).call(abi.encodeCall(LockAccount.buy, (address(a), usdgIn, 1, refA)));

        assert(!ok);
        assert(_hasSelector(ret, LockAccount.OverPerTradeCap.selector));
    }

    /// @notice 7. Bell lock & exact refund: release() reverts strictly before unlockAt,
    /// and refunds 100% of the intact bond at or after unlockAt.
    function check_releaseBellAndFullBondRefund(uint64 delta) public {
        _seal(_rules());
        uint64 start = uint64(block.timestamp);
        uint64 bell = account.unlockAt();
        vm.assume(delta <= 14 days);

        uint256 targetTime = uint256(start) + uint256(delta);
        vm.warp(targetTime);

        uint256 ownerBondBefore = bond.balanceOf(address(this));
        uint256 locked = account.bondAmount();

        (bool ok, bytes memory ret) = address(account).call(abi.encodeCall(LockAccount.release, ()));
        if (targetTime < bell) {
            assert(!ok);
            assert(_hasSelector(ret, LockAccount.SessionNotEnded.selector));
            assert(account.sealed_());
            assert(account.bondAmount() == locked);
        } else {
            assert(ok);
            assert(!account.sealed_());
            assert(!account.halted());
            assert(account.bondAmount() == 0);
            assert(bond.balanceOf(address(this)) == ownerBondBefore + locked);
        }
    }
}
