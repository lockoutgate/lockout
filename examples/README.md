# Agent examples

## Order verdict record (no wallet, no API key, no gas)

See which rule stops an order first. Run the [live browser probe](https://lockout.exchange/#live) in about five seconds, or connect a Streamable HTTP client to the [hosted read-only MCP](https://lockout.exchange/mcp) and call `preview_buy` or `preview_sell`.

With Node.js 20 or newer, run the [JSON verdict example](verdict-record/) from the repository root to capture the token address, parsed input, selected pool, limits and verdict. The account and verdict each carry their own block. Replay it with another amount to compare the first failed gate at a fresh block.

```sh
node examples/verdict-record/index.mjs --stock AMD --amount 5.0 --out verdict.json
node examples/verdict-record/index.mjs --replay verdict.json --amount 60.0
```

For a buy, `"5.0"` means 5 USDG and `"5"` means 5 raw units (`0.000005 USDG`). The result depends on the live account. Tracked balance, cooldown, and size caps can stop an order at different gates.

For your own account, [check first-seal funding](https://lockout.exchange/#lock). The example only reads. Enter a listed ticker or its address for a preview. Signing a trade locally requires the verified token address.

## Model-driven examples (provider API key)

Start with an account on Robinhood Chain and Node.js 20 or newer. Each example opens the MCP server, lists the available tools and prints the model's calls and result summaries. The request is the same for all three. Read the account and markets, quote a small buy and preview it against the sealed rules.

Run each block from the repository root. Set the account address and the API key for the provider you choose.

### Claude

```sh
cd examples/claude && npm ci
export LOCKOUT_ACCOUNT=… ANTHROPIC_API_KEY=…
node index.mjs
```

### OpenAI

```sh
cd examples/openai && npm ci
export LOCKOUT_ACCOUNT=… OPENAI_API_KEY=…
node index.mjs
```

### Gemini

```sh
cd examples/gemini && npm ci
export LOCKOUT_ACCOUNT=… GEMINI_API_KEY=…
node index.mjs
```

Set `ANTHROPIC_MODEL`, `OPENAI_MODEL` or `GEMINI_MODEL` to choose a different model for that provider.

The examples offer five read and preview tools by default. Run `npx -y lockout-mcp init` to create a local agent key. With `node index.mjs --live` and `LOCKOUT_AGENT_KEY_FILE` set, the model can send real orders with that key and spend ETH on gas. Preview before sending and stop on a predicted revert or latch unless the user explicitly asks for the onchain record and accepts the gas cost.
