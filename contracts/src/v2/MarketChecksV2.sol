// SPDX-License-Identifier: MIT
pragma solidity 0.8.35;

import {Rules} from "../interfaces/Markets.sol";
import {MarketChecks} from "../lib/MarketChecks.sol";

library MarketChecksV2 {
    function ownerFeedRequired(MarketChecks.Quote memory quote, Rules memory rules) internal pure returns (bool) {
        // Both a missing feed and an unreadable observation have a zero answer.
        return rules.requireLiveFeed
            && (quote.answer == 0 || (rules.maxFeedAgeSec != 0 && quote.age > rules.maxFeedAgeSec));
    }
}
