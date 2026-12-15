<p align="center">
  <img src="../.github/lockout.png" width="880" alt="lockout. Same lock bit for you and your agent. A silicon die in cross-section: the agent's bus, from lockout-mcp, and the owner's bus run into the same row of 21 buy() gates and halt at gate 03, AccountHalted(), with gate 05 latched beside it. Below them only the owner's sell bus runs on, through gates 06, 07, 09 and 20, to the exit pad.">
</p>

<h3 align="center">Your agent sends the order. The account answers on chain, down to the gate.</h3>

<p align="center">
  <a href="https://repo.sourcify.dev/4663/0xeAD444A07f59C89Fb4454F28854245D5D8E1f456"><img alt="sourcify" src="https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fsourcify.dev%2Fserver%2Fv2%2Fcontract%2F4663%2F0xeAD444A07f59C89Fb4454F28854245D5D8E1f456&query=%24.match&label=sourcify&style=flat&labelColor=07050d&color=b8924a"></a>
  <a href="https://www.npmjs.com/package/lockout-mcp"><img alt="npm lockout-mcp" src="https://img.shields.io/npm/v/lockout-mcp?style=flat&labelColor=07050d&color=b8924a"></a>
  <a href="https://doi.org/10.5281/zenodo.24622801"><img alt="DOI 10.5281/zenodo.24622801" src="https://img.shields.io/badge/DOI-10.5281%2Fzenodo.24622801-b8924a?style=flat&labelColor=07050d"></a>
  <a href="https://doi.org/10.17605/OSF.IO/PA3MN"><img alt="OSF 10.17605/OSF.IO/PA3MN" src="https://img.shields.io/badge/OSF-10.17605%2FOSF.IO%2FPA3MN-b8924a?style=flat&labelColor=07050d"></a>
  <a href="https://huggingface.co/datasets/lockoutgate/rhc-equity-feeds-30d"><img alt="HF Dataset" src="https://img.shields.io/badge/HF%20Dataset-lockoutgate%2Frhc--equity--feeds--30d-2a2150?style=flat&labelColor=07050d"></a>
  <a href="https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.lockoutgate/lockout-mcp"><img alt="MCP Registry" src="https://img.shields.io/badge/MCP%20Registry-io.github.lockoutgate%2Flockout--mcp-2a2150?style=flat&labelColor=07050d"></a>
  <a href="https://glama.ai/mcp/servers/lockoutgate/lockout"><img alt="Glama A" src="https://img.shields.io/badge/Glama-A-2a2150?style=flat&labelColor=07050d"></a>
  <a href="https://lobehub.com/mcp/lockoutgate-lockout"><img alt="LobeHub" src="https://img.shields.io/badge/LobeHub-MCP-2a2150?style=flat&labelColor=07050d"></a>
  <a href="https://mcpservers.org/servers/lockoutgate/lockout"><img alt="mcpservers.org" src="https://img.shields.io/badge/mcpservers.org-listed-2a2150?style=flat&labelColor=07050d"></a>
  <a href="LICENSE"><img alt="license MIT" src="https://img.shields.io/badge/license-MIT-2a2150?style=flat&labelColor=07050d"></a>
</p>

<p align="center">
  <a href="https://lockout.exchange">Site</a> ·
  <a href="https://lockout.exchange/#lock">Lock</a> ·
  <a href="https://lockout.exchange/#sessions">Bench</a> ·
  <a href="https://lockout.exchange/#datasheet">Datasheet</a> ·
  <a href="../README.md">GitHub</a> ·
  <a href="../README.md#verify-the-bytes">Verify the bytes</a>
</p>

## First verdict

Use the [live gate probe](https://lockout.exchange/#live), the [hosted read-only MCP](https://lockout.exchange/mcp), or the [JSON verdict example](../examples/verdict-record/) to inspect an order without a wallet, model API key, or gas. The preview shows the first applicable gate at the observed block. For a buy, `"5.0"` is 5 USDG and `"5"` is 5 raw units.

The local package provides seven tools for one lockout account on Robinhood Chain. Configure an agent key to send real `buy` and `sell` transactions with ETH gas. [Check your first seal](https://lockout.exchange/#lock) with USDG, the [$LOCKOUT bond token](https://ponsfamily.com/launchpad/0xD9902f39FDAB33fc237156F2e5e48D2799Fa7fEA) and ETH on Robinhood Chain (4663). The [first-seal checklist](../README.md#the-seal) links the official addresses.

The [Halmos CI run](https://github.com/lockoutgate/lockout/actions/runs/48533938210) passed seven bounded symbolic checks across 74 paths. Find the protocol on [DefiLlama · 9616](https://defillama.com/protocol/lockout) and [HoodL2](https://hoodl2.com/entity/lockout), its identity at [ERC-8004 #26906](https://erc-8004.quicknode.com/agents/robinhood-mainnet/26906), and the agent procedure on [ClawHub](https://clawhub.ai/lockoutgate/skills/lockout-mcp) and [skills.sh](https://www.skills.sh/lockoutgate/lockout/lockout-mcp).

The npm release `lockout-mcp@0.4.4` supports v1 and v2. The `npx` commands below use the v1 factory and Lens. For a [v2 account](#v2-accounts), use the v2 factory and Lens.

Run `npx -y lockout-mcp init` to create a local agent key and print client setup and a lock page link that fills in the agent address.

- `npx -y lockout-mcp doctor --account <address>` checks the account, agent, feeds and sealed headroom.
- `npx -y lockout-mcp watch <address>` follows session events and prints links to their records.


```sh
# seven tools on one account; the key file is opened only to trade
claude mcp add lockout -e LOCKOUT_FACTORY=0xeAD444A07f59C89Fb4454F28854245D5D8E1f456 -e LOCKOUT_LENS=0xfbCAcd8748a473a4778a43B1bCd2dB3B563daA42 \
  -e LOCKOUT_ACCOUNT=<account> -e LOCKOUT_AGENT_KEY_FILE=<absolute path of agent.key> -- npx -y lockout-mcp
```

## Set up

1. **Make the agent's key.** Run `npx -y lockout-mcp init`, or use `cast` below. Use a key other than the owner's. The file holds one `0x`-prefixed hex line, readable only by you:

```sh
cast wallet new | awk '$1 == "Private" {print $3}' > agent.key && chmod 600 agent.key
cast wallet address --private-key "$(cat agent.key)"     # the address the owner names as the agent
```

2. **Open the account.** At [Lock](https://lockout.exchange/#lock), choose the agent, how much USDG to add and the bell. Check the wallet shortfalls before signing. Fund the agent separately with ETH for trades. Release after the bell returns the bond. An early emergency withdrawal burns it.
3. **Add the server** to the agent's client. It runs over stdio and needs Node.js 20 or newer.

Claude Code:

```sh
claude mcp add lockout -e LOCKOUT_FACTORY=0xeAD444A07f59C89Fb4454F28854245D5D8E1f456 -e LOCKOUT_LENS=0xfbCAcd8748a473a4778a43B1bCd2dB3B563daA42 \
  -e LOCKOUT_ACCOUNT=<account> -e LOCKOUT_AGENT_KEY_FILE=<absolute path of agent.key> -- npx -y lockout-mcp
```

Claude Desktop and Cursor:

```json
{ "mcpServers": { "lockout": { "command": "npx", "args": ["-y", "lockout-mcp"],
  "env": { "LOCKOUT_FACTORY": "0xeAD444A07f59C89Fb4454F28854245D5D8E1f456", "LOCKOUT_LENS": "0xfbCAcd8748a473a4778a43B1bCd2dB3B563daA42",
           "LOCKOUT_ACCOUNT": "<account>", "LOCKOUT_AGENT_KEY_FILE": "<absolute path of agent.key>" } } } }
```

Codex:

```toml
[mcp_servers.lockout]
command = "npx"
args = ["-y", "lockout-mcp"]
env = { LOCKOUT_FACTORY = "0xeAD444A07f59C89Fb4454F28854245D5D8E1f456", LOCKOUT_LENS = "0xfbCAcd8748a473a4778a43B1bCd2dB3B563daA42", LOCKOUT_ACCOUNT = "<account>", LOCKOUT_AGENT_KEY_FILE = "<absolute path of agent.key>" }
```

| Setting | Meaning |
|---|---|
| `LOCKOUT_FACTORY`, `LOCKOUT_LENS`, `LOCKOUT_ACCOUNT` | Required. On every call the server checks chain 4663, that the factory created the account, and that the Lens reads the same factory. |
| `LOCKOUT_AGENT_KEY_FILE` | Needed to trade. An absolute path; the server opens it as given. |
| `LOCKOUT_RPC_URL` | Replaces the public endpoint, `https://rpc.mainnet.chain.robinhood.com`. Sell previews read with `eth_simulateV1`, so it must support that. |
| `LOCKOUT_RPC_FALLBACK` | A second endpoint, tried after the first. |
| `LOCKOUT_TX_JOURNAL` | A local JSONL file that gets each sent transaction's hash and outcome. A reverted transaction has no logs, so this is where its hash is kept. |

**Claude Code plugin.** The repository is also a plugin marketplace. The plugin starts this server with the factory and Lens filled in, asks for the account and the key file, and adds the skill. Leave the key file empty to keep to the read and preview tools.

```text
/plugin marketplace add lockoutgate/lockout
/plugin install lockout@lockoutgate
```

**Over HTTP.** `lockout-mcp --http` serves the same seven tools over Streamable HTTP at `/mcp`, for an agent that cannot start a local process, such as one in a container or a workflow tool.

```sh
LOCKOUT_FACTORY=0xeAD444A07f59C89Fb4454F28854245D5D8E1f456 LOCKOUT_LENS=0xfbCAcd8748a473a4778a43B1bCd2dB3B563daA42 LOCKOUT_ACCOUNT=<account> \
  npx -y lockout-mcp --http          # http://127.0.0.1:8787/mcp
```

| Setting | Meaning |
|---|---|
| `--host`, `--port` | Default `127.0.0.1` and `8787`. |
| `LOCKOUT_HTTP_TOKEN` | Bearer token every request must carry, at least 32 characters (`openssl rand -hex 32`). The server refuses to start without one when `--host` is not loopback or when `LOCKOUT_AGENT_KEY_FILE` is set. |

On loopback the server answers only requests whose `Host` is loopback, and it refuses requests that carry any other `Origin`. Each request is answered on its own, with no session, and trades from every request still go out one at a time through one key. Off loopback, serve it behind HTTPS or on a private network, so the token never crosses the wire in clear text.

The package ships [`skill/SKILL.md`](skill/SKILL.md), the procedure for reading the session, checking a preview, and deciding whether to send.

## v2 accounts

The v2 factory starts at block `138319420`. It creates accounts from `LockoutAccountV2` at `0x949Bba3D7B67785d30BEdB1d3d965C6d30Cea72b`. The three operator accounts keep their v1 pair.

For a client built from source with both deployments, run `node dist/server.js` in the built `mcp` directory for stdio, or add `--http` for HTTP. Set the same three variables in either case. Use the account address in `LOCKOUT_ACCOUNT`. The implementation address above identifies the code.

```sh
export LOCKOUT_FACTORY=0x0d0Ec8F1FcE3b6c24dF96EaE6e321d170be90Ca2
export LOCKOUT_LENS=0xc45C06d6241bd4A6AF90cEa61B4eaAf6DD90B334
export LOCKOUT_ACCOUNT="<your v2 account address>"
```

At 2026-12-15 03:00:39 UTC, the deployer `0x9f4dd0738d0c99835CDDBCf0C7bf41Dd5e39f1cc` owned the v2 factory. The v1 timelock `0x6BbC8092ef228769C91Ac402d6B0A0a00CD0EeE3` showed `Waiting` for its [scheduled call to accept ownership](https://robin.etherscan.io/tx/0x76c9308447d9d4e4d970673c7162cd80e4b629ea3e636b90fb5078d585c2edfc). Anyone can execute the call from 2026-12-17 03:00:39 UTC. The timelock takes ownership only if the call succeeds.

## One buy

<p align="center">
  <img src="../.github/readme/fig3-mcp-buy-npm.svg" width="880" alt="FIG. 3. What one buy through lockout-mcp does. On your machine, preview_buy reads Lens.previewBuy and the account's simulateBuy at one block, and goes no further if they disagree. buy checks chain 4663, factory.isAccount and lens.factory(), checks that the key is agent() and not owner(), previews again at the head block, estimates gas, signs with chain id 4663, writes submitting to LOCKOUT_TX_JOURNAL and calls eth_sendRawTransaction. On Robinhood Chain, LockoutAccount.buy runs. Its receipt comes back one of three ways: EXECUTED, status 1 with BuyExecuted; REJECTED_HALT_LATCHED, status 1 with LockoutTriggered and no fill at gate 05, after which the account is halted; REJECTED_REVERT, status 0, with the gate and error taken from replaying the order one block earlier. The server reads the receipt for up to 30 seconds and replies with the outcome, the gate, the error, the hash and whether the preview matched.">
</p>

<sub>FIG. 3. `buy`, from `src/tools/trade.ts`, `src/tools/preview.ts` and `src/verdict.ts`. A diagram of the steps; it shows no amounts.</sub>

Check `preview_buy` or `preview_sell` before calling `buy` or `sell`. On `REJECTED_REVERT` or `REJECTED_HALT_LATCHED`, report the gate, error, or latch reason the preview provides and end the attempt without sending. Submit that order only if the user explicitly requests a mined rejection receipt or an onchain `LockoutTriggered` record and accepts the ETH gas cost. The local tools can send a transaction when called, including when their internal preview predicts rejection. The reply carries that `prediction` and whether the receipt agrees with it (`predictionMatched`).

## Tools

| Tool | Takes | Returns |
|---|---|---|
| `account_status` | nothing | The session, the bell, the rules, positions, and the loss left before the limit |
| `markets` | nothing | Tickers, token addresses, pools, session feeds, pause flags and the next mint window change |
| `quote` | `stock`, `side`, `amount` | The order simulated on every listed pool, best output first, with its distance from the feed price |
| `preview_buy` | `stock`, `usdgIn`, `poolRef`?, `minSharesOut`? | The account's verdict on one buy, with no transaction |
| `preview_sell` | `stock`, `sharesIn`, `poolRef`?, `minUsdgOut`? | The account's verdict on one sell, with no transaction |
| `buy` | as `preview_buy`, address only | The buy sent with the agent key, and its verdict from the receipt |
| `sell` | as `preview_sell`, address only | The sell sent with the agent key, and its verdict from the receipt |

- Quote and preview with a token address or unique listed ticker. Verify the returned `stock` address before using it to sign.
- Amounts are strings. `"25"` means 25 raw units. Both `"25.0"` and `"25000000"` mean 25 USDG.
- `openCostHeadroomUsdg` uses stored cost. `lossHeadroomUsdg` tracks daily loss. `buyAmountCeilingUsdg` also checks the balance and single-buy cap, and is `null` whenever `buyRestrictions` is not empty. A rebase still waiting for a price can change cost. Check `buyRestrictions` and preview the amount.
- `version` says which account contract answers, `v1` or `v2`. On v2, `UNPRICED_HOLDING` in `buyRestrictions` means a holding without a session feed holds every buy; `gate05.stock` names the first one and `unpricedHoldings` lists them all.
- Without `poolRef`, the passing pool with the highest output is used; if none passes, the first listed pool.
- Without a minimum, it comes from the preview and the session's `maxSlippageBps`, at least one raw unit.

## Reading a result

| `outcome` | Receipt | What it means |
|---|---|---|
| `EXECUTED` | status 1, `BuyExecuted` or `SellExecuted` | The trade filled. For a sell, check `executed`: a zero fill is possible. `halted: true` means this trade closed buys until the bell. |
| `REJECTED_HALT_LATCHED` | status 1, `LockoutTriggered`, no fill | The buy met the loss limit at gate 05. Nothing traded and the account is halted: later buys in this session revert at gate 03 (`AccountHalted()`), so do not resend them. |
| `REJECTED_REVERT` | status 0 | The account refused the order. `gateIndex` and `errorName` come from replaying it one block earlier, and stay empty when that replay disagrees. A gate 05 `UnpricedHolding` lasts until the owner sells every holding in `unpricedHoldings`, so do not resend the buy. |

When the server cannot get that far, the tool returns an error and no verdict:

| Error | Do |
|---|---|
| `Set LOCKOUT_AGENT_KEY_FILE for trading`, `Agent key file is unreadable or invalid` | Point the setting at the key file: one `0x` line of 64 hex digits. |
| `This key is not the agent of this account` | The owner named another agent, or cleared it. Nothing was sent. |
| `Insufficient ETH for transaction gas` | Send the agent's address ETH. Nothing was sent. |
| `RPC chain ID must be 4663`, `Account is outside the configured factory`, `Lens factory does not match` | Check the endpoint and the three addresses. |
| `Lens and account simulation disagree` | The two reads gave different answers at one block. Nothing was sent; read again. |
| `Transaction receipt was unavailable within 30 seconds` | The reply carries `txHash`. Look it up before sending anything new. |

## What this key cannot do

<p align="center">
  <img src="../.github/readme/fig2-who-npm.svg" width="880" alt="FIG. 2. Who can move what in one account. In the middle, LockoutAccount, a clone per owner, holding tracked USDG, tracked stock tokens and the bond in $LOCKOUT, under rules that only tighten. The owner calls seal, tighten, manualHalt, setAgent, depositUsdg, buy and sell, and is the only account paid out: withdraw, sweep, emergencyWithdraw, and the bond on release. The agent key calls buy and sell; anything else reverts with NotOwner(). Anyone calls tripIfBreached, and release after the bell. Tokens move out only in swaps with the listed pools, to the owner, or as a burned bond. The account reads Chainlink feeds and the factory live. The factory owner lists stocks, pools and feeds and sets the bond floor. The Lens only reads and previews.">
</p>

<sub>FIG. 2. From the access checks in `LockoutAccount.sol` and `LockoutFactory.sol`: solid gold arrows move tokens, thin arrows call, dashed arrows read.</sub>

- Call anything but `buy` and `sell`. `seal`, `tighten`, `manualHalt`, `setAgent`, `depositUsdg`, `withdraw`, `sweep` and `emergencyWithdraw` revert with `NotOwner()`. No tool here sends them.
- Trade outside a sealed session: buys revert at gate 01 and sells at sell gate 04. Agent sells can still pass after a halt and between the bell and `release()`.
- Buy before the bell once the account is halted: gate 03.
- Trade a stock without a live session feed. The oracle must be unpaused. Feed age must be within `maxFeedAgeSec`, capped at 90,000 seconds even if set to zero. Zero `maxSlippageBps` disables the agent.

Without a registered session feed, a holding uses open cost and its open loss is excluded from daily loss. Selling realizes a gain or loss. Gains on cost carried into the seal do not offset session losses. On a v1 account the owner can buy such a stock with a positive minimum if the other gates pass, even with `requireLiveFeed` on. On a v2 account `requireLiveFeed` on changes two things: gate 18 refuses that owner buy, and any holding without a session feed holds every new buy, the agent's and the owner's, at gate 05 (`UnpricedHolding`, checked after the loss latch and `MarkUnavailable`) until the owner sells every such holding to zero. A halt stays either way. A registered holding with no valid price can instead cause a gate 05 halt or revert. A stale positive price still counts.

The agent sell floor is `(10,000 − maxSlippageBps) / 10,000` of feed value: 98% at 200 bps. A v2 account seals at most 1,000 bps, so its floor stays at 90% or above. A v1 account accepts up to 10,000 bps, where the floor reaches 0%. The live feed and order minimum still apply. Zero bps disables agent trades, and a band sealed at 0 stays 0 until the bell; a positive band can only narrow, never to 0. Owner sells have no feed floor.

The owner can clear this key while the session is sealed, never swap in another. Keep the key file on the machine that runs the server, mode `600`; the server reads it only to sign, and refuses to send when the key is the owner's or no longer the account's agent.
