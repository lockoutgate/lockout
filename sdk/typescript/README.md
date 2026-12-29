# lockout-sdk

Which of the owner's choices can this bot buy? Read the grant from a lockout v2 account, then simulate a choice from its designated executor. The default Node.js client has no signing authority.

## Read the order before the bell

Use Node.js 22 or later. Install the package in your project.

```sh
npm install lockout-sdk
```

Save these five lines as `grant.mjs`.

```js
import { Lockout } from 'lockout-sdk';
const [, , account, port] = process.argv;
const api = new Lockout(port === undefined ? { account } : { account, localPort: Number(port) });
const g = await api.scopedBuyStatus();
console.log(g.sessionId, g.state, g.candidates.length);
```

For a local chain, set `ACCOUNT` to its v2 account address and `PORT` to the Anvil port on `127.0.0.1`. The contracts must match the official deployment, including the delegate runtime and factory creation logs.

```sh
node grant.mjs "$ACCOUNT" "$PORT"
```

On a local chain with three approved candidates in session 1, the result was

```text
1 CONFIGURED 3
```

Omit the port argument to read Robinhood Chain through its official HTTPS endpoint. The client checks chain 4663, the v2 factory, Lens, account, owner, agent and One buy delegate at a single block. It checks the block hash again before returning.

`scopedBuyStatus()` picks the sealed session or, before sealing, the next one. Pass `{ sessionId: '1' }` to look back. Check `session`, `state` and `reason` together. A configured grant can still be waiting for a seal, expired, halted or past the bell. The earlier of `expiresAt` and `unlockAt` closes the order.

## Two questions for the same account

**Would an ordinary agent buy pass?** Get the ticker and pools from `await api.markets()`. Use a unique listed ASCII ticker, matching case-insensitively. Spaces, lookalikes, addresses and ambiguous tickers fail. Inspect the ten rules, positions and remaining headroom with `await api.accountState()`. Market flags screen the listing. Only a simulation tests a particular order.

Append this local order to `grant.mjs`. The test stock AAA traded at a feed price of 100 USD. The minimum here is one share.

```js
const quote = await api.previewBuy({
  ticker: 'AAA', usdgIn: '100000000', minSharesOut: '1000000000000000000', poolRef: null
});
console.log(quote.outcome, quote.expectedSharesOut);
```

```text
BUY 1000000000000000000
```

Amounts are unsigned integer strings. Divide USDG by 10⁶, shares by 10¹⁸ and `price` by 10⁸ for USD per share. Session IDs are positive uint64 strings. Timestamps are Unix seconds. A null pool reference compares listed pools and selects the highest passing output. A specific reference must belong to that stock. The client cross-checks the Lens and account simulation against the 21 buy gates. Inspect `gateIndex`, `errorName` and `holding` on rejection. Gate 05 can stop buys with no fill. This ordinary preview never issues an execution ID.

**What did the owner authorize?** One buy fixes the executor, common USDG amount, ordered stocks, pools, individual minimums and expiry. After checking `g.available` and reviewing `g.candidates`, select by zero-based string index. This call simulates the second candidate from the grant executor.

```js
const pick = { sessionId: g.sessionId, grantId: g.grantId, choice: '1' };
const plan = await api.scopedBuyPreview(pick);
console.log(plan.outcome, plan.canExecute, plan.expectedSharesOut);
```

```text
BUY false 1000000000000000000
```

A preview changes no balances. Read failures throw `LockoutError`. A simulated `REVERTED` has no expected quantity. `HALT_LATCHED` would consume the grant for zero shares. Neither result opens execution.

## Attach to an existing bot

Install the host you use. The core imports none of them. These adapters were exercised with AI SDK 7.1.21 and Zod 4.6.7, OpenAI Agents 0.25.0 and Zod 4.6.7, and ElizaOS Core 2.0.5 on Node.js 26. Use Node.js 24 or later for this ElizaOS version.

| Host package | Import | Attach |
|---|---|---|
| `ai` | `import { aiTools } from 'lockout-sdk/ai'` | `tools: aiTools(api)` |
| `@openai/agents` | `import { openaiTools } from 'lockout-sdk/openai'` | `tools: openaiTools(api)` |
| `@elizaos/core` | `import { elizaActions } from 'lockout-sdk/eliza'` | `for (const a of elizaActions(api)) runtime.registerAction(a)` |

The five tools are `lockout_markets`, `lockout_account_state`, `lockout_preview_buy`, `lockout_scoped_buy_status` and `lockout_scoped_buy_preview`. ElizaOS uses uppercase action names. Tool inputs require every named field, including `poolRef` and the status tool's `sessionId`. Use `null` for the defaults. Results are JSON text. Check `error` before reading an outcome.

With AI SDK installed, append this to `grant.mjs` to call a tool directly. It reads the same account without a model request.

```js
import { aiTools } from 'lockout-sdk/ai';
const status = aiTools(api).lockout_scoped_buy_status;
const text = await status.execute({ sessionId: null }, { toolCallId: 'desk', messages: [] });
const order = JSON.parse(text);
if (order.error) throw new Error(order.message);
console.log(order.available, order.candidates.map(c => c.choice).join(' '));
```

```text
true 0 1 2
```

`agentCanBuy` and `agentCanSell` describe market and account checks for an ordinary agent. They confer no authority. The SDK cannot submit an ordinary buy or sell.

## One local submission

Enabling the sixth tool grants real spending authority within the owner's terms. Only attach it to a trusted local bot. Keep the owner and ordinary agent keys out of this process. Set `LOCKOUT_EXECUTOR_KEY_FILE` to the absolute path of a separate executor file you own. Use a regular file, mode `0400` or `0600`, no links, containing `0x` and 64 hex digits with at most one final newline. The executor needs ETH for gas.

On the same local chain, use a separate client for execution. This function requires a deliberate call after you review the preview. Omitting `localPort` selects the live chain.

```js
const sender = new Lockout({ account, localPort: Number(port), executor: true });
const review = await sender.scopedBuyPreview(pick);
async function submit(previewId) {
  const result = await sender.executeScopedBuy({ previewId });
  return result.confirmed ? result : sender.confirmScopedBuy({ txHash: result.txHash });
}
```

Only a positive preview with `canExecute` issues `review.previewId`. A new One buy preview replaces it. The tool `lockout_execute_scoped_buy` accepts just that ID once on the same client. Check `executionBlocker` if there is no ID. At submission the client checks the grant, nonce, ETH balance and gas estimate. Any change in the expected shares, even one smallest unit, stops signing. The only possible send is a zero-value `executeBuy` to `0xbF3E441f45BC29cf946052fD3FC574F9e1538c7b`.

The block can change between simulation and inclusion. The contract enforces the owner's minimum. Read the actual receipt.

```text
EXECUTED       sharesOut > 0   grant consumed
HALT_LATCHED   sharesOut = 0   grant consumed
REVERTED       no fill         this call rolled back
UNCONFIRMED    unknown         keep txHash
```

A fill can itself stop later buys. The loss rule cannot guarantee a sale price or cap losses. The owner can recover the bond at release after the bell. An early emergency withdrawal burns the bond and keeps buys stopped.

The client records the local hash before its single send in `.lockout-guard` beside the key file. Keep that private directory with the key. Processes sharing it reserve the grant and nonce across restarts. A lost response, interrupted send or conflicting receipt is a reason to check the hash, never to resubmit. Use `confirmScopedBuy({ txHash })` on a client bound to the same account and executor. It only reads. A revert leaves the attempt recorded even when the grant remains unused.
