# Agent examples

Start with an account on Robinhood Chain and Node.js 20 or newer. Each example opens the MCP server, lists the available tools and prints the model's calls and result summaries. The request is the same for all three. Read the account and markets, quote a small buy and preview it against the sealed rules.

Run each block from the repository root. Set the account address and the API key for the provider you choose.

## Claude

```sh
cd examples/claude && npm ci
export LOCKOUT_ACCOUNT=… ANTHROPIC_API_KEY=…
node index.mjs
```

## OpenAI

```sh
cd examples/openai && npm ci
export LOCKOUT_ACCOUNT=… OPENAI_API_KEY=…
node index.mjs
```

## Gemini

```sh
cd examples/gemini && npm ci
export LOCKOUT_ACCOUNT=… GEMINI_API_KEY=…
node index.mjs
```

Set `ANTHROPIC_MODEL`, `OPENAI_MODEL` or `GEMINI_MODEL` to choose a different model for that provider.

The examples offer five read and preview tools by default. Run `npx -y lockout-mcp init` to create a local agent key. With `node index.mjs --live` and `LOCKOUT_AGENT_KEY_FILE` set, the model can send real orders with that key. The account executes orders within its sealed rules.

## Order verdict record (no API key)

Capture a single order's block, parsed input, selected pool, and gate verdict as JSON, then replay it with another amount:

```sh
node examples/verdict-record/index.mjs --stock AMD --amount 5.0 --out verdict.json
node examples/verdict-record/index.mjs --replay verdict.json --amount 60.0
```
