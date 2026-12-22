# One buy on a sealed v2 account

The owner chooses up to three stocks, one pool and minimum share amount per stock, a shared USDG input, a deadline and an executor. The executor picks one row. The account still enforces its own gates. The owner keeps the right to buy and sell.

A partial fill uses the order. The account can also close buys at gate 05 and return zero shares. That uses the order too. A revert leaves the order unused. The input limits this order only. Other trades and losses on the account can exceed it.

## Check the delegate

Robinhood Chain (4663) recorded [the deployment](https://robin.etherscan.io/tx/0x869f70c4c49c5f54209a000b574aa6b9841d7686e21fa96643df2d345b403253) at block 144273818 on December 22, 2026. [Sourcify](https://sourcify.dev/server/v2/contract/4663/0xbF3E441f45BC29cf946052fD3FC574F9e1538c7b) reports an exact match for both creation and runtime code.

| Contract | Address |
| --- | --- |
| [One buy delegate](https://robin.etherscan.io/address/0xbF3E441f45BC29cf946052fD3FC574F9e1538c7b) | `0xbF3E441f45BC29cf946052fD3FC574F9e1538c7b` |
| v2 factory | `0x0d0Ec8F1FcE3b6c24dF96EaE6e321d170be90Ca2` |

Use Node 22.12 or later and npm in this directory. The reader needs IPv4 access to the chain's public RPC. It checks the genesis block, deployment transaction and receipt, code and factory. It never asks for a key, signs or sends a transaction.

```sh
npm ci --ignore-scripts
node bin/mainnet.mjs verify
```

## Set up the order as the owner

On `#lock`, choose a v2 account or create one. Choose **Set up one buy**. Enter the executor, USDG input and UTC deadline. Choose each stock and pool, then enter its minimum shares. Check the delegate, the order, the bell, the bond and each transaction before sealing. Only the owner can save, replace or cancel the order before the seal. Saving and registering the delegate are separate calls.

Removing the delegate before sealing leaves the saved order in place. After sealing, removing it closes that route for the session. The order expires at the earlier of the deadline and the bell. A new session needs a new grant even if the delegate stays registered. Release returns the remaining bond after the bell. The first early emergency withdrawal burns the whole bond.

## Review one choice as the executor

Set `ACCOUNT` to the sealed account address, `SESSION` to its current decimal session number and `EXECUTOR` to the address named in the order. Set `CHOICE` to the position of one listed stock, starting at 0.

```sh
node bin/mainnet.mjs preview "$ACCOUNT" "$SESSION" "$EXECUTOR" "$CHOICE"
```

`SIMULATED` describes a read at one block. The price and the account can change before the wallet sends. Check the owner, grant ID, selected stock, pool, minimum, input, deadline and bell. USDG uses six decimals, shares use eighteen and times are Unix seconds. A simulated `HALT_LATCHED` means execution could use the grant without buying any shares.

If you agree, set `CONFIRMATION` to the preview's `confirmation` and prepare the call once. Preparation checks the order again and saves the request under `$HOME/.lockout-scoped-buy/`. Keep this profile and the output.

```sh
node bin/mainnet.mjs prepare "$ACCOUNT" "$SESSION" "$EXECUTOR" "$CHOICE" --confirm "$CONFIRMATION"
```

`PREPARED` gives you one unsigned `transaction`. In the executor's wallet, check chain 4663, `from`, the delegate as `to`, the exact nonce, zero native value and all 132 bytes of `data`. Check the fee. Only confirm a direct call once. The wallet signs and sends it. A wrapper, batch or different nonce prevents the reader from confirming the result.

Set `HASH` to the transaction hash from that wallet. Check it carefully before the first lookup. The reader keeps the first hash for this request. Repeat the second command to look it up again.

```sh
node bin/mainnet.mjs check "$ACCOUNT" "$SESSION" "$HASH"
node bin/mainnet.mjs check "$ACCOUNT" "$SESSION"
```

If the wallet gives no hash, check its history. A prepared request blocks another choice for the same account and session in this profile, even if the wallet was closed. Only a confirmed revert permits a fresh request here. Do not retry an uncertain transfer from another profile or tool.

The executor calls `executeBuy(account, sessionId, grantId, choice)` on the shared delegate. The account records the delegate as the caller. The account holds the funds. The delegate takes no token approvals.

| Result | What happened |
| --- | --- |
| `EXECUTED` | Read `usdgPaid` and `sharesOut` from the confirmed fill. Check `halted` for a halt after the fill. |
| `HALT_LATCHED` | The grant was used. No shares were bought. Buys stay closed. |
| `REVERTED` | The call rolled back. Review a new preview before any further request. |
| `UNCONFIRMED` | Check the same request again. No further buy is requested. |
| `BLOCKED` | Resolve the failed check before proceeding. |

## Install the Oak recipe from a file

With Oak 0.6.1, use a profile separate from local tests. Check the delegate address above in `scoped-buy.recipe.json` before installing.

```sh
oak recipes add "$PWD/scoped-buy.recipe.json"
```

The recipe encodes the same call. Supply `account`, `sessionId`, `grantId` and `choice` from the reviewed order. Check the full grant ID and compare the wallet data with the prepared call. Use a single wallet confirmation across both tools. Installing or reading the file signs nothing. The recipe itself does not check the current grant or the reader's saved requests.

## Run locally

Use Node 22.12 or later, Foundry with solc 0.8.35, and the adjacent `contracts/` tree with its Solidity dependencies installed. Work in a disposable copy. The tools use a fresh, unforked Anvil chain on IPv4 loopback with chain ID 4663. A local fixture sets up the v2 factory and accounts with test tokens, pools and price feeds. It uses no wallet keys.

```sh
npm ci --ignore-scripts
npm run build
npm run local -- order
```

Keep that process running. Use one fixture at a time per copy. It writes the verified local deployment to `local/deployment.json` and prints the port, account, executor and grant. The order fixture starts with a sealed account. Use `bin/buy.mjs` only with this test chain.

In a second terminal in the same directory, start with an empty profile. Set `SCOPED_PORT`, `ACCOUNT` and `EXECUTOR` from the fixture output. Candidate positions start at 0.

```sh
export HOME="$(mktemp -d)"
export SCOPED_PORT
node bin/buy.mjs preview "$ACCOUNT" 1 "$EXECUTOR" 0
```

Review the chain, account, grant ID, selected stock, pool, minimum, input, deadline, bell and simulated result. To request that exact buy, set `CONFIRMATION` to the digest from the preview.

```sh
node bin/buy.mjs submit "$ACCOUNT" 1 "$EXECUTOR" 0 --confirm "$CONFIRMATION"
node bin/buy.mjs check "$ACCOUNT" 1
```

The local node handles the executor request. The tool records the request under `$HOME/.lockout-scoped-buy/` before sending. Keep the profile. A missing response leaves the session blocked. If the wallet supplies the missing hash, append it to `check`. Checking only reads the chain.

## Test the owner flow locally

Run `npm run local -- web` in place of the order fixture. This starts with an owner and no account. Build the adjacent site with `python3 ../web/build.py --config local/web.json --local-scoped . --out local/site`. Serve `local/site` on loopback. Use a test provider connected to the same Anvil instance and select the printed test owner. Never connect a funded wallet.

## Local Oak recipe

Set `OAK_HOME_DIR` to the absolute directory containing `node_modules/@oakagentkit/addon` version 0.6.1 and Ajv 8. Use the same running fixture and an empty HOME. Generate the data file and install it by its local path.

```sh
node bin/recipe.mjs
"$OAK_HOME_DIR/node_modules/.bin/oak" recipes add "$PWD/local/scoped-buy.recipe.json"
```

The recipe fixes the chain, delegate and function. It takes the account, decimal session number, full grant ID and decimal candidate position. Use the local file only with its matching test chain. Installing it does not place an order. The recipe contains no approval, value transfer or custom code.

## Check the implementation

`npm test` runs the contract, wallet, ABI and local recipe tests. It uses fresh fixtures and temporary profiles. Set `V2_ABI` to the v2 ABI directory if it is outside the adjacent contracts tree. Set `SCOPED_EVIDENCE` to an existing directory to retain receipts and the installation comparison. Run `npm run symbolic` with Halmos 0.3.3 and Yices 2.6.4 on PATH to check the delegate against a small account and registry model.
