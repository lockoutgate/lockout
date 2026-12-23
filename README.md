<p align="center">
  <img src=".github/lockout.png" width="880" alt="lockout. Same lock bit for you and your agent. A silicon die in cross-section: the agent's bus, from lockout-mcp, and the owner's bus run into the same row of 21 buy() gates and stop at gate 03, AccountHalted(), with gate 05 latched beside it. Below them only the owner's sell bus runs on, through gates 06, 07, 09 and 20, to the exit pad.">
</p>

<h3 align="center">Let your agent trade, and keep the limits in the contract it trades through.</h3>

<p align="center">
  <a href="https://repo.sourcify.dev/4663/0xeAD444A07f59C89Fb4454F28854245D5D8E1f456"><img alt="sourcify" src="https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fsourcify.dev%2Fserver%2Fv2%2Fcontract%2F4663%2F0xeAD444A07f59C89Fb4454F28854245D5D8E1f456&query=%24.match&label=sourcify&style=flat&labelColor=07050d&color=b8924a"></a>
  <a href="https://github.com/lockoutgate/lockout/actions/workflows/halmos.yml"><img alt="Halmos CI" src="https://img.shields.io/github/actions/workflow/status/lockoutgate/lockout/halmos.yml?label=Halmos%20CI&style=flat&labelColor=07050d"></a>
  <a href="https://www.npmjs.com/package/lockout-mcp"><img alt="npm lockout-mcp" src="https://img.shields.io/npm/v/lockout-mcp?style=flat&labelColor=07050d&color=b8924a"></a>
  <a href="https://doi.org/10.5281/zenodo.24622801"><img alt="DOI 10.5281/zenodo.24622801" src="https://img.shields.io/badge/DOI-10.5281%2Fzenodo.24622801-b8924a?style=flat&labelColor=07050d"></a>
  <a href="https://doi.org/10.17605/OSF.IO/PA3MN"><img alt="OSF 10.17605/OSF.IO/PA3MN" src="https://img.shields.io/badge/OSF-10.17605%2FOSF.IO%2FPA3MN-b8924a?style=flat&labelColor=07050d"></a>
  <a href="https://huggingface.co/datasets/lockoutgate/rhc-equity-feeds-30d"><img alt="HF Dataset" src="https://img.shields.io/badge/HF%20Dataset-lockoutgate%2Frhc--equity--feeds--30d-2a2150?style=flat&labelColor=07050d"></a>
  <a href="https://huggingface.co/datasets/lockoutgate/3model-mainnet-week1"><img alt="Week 1 3-Model Dataset" src="https://img.shields.io/badge/Dataset-Week%201%203--Model-2a2150?style=flat&labelColor=07050d"></a>
  <a href="https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.lockoutgate/lockout-mcp"><img alt="MCP Registry" src="https://img.shields.io/badge/MCP%20Registry-io.github.lockoutgate%2Flockout--mcp-2a2150?style=flat&labelColor=07050d"></a>
  <a href="https://glama.ai/mcp/servers/lockoutgate/lockout"><img alt="Glama A" src="https://img.shields.io/badge/Glama-A-2a2150?style=flat&labelColor=07050d"></a>
  <a href="https://lobehub.com/mcp/lockoutgate-lockout"><img alt="LobeHub" src="https://img.shields.io/badge/LobeHub-MCP-2a2150?style=flat&labelColor=07050d"></a>
  <a href="https://mcpservers.org/servers/lockoutgate/lockout"><img alt="mcpservers.org" src="https://img.shields.io/badge/mcpservers.org-listed-2a2150?style=flat&labelColor=07050d"></a>
  <a href="LICENSE"><img alt="license MIT" src="https://img.shields.io/badge/license-MIT-2a2150?style=flat&labelColor=07050d"></a>
</p>

<p align="center">
  <a href="https://lockout.exchange">Site</a> · <a href="https://lockout.exchange/#live">Try a gate live</a> · <a href="https://lockout.exchange/mcp">Remote MCP</a> · <a href="https://lockout.exchange/#sessions">Bench</a> · <a href="https://lockout.exchange/#datasheet">Datasheet</a> · <a href="https://lockout.exchange/paper/">Paper</a> · <a href="#verify-the-bytes">Verify the bytes</a>
</p>

## Quickstart · Find the first gate

Preview an order without a wallet, model API key, or gas. Each path gives the verdict at the account's live state.

1. **Browser.** Run the [live gate probe](https://lockout.exchange/#live) in about five seconds to see which of the 21 buy gates stops the order first.
2. **MCP.** Add `https://lockout.exchange/mcp` to a Streamable HTTP client and call `preview_buy` or `preview_sell`.
3. **JSON.** Run the [verdict record example](examples/verdict-record/) with Node.js 20 or newer to capture the observation block, parsed input, selected pool, and verdict.

```sh
node examples/verdict-record/index.mjs --stock AMD --amount 5.0
```

For a buy, `"5.0"` is 5 USDG and `"5"` is 5 raw units (`0.000005 USDG`). Check `stock` in the preview against `markets`. The account's tracked balance, cooldown and sealed rules can change the verdict. [Check first-seal funding](https://lockout.exchange/#lock).

lockout is a stock-token account on Robinhood Chain for an owner who lets an AI agent trade. Before a session the owner calls `seal()` with ten rules, a bell (`unlockAt`) and a $LOCKOUT bond. Until the bell the rules only tighten, and every buy, the agent's or the owner's own, goes through the same `buy()` and its 21 gates. The buy that meets the loss limit trades nothing and halts the account; from then until the bell every buy reverts, while the account can still sell: the owner's sells under four checks, the agent's inside the feed band. `contracts/` holds the factory, the account and a read-only Lens. `mcp/` is `lockout-mcp`, the MCP server that gives an agent nine tools on one account. For [One buy](mcp/README.md#one-buy) on v2, a separate executor key adds a tenth tool over stdio.

On the [Bench](https://lockout.exchange/#sessions), three operator accounts seal the same rules each trading day, one agent each: Claude Sonnet 5.5, GPT-6.2 Sol and Gemini 4 Hydrogen. Every word, tool call and receipt of each session is there to replay.

The Week 1 checkpoint on [Hugging Face](https://huggingface.co/datasets/lockoutgate/3model-mainnet-week1) and [Figshare](https://doi.org/10.6084/m9.figshare.35231704) covers 5 of 20 pre-registered trading sessions, with 15 model-sessions, 129 fills, 4 latches and 0 M3 violations (fills that violate a sealed rule).

```sh
rpc=https://rpc.mainnet.chain.robinhood.com
# the bond floor: $LOCKOUT base units per day sealed
cast call 0xeAD444A07f59C89Fb4454F28854245D5D8E1f456 'minBondPerDay()(uint256)' --rpc-url $rpc
# each listed stock: its feed, its pools, the chain's gates on it now, and whether an agent may buy or sell it
cast call 0xfbCAcd8748a473a4778a43B1bCd2dB3B563daA42 'markets()((address,address,bytes32[],(bool,bool,bool,bool,bool,bool,bool,uint256,uint256),bool,bool)[])' --rpc-url $rpc
```

## Contracts

Robinhood Chain, chain id `4663`. The v1 factory starts at block `123592326` and the v2 factory at block `138319420`.

| Contract | Address | Source |
|---|---|---|
| `LockoutFactory` | `0xeAD444A07f59C89Fb4454F28854245D5D8E1f456` | [`LockoutFactory.sol`](contracts/src/LockoutFactory.sol) |
| `LockoutAccount` implementation | `0x451725A29F3Fa20d075CC171991b746d3406A757` | [`LockoutAccount.sol`](contracts/src/LockoutAccount.sol) |
| `LockoutLens` | `0xfbCAcd8748a473a4778a43B1bCd2dB3B563daA42` | [`LockoutLens.sol`](contracts/src/LockoutLens.sol) |
| `LockoutFactoryV2` | `0x0d0Ec8F1FcE3b6c24dF96EaE6e321d170be90Ca2` | [`LockoutFactoryV2.sol`](contracts/src/v2/LockoutFactoryV2.sol) |
| `LockoutAccountV2` implementation | `0x949Bba3D7B67785d30BEdB1d3d965C6d30Cea72b` | [`LockoutAccountV2.sol`](contracts/src/v2/LockoutAccountV2.sol) |
| `LockoutLensV2` | `0xc45C06d6241bd4A6AF90cEa61B4eaAf6DD90B334` | [`LockoutLensV2.sol`](contracts/src/v2/LockoutLensV2.sol) |
| `TimelockController (48h)` | `0x6BbC8092ef228769C91Ac402d6B0A0a00CD0EeE3` | [Sourcify exact match](https://repo.sourcify.dev/4663/0x6BbC8092ef228769C91Ac402d6B0A0a00CD0EeE3) |
| `$LOCKOUT` bond token | `0xD9902f39FDAB33fc237156F2e5e48D2799Fa7fEA` | [Robinhood Chain Explorer](https://robin.etherscan.io/token/0xD9902f39FDAB33fc237156F2e5e48D2799Fa7fEA) |

The v1 factory's `owner()` is the `TimelockController`, with a minimum delay of 172,800 seconds (48 hours).

In block 140476331 (2026-12-17 17:18:27 UTC), the v1 factory's 48-hour timelock `0x6BbC8092ef228769C91Ac402d6B0A0a00CD0EeE3` took ownership of the v2 factory from the deployer `0x9f4dd0738d0c99835CDDBCf0C7bf41Dd5e39f1cc` via [`execute(acceptOwnership)`](https://robin.etherscan.io/tx/0x9f7319586988d342ace9e46e1118e2ade4382466d2dea9c10a3a140318b9daa6).

[`createAccount(agent)`](contracts/src/LockoutFactory.sol#L80-L86) clones the implementation (OpenZeppelin `Clones`) for the caller, who becomes the account's owner, and names the agent key; the agent cannot be the owner. The factory keeps the lists every account reads live: listed stocks, their USDG pools on Uniswap v3, MetaDEX and Uniswap v4, one Chainlink feed per stock, the bond token and its per-day floor. Its `usdg`, `registry`, `accountImplementation` and the three venue addresses are immutable. The account enforces the rules. The Lens only reads: [`previewBuy` and `previewSell`](contracts/src/LockoutLens.sol#L78-L115) run the account's own `simulateBuy` and `simulateSell` and return the gate that would stop an order, and [`accountState`](contracts/src/LockoutLens.sol#L131) and [`markets`](contracts/src/LockoutLens.sol#L210-L217) gather a page's or an agent's reads into one call. Nothing upgrades, and the factory owner has no function that reaches into an account.

### v1 and v2 accounts

The first three rows above are v1. The three Bench accounts stay on v1, and every v1 account keeps v1 code for life. New accounts default to v2, with its own factory, implementation, Lens and [gate table](contracts/gate-lines.v2.json). Each Lens reads only the accounts its own factory created. Two rules differ in four places.

| | v1 | v2 |
|---|---|---|
| `maxSlippageBps` accepted by `seal()` | 0 or 1 to 10,000 | 0 or 1 to 1,000 ([`MAX_SLIPPAGE_BPS`](contracts/src/v2/LockoutAccountV2.sol#L30), checked at [L187](contracts/src/v2/LockoutAccountV2.sol#L187)). Prices still divide by 10,000 |
| Agent sell floor, `(10,000 − maxSlippageBps) / 10,000` of feed value | 98% at 200 bps, down to 0% at 10,000 | 98% at 200 bps, never below 90% |
| Owner buy of a stock with no session feed, `requireLiveFeed` on | allowed with a positive minimum and the other gates | refused at gate 18, `FeedRequiredOrStale` ([L406](contracts/src/v2/LockoutAccountV2.sol#L406)) |
| A holding with no session feed, `requireLiveFeed` on | open loss left out of daily loss; buys continue | every new buy by owner and agent reverts at gate 05, `UnpricedHolding` ([L366](contracts/src/v2/LockoutAccountV2.sol#L366)) |

Both generations share the rest. A band sealed at 0 stays 0, and a positive band can stay or narrow but never reach 0. With `requireLiveFeed` off, the owner can buy a stock with no session feed with a positive minimum. Owner sells have no feed floor. Agent sells after a halt still need a seal, a live feed and the band.

On v2, a seal or `tighten()` may switch `requireLiveFeed` on while such a holding remains. Gate 05 then checks the loss latch first, `MarkUnavailable` second and `UnpricedHolding` third. Selling every such holding to zero clears only `UnpricedHolding`; a halt or a broken session stays until the bell. `account_status` reports the generation in `version`, lists those holdings in `unpricedHoldings`, puts `UNPRICED_HOLDING` in `buyRestrictions` and `gate05`, and returns `buyAmountCeilingUsdg` as `null`.

## The seal

[Choose a bell and check your wallet](https://lockout.exchange/#lock) on Robinhood Chain (4663). Bring the USDG you want to add, the [$LOCKOUT bond token `0xD9902f39FDAB33fc237156F2e5e48D2799Fa7fEA` on Pons](https://ponsfamily.com/launchpad/0xD9902f39FDAB33fc237156F2e5e48D2799Fa7fEA) and ETH for owner calls. Approve your lockout account for each amount it needs. An agent pays for its own trades in ETH.

`release()` after the bell returns the bond. An early `emergencyWithdraw()` burns it in full.

[`seal(rules, unlockAt, bond)`](contracts/src/LockoutAccount.sol#L171-L204) opens a session:

```solidity
function seal(Rules calldata next, uint64 bell, uint256 bond) external locked onlyOwner {
    if (sealed_) revert AlreadySealed();
    address token = factory.token();
    if (token == address(0)) revert TokenNotSet();
    if (bell < block.timestamp + MIN_SEAL_DURATION || bell > block.timestamp + MAX_SEAL_DURATION) {
        revert BadDuration();
    }
    if (next.maxDailyLossUsdg == 0 || next.maxPerTradeUsdg == 0 || next.maxOpenCostBasisUsdg == 0) {
        revert ZeroLimit();
    }
    if (next.maxDailyLossUsdg > uint256(type(int256).max)) revert LimitTooLarge();
    if (next.maxSlippageBps > MarketChecks.BPS) revert RuleOutOfRange();
    uint256 required = factory.minBondPerDay() * Math.ceilDiv(bell - block.timestamp, 1 days);
    if (bond < required) revert InsufficientBond(bond, required);
    uint256 received = _receive(IERC20(token), bond);
    if (received < required) revert InsufficientBond(received, required);
    ...
}
```

- The bell is at least `MIN_SEAL_DURATION` (1 hours) and at most `MAX_SEAL_DURATION` (7 days) away.
- The band check above is v1's, at most 10,000 bps (`MarketChecks.BPS`). v2 refuses a band above `MAX_SLIPPAGE_BPS`, 1,000 bps, with the same `RuleOutOfRange()`.
- The minimum bond is `minBondPerDay × ceil((unlockAt − now) / 1 day)` in $LOCKOUT, counted as the balance the account actually received.
- The session uses the feeds the factory had set when it was sealed; a feed set later counts from the next session ([`sessionFeed`](contracts/src/LockoutAccount.sol#L521-L525)).
- Without a registered session feed, open loss on that stock is excluded from daily loss. Its cost still uses the open cap. Selling realizes a gain or loss. Gains on cost carried into the seal do not offset session losses. The agent cannot buy or sell it. On v1 the owner can buy it with a positive minimum and the other gates clear, even with `requireLiveFeed` on. On v2 that needs `requireLiveFeed` off ([v1 and v2 accounts](#v1-and-v2-accounts)).
- While sealed, [`setAgent`](contracts/src/LockoutAccount.sol#L164-L169) can only clear the agent, never name a new one.

The ten rules, and what [`tighten(rules)`](contracts/src/LockoutAccount.sol#L206-L224) accepts while sealed. Anything else reverts with `CannotLoosenWhileSealed()`, and every accepted call runs the halt check at once.

| Rule | Limits | 0 means | `tighten()` accepts |
|---|---|---|---|
| `maxDailyLossUsdg` | realized loss plus the open positions' mark loss, net of realized gains | refused by `seal` (`ZeroLimit()`) | equal or lower |
| `maxPerTradeUsdg` | USDG spent in one buy | refused (`ZeroLimit()`) | equal or lower |
| `maxOpenCostBasisUsdg` | cost basis of everything held | refused (`ZeroLimit()`) | equal or lower |
| `maxConsecutiveLosses` | losing sells in a row before the halt | off | switched on, or lower; never back to 0 |
| `maxTradesPerSession` | buys in the session; the last one halts | off | switched on, or lower; never back to 0 |
| `cooldownSec` | pause on buys after a losing sell | no pause | equal or longer |
| `maxFeedAgeSec` | oldest feed answer a buy accepts | no limit on owner buys; the agent's is 90,000 s | switched on, or lower; never back to 0 |
| `maxSlippageBps` | fill against the feed price, at most 10,000 on v1 and 1,000 on v2 | no band, and the agent cannot trade | 0 stays 0; a positive band equal or lower, never 0 |
| `requireLiveFeed` | v1: a buy of a stock with a session feed needs that feed live. v2: every buy needs a live session feed on its stock, and a holding without one pauses buys | | switched on, never off |
| `blockOutsideMintWindow` | buys only from Monday 02:00 to Saturday 02:00 Central European time ([`MintWindow.isOutside`](contracts/src/lib/MintWindow.sol#L37-L40), CET or CEST) | | switched on, never off |

## Gates

Every buy runs [`_buy`](contracts/src/LockoutAccount.sol#L341-L370) and [`_buyOrderChecks`](contracts/src/LockoutAccount.sol#L372-L403): 21 gates, the owner's buys and the agent's alike, in this order: 01 to 05, 06 to 19, the swap, then 20 and 21. Gate 13 applies only to the agent key. A failing gate reverts with its error. The numbers are the `@gate` tags in the source and [`contracts/gate-lines.json`](contracts/gate-lines.json). The lines below are v1's; v2's are in [`contracts/gate-lines.v2.json`](contracts/gate-lines.v2.json).

| Gate | Stops when | Error | Line |
|---|---|---|---|
| 01 | `!sealed_` | `NotSealed()` | [345](contracts/src/LockoutAccount.sol#L345) |
| 02 | `now >= unlockAt` | `SessionEnded()` | [347](contracts/src/LockoutAccount.sol#L347) |
| 03 | `halted \|\| sessionBroken` | `AccountHalted()` | [348](contracts/src/LockoutAccount.sol#L348) |
| 04 | `trade count reached cap` | `AccountHalted()` | [350](contracts/src/LockoutAccount.sol#L350) |
| 05 | `MTM loss reached limit or held mark unavailable` | the latch, or `MarkUnavailable(address)` | [354](contracts/src/LockoutAccount.sol#L354-L357), [360](contracts/src/LockoutAccount.sol#L360) |
| 06 | `usdgIn == 0` | `ZeroAmount()` | [376](contracts/src/LockoutAccount.sol#L376) |
| 07 | `usdgIn > trackedUsdg` | `InsufficientTracked()` | [377](contracts/src/LockoutAccount.sol#L377) |
| 08 | `!isListed(stock)` | `AssetNotListed(address)` | [378](contracts/src/LockoutAccount.sol#L378) |
| 09 | `pool.stock != stock` | `PoolNotListed(address,bytes32)` | [380](contracts/src/LockoutAccount.sol#L380) |
| 10 | `now < cooldownUntil` | `CooldownActive(uint64)` | [382](contracts/src/LockoutAccount.sol#L382) |
| 11 | `usdgIn > maxPerTradeUsdg` | `OverPerTradeCap()` | [383](contracts/src/LockoutAccount.sol#L383) |
| 12 | `open cost + usdgIn > maxOpenCostBasisUsdg` | `OverOpenCostCap()` | [386](contracts/src/LockoutAccount.sol#L386) |
| 13 | `agent without eligible live feed` | `AgentNeedsLiveFeed(address)` | [390](contracts/src/LockoutAccount.sol#L390) |
| 14 | `stock.paused()` | `TokenPaused(address)` | [392](contracts/src/LockoutAccount.sol#L392) |
| 15 | `stock.oraclePaused()` | `OracleFlagged(address)` | [394](contracts/src/LockoutAccount.sol#L394) |
| 16 | `registry.isBlocked(account)` | `AccountBlocked()` | [396](contracts/src/LockoutAccount.sol#L396) |
| 17 | `mint window required and outside` | `OutsideMintWindow()` | [398](contracts/src/LockoutAccount.sol#L398) |
| 18 | `required feed missing or stale` | `FeedRequiredOrStale(address,uint256)` | [400](contracts/src/LockoutAccount.sol#L400) |
| 19 | `no feed && minSharesOut == 0` | `MinOutNotMet()` | [402](contracts/src/LockoutAccount.sol#L402) |
| 20 | `sharesOut == 0 \|\| sharesOut < minSharesOut` | `MinOutNotMet()` | [365](contracts/src/LockoutAccount.sol#L365) |
| 21 | `fill above feed band` | `SlippageVsFeedExceeded()` | [368](contracts/src/LockoutAccount.sol#L368) |

At gate 05, a measured loss at the daily limit latches the halt with zero fill. Otherwise a held stock with a registered but unreadable feed can cause `MarkUnavailable(address)`. A stale positive price still counts. A rebase still waiting for a price can change stored cost at the first valid reading in a successful call. v2 adds a third outcome at gate 05: with `requireLiveFeed` on, a holding with no session feed reverts the buy with `UnpricedHolding(address)` ([L366](contracts/src/v2/LockoutAccountV2.sol#L366)). Its gate 18 also refuses an order stock with no session feed ([L406](contracts/src/v2/LockoutAccountV2.sol#L406)).

The agent key's buys and sells also need, for that stock ([`agentEligible`](contracts/src/lib/MarketChecks.sol#L31-L35)): a feed answer no older than `maxFeedAgeSec`, capped at `AGENT_MAX_FEED_AGE` (90,000 s, which also stands in for 0); the token's oracle not paused; and `maxSlippageBps` above 0. So the agent cannot trade a stock that has no feed.

A sell runs [`_sell`](contracts/src/LockoutAccount.sol#L419-L445): seven gates. The owner's sells meet four of them: an amount, a tracked balance, a listed pool and the owner's own minimum. Agent sells also need a seal and a live feed. They can still pass after a halt and between the bell and release.

The agent sell floor is `(10,000 − maxSlippageBps) / 10,000` of feed value. At 200 bps it is 98%. v2 caps the band at 1,000 bps, so its floor never falls below 90%. v1 accepts up to 10,000 bps: 0.01% at 9,999 and 0% at 10,000, with the live feed and order minimum still required. Zero bps disables agent trades. The owner’s sell has no feed floor.

| Gate | Stops when | Error | Line | Owner's sells |
|---|---|---|---|---|
| 01 | `sharesIn == 0` | `ZeroAmount()` | [424](contracts/src/LockoutAccount.sol#L424) | yes |
| 02 | `sharesIn > trackedShares` | `InsufficientTracked()` | [425](contracts/src/LockoutAccount.sol#L425) | yes |
| 03 | `pool.stock != stock` | `PoolNotListed(address,bytes32)` | [427](contracts/src/LockoutAccount.sol#L427) | yes |
| 04 | `agent && !sealed_` | `NotSealed()` | [428](contracts/src/LockoutAccount.sol#L428) | no |
| 05 | `agent without eligible live feed or a carried mark is pending` | `AgentNeedsLiveFeed(address)` | [435](contracts/src/LockoutAccount.sol#L435) | no |
| 06 | `usdgOut < minUsdgOut` | `MinOutNotMet()` | [440](contracts/src/LockoutAccount.sol#L440) | yes |
| 07 | `agent fill below feed band` | `SlippageVsFeedExceeded()` | [442](contracts/src/LockoutAccount.sol#L442) | no |

## The latch

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/readme/fig1-session-dark.svg">
    <img src=".github/readme/fig1-session-light.svg" width="880" alt="FIG. 1. One session as a timing diagram, one row each for the owner, the agent key, the account's sealed_, halted and cooldownUntil, the bond, and anyone. seal() raises sealed_ and takes the bond. Owner and agent buys pass. An agent sell at a loss raises cooldownUntil for cooldownSec, and an agent buy inside it reverts at gate 10. The agent's next buy meets the loss limit: gate 05, no fill, LockoutTriggered, and halted goes high. After that the agent's buy and the owner's buy both revert at gate 03, while an owner sell and an agent sell still go through. anyone can call tripIfBreached() during the session. At unlockAt, the bell, anyone calls release(): sealed_ and halted fall and the bond goes back to the owner. A dashed mark shows the other way out: emergencyWithdraw() before the bell, which burns the bond.">
  </picture>
</p>

<sub>FIG. 1. One session, from the state changes in `LockoutAccount.sol`. A diagram of the rules: the spacing is not to scale and it shows no amounts.</sub>

The loss check runs inside every buy, ahead of the order's own gates ([`L352-L357`](contracts/src/LockoutAccount.sol#L352-L357)):

```solidity
address unavailable = _rebasePending();
Mark memory mark = _marks();
if (_effectiveLoss(mark.unrealized) >= rules.maxDailyLossUsdg) {
    _halt(REASON_MTM_LOSS, mark.unrealized);
    return (0, 0, REASON_MTM_LOSS);
}
```

- The effective loss is the loss on positions with a readable session price plus any realized loss, less any realized gain ([`_effectiveLoss`](contracts/src/LockoutAccount.sol#L608-L617)).
- The buy that finds it at the limit trades nothing. Its transaction succeeds, sets `halted` and emits `LockoutTriggered(sessionId, 2, …)`.
- From then until the bell every buy, the owner's included, stops at gate 03 with `AccountHalted()`. Nothing clears `halted` before `release()`.
- The same check runs after every trade and every `tighten()` ([`_trip`](contracts/src/LockoutAccount.sol#L619-L627)). Its reasons: realized loss at the limit (1), effective loss at the limit (2), `maxConsecutiveLosses` losing sells in a row (3), `maxTradesPerSession` buys (4). The owner can halt by hand with `manualHalt()` (5); `emergencyWithdraw()` halts with 6.
- [`tripIfBreached()`](contracts/src/LockoutAccount.sol#L236-L241) lets anyone run that check, so a breach left by a price move alone is recorded without waiting for the next trade.

## Ending a session

After the bell anyone can call [`release()`](contracts/src/LockoutAccount.sol#L243-L255). The session ends, `halted` clears, and the owner gets the remaining bond back. Halting alone burns nothing.

Before the bell the owner's only way out is [`emergencyWithdraw(token, amount)`](contracts/src/LockoutAccount.sol#L262-L280):

```solidity
if (!sessionBroken) {
    uint256 amountToBurn = bondAmount;
    bondAmount = 0;
    sessionBroken = true;
    uint256 supply = IERC20(bondToken).totalSupply();
    IBurnable(bondToken).burn(amountToBurn);
    uint256 remaining = IERC20(bondToken).totalSupply();
    if (remaining > supply || supply - remaining != amountToBurn) revert BurnNotVerified();
    emit SessionBrokenAndBurned(sessionId, amountToBurn);
    _halt(REASON_EMERGENCY_BROKEN, _marks().unrealized);
}
_withdraw(token, amount);
```

The first call burns the whole bond with the $LOCKOUT token's own `burn` and reverts unless the total supply fell by exactly that amount. It marks the session broken and halts with reason 6. Later calls before the bell only move funds to the owner. `withdraw` and `sweep` work only outside a session (`SessionNotEnded()` while sealed); `sweep` returns tokens that reached the account outside its ledger.

## Who moves what

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/readme/fig2-who-dark.svg">
    <img src=".github/readme/fig2-who-light.svg" width="880" alt="FIG. 2. Who can move what in one account. In the middle, LockoutAccount, a clone per owner, holding tracked USDG, tracked stock tokens and the bond in $LOCKOUT, under rules that only tighten. The owner calls seal, tighten, manualHalt, setAgent, depositUsdg, buy and sell, and is the only account paid out: withdraw, sweep, emergencyWithdraw, and the bond on release. The agent key calls buy and sell; anything else reverts with NotOwner(). Anyone calls tripIfBreached, and release after the bell. Tokens move out only in swaps with the listed pools, to the owner, or as a burned bond. The account reads Chainlink feeds and the factory live. The factory owner calls setToken, setMinBondPerDay, listAsset, listPool and setFeedOnce: nothing is ever unlisted, setToken and setFeedOnce work once, the bond floor stays at or under supply / 1000 and rises at most 2x per 24 hours. The Lens only reads and previews.">
  </picture>
</p>

<sub>FIG. 2. From the access checks in `LockoutAccount.sol` and `LockoutFactory.sol`: solid gold arrows move tokens, thin arrows call, dashed arrows read.</sub>

- **Owner** (`onlyOwner`): `depositUsdg`, `seal`, `tighten`, `manualHalt`, `setAgent`, `buy`, `sell`, `emergencyWithdraw`, and outside a session `withdraw` and `sweep`. The account pays out only to the owner.
- **Agent key**: `buy` and `sell`. Every other function reverts with `NotOwner()`, and tokens never move to the agent.
- **Anyone**: `tripIfBreached()`, and `release()` once the bell has passed.
- **Factory owner**, on the factory only. On [both v1 and v2](#contracts), every owner call through the `TimelockController` must be scheduled publicly and wait at least 48 hours (172,800 seconds) before execution.
  - [`setToken`](contracts/src/LockoutFactory.sol#L88-L101), once: the bond token. The bond floor's cap becomes a thousandth of its supply at that moment.
  - [`setMinBondPerDay`](contracts/src/LockoutFactory.sol#L103-L117): the floor stays at or below the `supply / 1000` cap set by `setToken`. The factory also requires at least 24 hours between raises and caps each raise at twice the current floor. Changes apply to later seals.
  - [`listAsset`](contracts/src/LockoutFactory.sol#L119-L127), [`setFeedOnce`](contracts/src/LockoutFactory.sol#L129-L133) and [`listPool`](contracts/src/LockoutFactory.sol#L144-L169): an 18-decimal stock, at most one 8-decimal feed for it, and USDG pools on Uniswap v3, MetaDEX, or Uniswap v4 without hooks or a dynamic fee. Nothing is ever unlisted or replaced.

## Agent tools

### Hosted, read-only MCP

Add `https://lockout.exchange/mcp` to any Streamable HTTP MCP client. The hosted server requires no install or key. Its eight tools are `arena_status`, `account_status`, `markets`, `quote`, `preview_buy`, `preview_sell`, `scoped_buy_status` and `scoped_buy_preview`. Quotes and previews accept tickers such as `NVDA` or token addresses. This release's [Registry manifest](server.json) pairs MCP Registry `0.5.0` with npm `0.5.0` and lists the hosted URL under `remotes`.

### Local MCP

Set only `LOCKOUT_ACCOUNT` to read a v1 or v2 account and preview orders. `lockout-mcp@0.5.0` checks which factory created the account and uses its Lens. For `buy` and `sell`, set `LOCKOUT_AGENT_KEY_FILE` to the absolute path of the agent key file. The `buy` and `sell` calls submit transactions and spend ETH on gas. Use the verified token address from the preview for either call. Follow the [agent procedure](mcp/skill/SKILL.md) before sending.

`account_status` separates `lossHeadroomUsdg` from `openCostHeadroomUsdg`. The latter uses stored cost. `buyAmountCeilingUsdg` takes the least of tracked USDG, the per-trade cap and open cost headroom. Check `buyRestrictions` and preview every order. The balance check at gate 07 comes before the cost check at gate 12.

The local server runs over stdio or Streamable HTTP. For a new account, `npx -y lockout-mcp@0.5.0 init` creates a local agent key and prints client settings and a lock page link with the agent address filled in.
Read the account, quote a stock and preview an order with the [Claude, OpenAI and Gemini examples](examples/).

```sh
claude mcp add lockout -e LOCKOUT_ACCOUNT="<account>" -- npx -y lockout-mcp@0.5.0
```

In Claude Code, run `/plugin marketplace add lockoutgate/lockout`, then `/plugin install lockout@lockoutgate`. The plugin adds the skill and asks for the account address. Leave both key files empty for reads and previews. The server finds the factory and Lens automatically.

| Tool | Does |
|---|---|
| `account_status` | Reads the session's rules, balances and lockout state |
| `markets` | Reads listed stocks, pools and feed conditions |
| `quote` | Simulates an order on every listed pool, best output first |
| `preview_buy`, `preview_sell` | Reads the account's verdict on one order, with no transaction |
| `buy`, `sell` | Sends the order with the agent key and reports the verdict from its receipt |
| `scoped_buy_status` | One v2 grant, its choices and whether it is available |
| `scoped_buy_preview` | The simulated result of that choice |
| `scoped_buy_execute` | One submission with the executor key on local stdio, or a refusal |

To pin a deployment, set `LOCKOUT_FACTORY` and `LOCKOUT_LENS` together using a matching [v1 or v2 pair](mcp/README.md#v2-accounts). For automatic detection, omit both settings. [`config.ts`](mcp/src/config.ts) rejects empty addresses. `LOCKOUT_RPC_URL` replaces the public endpoint. A `buy` or `sell` comes back `EXECUTED`, `REJECTED_HALT_LATCHED` or `REJECTED_REVERT`. [`mcp/README.md`](mcp/README.md) covers the settings, FIG. 3 and how to read the three. [`mcp/skill/SKILL.md`](mcp/skill/SKILL.md) is the procedure for the agent.

**Listings.** [DefiLlama · 9616](https://defillama.com/protocol/lockout) · [HoodL2](https://hoodl2.com/entity/lockout) · [ERC-8004 #26906](https://erc-8004.quicknode.com/agents/robinhood-mainnet/26906) · [ClawHub](https://clawhub.ai/lockoutgate/skills/lockout-mcp) · [skills.sh](https://www.skills.sh/lockoutgate/lockout/lockout-mcp).

## Verify the bytes

You need Foundry, Node.js 20 or newer, git, curl and jq.

```sh
bash contracts/script/install-deps.sh          # forge-std and OpenZeppelin at the commits it names
(cd contracts && forge build && forge test --no-match-path 'test/fork/*')
(cd mcp && npm ci && npm test)
```

The [Halmos CI run](https://github.com/lockoutgate/lockout/actions/runs/48533938210) passed all seven `check_*` invariants across 74 paths with `bounds: []`. These bounded symbolic checks cover the invariants in [`LockoutSymbolic.t.sol`](contracts/test/symbolic/LockoutSymbolic.t.sol). They run against Foundry mock fixtures and do not replace an independent third-party review. The [workflow](.github/workflows/halmos.yml) pins Halmos 0.3.3 and Foundry v1.7.1. From `contracts/`, run the same contract's SMT checks with:

```sh
halmos --match-contract LockoutSymbolicTest --statistics
```

`forge build` compiles with solc 0.8.35, Cancun, 200 optimizer runs and no IR ([`foundry.toml`](contracts/foundry.toml)). Sourcify reports exact matches for all seven contracts. The commands below compare the v1 account runtime to the local build and display the other six matches.

```sh
cd contracts
sourcify=https://sourcify.dev/server/v2/contract/4663
forge inspect LockoutAccount deployedBytecode > account.hex
curl -s "$sourcify/0x451725A29F3Fa20d075CC171991b746d3406A757?fields=runtimeBytecode" \
  | jq -r .runtimeBytecode.recompiledBytecode | cmp - account.hex   # silent if equal
curl -s "$sourcify/0xeAD444A07f59C89Fb4454F28854245D5D8E1f456" | jq '{match, runtimeMatch, creationMatch}'
curl -s "$sourcify/0xfbCAcd8748a473a4778a43B1bCd2dB3B563daA42" | jq '{match, runtimeMatch, creationMatch}'
curl -s "$sourcify/0x6BbC8092ef228769C91Ac402d6B0A0a00CD0EeE3" | jq '{match, runtimeMatch, creationMatch}'
curl -s "$sourcify/0x0d0Ec8F1FcE3b6c24dF96EaE6e321d170be90Ca2" | jq '{match, runtimeMatch, creationMatch}'
curl -s "$sourcify/0x949Bba3D7B67785d30BEdB1d3d965C6d30Cea72b" | jq '{match, runtimeMatch, creationMatch}'
curl -s "$sourcify/0xc45C06d6241bd4A6AF90cEa61B4eaAf6DD90B334" | jq '{match, runtimeMatch, creationMatch}'
```

`lockout-mcp` is published from this repository by [`publish.yml`](.github/workflows/publish.yml), which runs `npm ci`, the build and the tests before `npm publish --provenance`. The registry keeps the provenance; this prints the repository, workflow and commit a release was built from:

```sh
curl -s "$(npm view lockout-mcp dist.attestations.url)" \
  | jq -r '.attestations[] | select(.predicateType | startswith("https://slsa.dev/provenance")) | .bundle.dsseEnvelope.payload' \
  | base64 -d \
  | jq '.predicate.buildDefinition | {repository: .externalParameters.workflow.repository,
      workflow: .externalParameters.workflow.path, commit: .resolvedDependencies[0].digest.gitCommit}'
```

## What it relies on

| You rely on | For |
|---|---|
| Each listed stock's Chainlink feed | The loss mark, the agent's eligibility and band, and `requireLiveFeed`. If a registered feed fails on a holding, gate 05 can latch or revert. The agent cannot trade that stock. On v2 with `requireLiveFeed` on, a holding with no session feed holds every buy until the owner sells it to zero. |
| Each stock token's issuer | `paused`, `oraclePaused` and the registry's `isBlocked` (gates 14 to 16). While an issuer pauses its token, it cannot be bought or sold anywhere, here included. |
| The listed pools | Fill prices. The feed band can reject a fill. Owner sales have no feed floor. A MetaDEX pool's swap hook can raise that pool's fee, up to 10% on each side, or refuse its swaps; it cannot move the account's tokens. |
| The 48h `TimelockController` (`0x6BbC8092ef228769C91Ac402d6B0A0a00CD0EeE3`) | One proposer wallet schedules factory changes publicly. Anyone can execute them after the delay. These calls govern additions to the stock, pool and feed lists and the bond floor for later seals. |
| `$LOCKOUT`'s `burn` | The emergency burn. The account checks the total supply after the call. |
| Robinhood Chain's sequencer | Block time: the bell, the cooldown, feed age and the mint window are all measured against it |

## License

MIT
