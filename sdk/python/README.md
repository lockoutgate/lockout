# lockout-guard

Give a Python strategy the current limits of one lockout v2 account. The strategy can ask what would happen before a buy. A separate local executor can spend the single grant the owner set before sealing.

## Start with the balance

In Python 3.11 or later, install the package into your bot's environment.

```sh
pip install lockout-guard
```

Save the following as `balance.py`. Supply a v2 account address. The optional second argument is a local Anvil port on `127.0.0.1`. Omit it for the official Robinhood Chain HTTPS endpoint.

```python
from sys import argv
from lockout_guard import Lockout
bot = Lockout(argv[1], local_port=int(argv[2]) if len(argv) > 2 else None)
state = bot.account_state()
print(state["sealed"], state["sessionId"], state["trackedUsdg"])
```

With `ACCOUNT` and `PORT` set for a local chain that matches the official v2 contracts, run

```sh
python balance.py "$ACCOUNT" "$PORT"
```

A sealed account with 1,000 USDG gave this result.

```text
True 1 1000000000
```

The client pins each read to one block on chain 4663. It checks the v2 factory record, account, owner, agent, Lens and One buy delegate, then checks the block again. A failed read raises `LockoutError`. Stop on that error. An absent price is `None` and its feed status explains why.

## Follow one stock

`bot.markets()` lists stocks, pools, feed ages and trading flags for this account. A feed added during a seal can remain unavailable until the next session. `bot.account_state()` includes all ten rules, open positions, loss headroom and buy restrictions. The flags describe market conditions. A particular order still has to pass the account's 21 buy gates.

Append this to `balance.py` to simulate the local stock AAA. Pass a unique listed ASCII ticker. Case can vary. Whitespace, Unicode lookalikes, addresses, duplicate names and unknown stocks are refused.

```python
quote = bot.preview_buy("AAA", "100000000", "1000000000000000000")
print(quote["outcome"], quote["expectedUsdgPaid"], quote["expectedSharesOut"])
```

```text
BUY 100000000 1000000000000000000
```

| Field | Wire unit | Local reading |
|---|---|---|
| `usdgIn` and `expectedUsdgPaid` | 10⁻⁶ USDG | 100 USDG |
| `minSharesOut` and `expectedSharesOut` | 10⁻¹⁸ shares | 1 share |
| `price` | 10⁻⁸ USD per share | 100 USD per share |

Pass raw amounts and positive uint64 session IDs as decimal integer strings. Keep them out of floating point. Timestamps are Unix seconds. Set `pool_ref` to one of this stock's references or leave it at `None` to compare the listed pools. Inspect `gateIndex`, `errorName` and `holding` on a rejection. Only an ordinary preview is available for this order.

## Look up the owner's order

```python
g = bot.scoped_buy_status()
print(g["session"], g["state"], len(g["candidates"]))
```

```text
current CONFIGURED 3
```

Before sealing, the default is the next session. During a seal it is the current one. Request an earlier session with `bot.scoped_buy_status("1")`. Check `available` and `reason`. Cancellation, prior consumption, a halt, the wrong agent, expiry, the bell and release can each close the choice.

The owner fixes a common USDG input and an ordered list of up to three stocks, each with a pool and a minimum output. Review those terms. In the local session the second choice was selected with the string `"1"`.

```python
pick = (g["sessionId"], g["grantId"], "1")
plan = bot.scoped_buy_preview(*pick)
print(plan["outcome"], plan["canExecute"], plan["expectedSharesOut"])
```

```text
BUY False 1000000000000000000
```

The call uses the designated executor's address without opening any key. A simulated `REVERTED` has no expected output. A simulated `HALT_LATCHED` would spend the grant for zero shares and stop buys. Both block submission.

## Bind the five tools

Choose the adapter for your host. Install the matching optional extra in its environment. The core needs no host. The tested Hermes Agent 0.19.0 and OpenAI Agents 0.30.0 require incompatible versions of `openai`, so use separate environments for those two.

```sh
pip install "lockout-guard[langchain]"
```

| Extra | Python import | Use in the host |
|---|---|---|
| `openai` | `from lockout_guard.openai import openai_tools` | `Agent(name="Desk", tools=openai_tools(bot))` |
| `langchain` | `from lockout_guard.langchain import langchain_tools` | `langchain_tools(bot)` returns structured tools |
| `langchain` | `from lockout_guard.langchain import langgraph_node` | `graph.add_node("tools", langgraph_node(bot))` |
| `crewai` | `from lockout_guard.crewai import crewai_tools` | `crewai_tools(bot)` returns native tools |
| `hermes` | `from lockout_guard.hermes import register_hermes` | `register_hermes(bot)` registers the `lockout` toolset once |

The tools are `lockout_markets`, `lockout_account_state`, `lockout_preview_buy`, `lockout_scoped_buy_status` and `lockout_scoped_buy_preview`. Pass JSON objects with the exact field names shown in the tool schema. Supply `poolRef` and the status tool's `sessionId` even when using their `null` defaults. Read the returned JSON text and check `error` first.

With the `langchain` extra installed, append this to `balance.py` to run the same buy through a structured tool. No model is needed.

```python
import json
from lockout_guard.langchain import langchain_tools
tools = {t.name: t for t in langchain_tools(bot)}
raw = tools["lockout_preview_buy"].invoke({
    "ticker": "AAA", "usdgIn": "100000000", "minSharesOut": "1000000000000000000", "poolRef": None
})
check = json.loads(raw)
if "error" in check:
    raise RuntimeError(check["message"])
print(check["outcome"], check["canExecute"])
```

```text
BUY False
```

`agentCanBuy` and `agentCanSell` report conditions for an ordinary agent. Neither flag allows a tool to place an ordinary buy or sell.

## Cross the signing boundary only on a trusted machine

Set `LOCKOUT_EXECUTOR_KEY_FILE` explicitly to the absolute path of a separate executor key. Keep owner and ordinary agent keys elsewhere. Use a regular file you own with no symbolic links or extra hard links, mode `0400` or `0600`, with `0x` and 64 hex digits and at most one final newline. The executor pays gas in ETH.

This local client enables a sixth tool, `lockout_execute_scoped_buy`. Connecting it to a bot grants real authority within the approved terms. Review `ticket` before deliberately calling `submit` with `ticket["previewId"]`. Omit `local_port` only if you intend to use the live chain.

```python
sender = Lockout(argv[1], local_port=int(argv[2]), executor=True)
ticket = sender.scoped_buy_preview(*pick)

def submit(preview_id):
    return sender.execute_scoped_buy(preview_id)
```

The latest positive preview on this client can issue one ID. The tool takes only `previewId`. A replacement preview invalidates the old one. If `canExecute` is false, check `executionBlocker`. At submission the client checks the order, key, nonce, ETH balance, gas and simulation. A difference of 10⁻¹⁸ shares in either direction stops signing. It can only send a zero-value `executeBuy` to `0xbF3E441f45BC29cf946052fD3FC574F9e1538c7b`.

## Reconcile a receipt

The state may change after the final check. The owner's minimum applies at execution. The same 100 USDG order produced these two paths on a local chain as a holding's price changed.

```text
CostRebased
  |-- BuyExecuted       1 share    1 trade
  |     GrantConsumed
  '-- LockoutTriggered  0 shares   0 trades
        GrantConsumed
```

`EXECUTED` reports the actual `sharesOut` and `usdgPaid`. A fill can stop later buys. `HALT_LATCHED` consumes the grant without a fill. `REVERTED` rolls this call back. None of the rules guarantees a sale price or caps the owner's losses. Release after the bell returns the bond. An early emergency withdrawal burns it and leaves buys stopped.

For `UNCONFIRMED` keep `txHash`. Check it with `sender.confirm_scoped_buy(result["txHash"])`, where `result` is the return value of `submit`. This reads the transaction, receipt, events and grant at inclusion. Do not send again. The hash is recorded before the single send in `.lockout-guard` beside the key file. Keep that private directory intact across processes and restarts. A local reservation blocks reuse of a grant or nonce even after a lost response or a revert.
