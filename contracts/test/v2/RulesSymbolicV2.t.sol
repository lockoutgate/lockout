// SPDX-License-Identifier: MIT
pragma solidity 0.8.35;

import {FixtureV2} from "./FixtureV2.sol";
import {LockoutAccountV2 as AccountV2} from "../../src/v2/LockoutAccountV2.sol";
import {Rules} from "../../src/interfaces/Markets.sol";

contract LockoutV2SymbolicTest is FixtureV2 {
    function check_sealBound(uint16 bps) public {
        Rules memory r = _rules();
        r.maxSlippageBps = bps;
        uint256 before = bond.balanceOf(address(this));
        (bool ok, bytes memory data) = address(account).call(
            abi.encodeCall(AccountV2.seal, (r, uint64(block.timestamp + 1 hours), BOND))
        );
        assert(ok == (bps <= 1_000));
        assert(account.sealed_() == ok);
        assert(account.sessionId() == (ok ? 1 : 0));
        assert(bond.balanceOf(address(this)) == before - (ok ? BOND : 0));
        if (ok) assert(account.sessionRules().maxSlippageBps == bps);
        else assert(keccak256(data) == keccak256(abi.encodeWithSelector(AccountV2.RuleOutOfRange.selector)));
    }

    function check_slippageTransitions(uint16 oldBps, uint16 nextBps) public {
        vm.assume(oldBps <= 1_000);
        Rules memory r = _rules();
        r.maxSlippageBps = oldBps;
        _seal(r);
        r.maxSlippageBps = nextBps;
        (bool ok, bytes memory data) = address(account).call(abi.encodeCall(AccountV2.tighten, (r)));
        assert(ok == (nextBps <= oldBps && (nextBps == 0) == (oldBps == 0)));
        assert(account.sessionRules().maxSlippageBps == (ok ? nextBps : oldBps));
        if (!ok) assert(keccak256(data) == keccak256(abi.encodeWithSelector(AccountV2.CannotLoosenWhileSealed.selector)));
    }

    function check_tightenCannotLoosen(Rules calldata next) public {
        Rules memory old = Rules(10 * USD, 50 * USD, 135 * USD, 3, 8, 900, 90_000, 200, true, true);
        _seal(old);
        bool allowed = next.maxDailyLossUsdg <= old.maxDailyLossUsdg && next.maxPerTradeUsdg <= old.maxPerTradeUsdg
            && next.maxOpenCostBasisUsdg <= old.maxOpenCostBasisUsdg
            && next.maxConsecutiveLosses > 0 && next.maxConsecutiveLosses <= old.maxConsecutiveLosses
            && next.maxTradesPerSession > 0 && next.maxTradesPerSession <= old.maxTradesPerSession
            && next.cooldownSec >= old.cooldownSec && next.maxFeedAgeSec > 0 && next.maxFeedAgeSec <= old.maxFeedAgeSec
            && next.maxSlippageBps > 0 && next.maxSlippageBps <= old.maxSlippageBps
            && next.requireLiveFeed && next.blockOutsideMintWindow;
        (bool ok, bytes memory data) = address(account).call(abi.encodeCall(AccountV2.tighten, (next)));
        assert(ok == allowed);
        bytes32 stored = keccak256(abi.encode(account.sessionRules()));
        if (ok) assert(stored == keccak256(abi.encode(next)));
        else {
            assert(stored == keccak256(abi.encode(old)));
            assert(keccak256(data) == keccak256(abi.encodeWithSelector(AccountV2.CannotLoosenWhileSealed.selector)));
        }
    }

    function check_markPriority(uint256 limit, bool unreadable, bool required, bool delegated) public {
        vm.assume(limit > 0 && limit <= uint256(type(int256).max));
        Rules memory r = _rules();
        r.maxDailyLossUsdg = limit;
        _seal(r);
        _buyOne(u);
        _buyOne(a);
        _buyOne(b);
        r.requireLiveFeed = required;
        account.tighten(r);
        a.feed.set(100e8, block.timestamp, unreadable);
        b.feed.set(90e8, block.timestamp, false);
        assert(!account.halted());
        if (delegated) vm.prank(AGENT);
        (bool ok, bytes memory data) = address(account).call(abi.encodeCall(AccountV2.buy, (a.stock, 100 * USD, 1, a.ref)));
        bool latch = limit <= 10 * USD;
        assert(account.halted() == latch);
        if (latch) {
            assert(ok && abi.decode(data, (uint256)) == 0);
        } else if (unreadable) {
            assert(!ok && keccak256(data) == keccak256(abi.encodeWithSelector(AccountV2.MarkUnavailable.selector, a.stock)));
        } else if (required) {
            assert(!ok && keccak256(data) == keccak256(abi.encodeWithSelector(AccountV2.UnpricedHolding.selector, u.stock)));
        } else {
            assert(ok && abi.decode(data, (uint256)) == SHARE);
        }
        bool filled = ok && !latch;
        assert(account.sessionTradeCount() == (filled ? 4 : 3));
        assert(account.trackedUsdg() == (filled ? 9_600 : 9_700) * USD);
    }
}
