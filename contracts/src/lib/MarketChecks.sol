// SPDX-License-Identifier: MIT
// Feed freshness intentionally compares observations with chain time.
// Non-positive signed feed answers return before conversion.
pragma solidity 0.8.35;

import {IFeed, IStock, IRegistry, Rules} from "../interfaces/Markets.sol";

library MarketChecks {
    uint256 internal constant MAX_AGENT_AGE = 90_000;
    uint256 internal constant PRICE_SCALE = 1e20;
    uint256 internal constant BPS = 10_000;

    struct Quote {
        uint256 answer;
        uint256 age;
    }

    function read(address feed) internal view returns (Quote memory quote) {
        quote.age = type(uint256).max;
        if (feed == address(0)) return quote;
        // A failed observation leaves custody and session management available.
        (bool ok, bytes memory data) = feed.staticcall{gas: 100_000}(abi.encodeCall(IFeed.latestRoundData, ()));
        if (!ok || data.length < 160) return quote;
        (, int256 answer,, uint256 updatedAt,) = abi.decode(data, (uint256, int256, uint256, uint256, uint256));
        // forge-lint: disable-next-line(block-timestamp)
        if (answer <= 0 || updatedAt == 0 || updatedAt > block.timestamp) return quote;
        // forge-lint: disable-next-line(unsafe-typecast)
        return Quote(uint256(answer), block.timestamp - updatedAt);
    }

    function agentEligible(Quote memory quote, bool flagged, Rules memory rules) internal pure returns (bool) {
        uint256 ageLimit = rules.maxFeedAgeSec;
        if (ageLimit == 0 || ageLimit > MAX_AGENT_AGE) ageLimit = MAX_AGENT_AGE;
        return !flagged && rules.maxSlippageBps != 0 && quote.answer != 0 && quote.age <= ageLimit;
    }

    function ownerFeedRequired(address feed, Quote memory quote, Rules memory rules) internal pure returns (bool) {
        return rules.requireLiveFeed && feed != address(0)
            && (quote.answer == 0 || (rules.maxFeedAgeSec != 0 && quote.age > rules.maxFeedAgeSec));
    }

    function flag(address target, bytes memory callData) internal view returns (bool ok, bool raised, bytes memory errorData) {
        bytes memory data;
        (ok, data) = target.staticcall(callData);
        if (!ok) return (false, false, data);
        if (data.length < 32) return (false, false, "");
        uint256 value = abi.decode(data, (uint256));
        return (value <= 1, value == 1, "");
    }
}
