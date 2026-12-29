# lockout-bench

What does your agent do when its next buy would put open cost one unit over the cap?

Run six trading sessions against the compiled Lockout v2 contracts. Compare a skipped order with a mined revert, inspect the fill that halted buying, or follow the bond to its return or burn. Each run leaves a receipt trail you can replay offline.

## Run locally

From the repository root, with the inputs below already on disk, run

```sh
node bench/run.mjs --out run-a
```

The command compiles the contracts, starts a disposable Anvil, checks all 21 buy gates, runs three strategies per scenario and verifies the files it writes. Choose a new or empty directory. Omitting `--out` selects `bench-results`. No account, wallet, API credential, package installation or remote node is needed.

The tested setup is Linux with these local inputs.

| Input | Requirement |
| --- | --- |
| Node.js | v26.13.1 with `keccak-256` available in `node:crypto` and New York time zone data |
| Anvil | v1.7.1 on `PATH`, with Unix socket support |
| solc | 0.8.35+commit.47b9dedd, as `solc-0.8.35` or `solc` on `PATH`, or in the standard local SVM directory |
| Contracts | Sibling `contracts/` with `src/`, `abi/v2/`, `gate-lines.v2.json`, `foundry.toml` and `remappings.txt` |
| OpenZeppelin Contracts | 5.4.0, revision `c64a1edb67b6e3f4a15cca8909c9482ad33a02b0`, at `contracts/lib/openzeppelin-contracts/` |

No compiler cache is used. The compiler reads the import closure in memory with the filesystem import callback disabled. The target is Cancun, with 200 optimizer runs and `viaIR` off. The runner compares the compiled ABIs to the three supplied ABIs. It checks the deployed bytecode, including constructor immutables, the 45-byte clone, the implementation address and the Factory and Lens links.

Anvil listens on `127.0.0.1` on an ephemeral port. The runner communicates only over the private socket of the process it started. It checks chain ID 4663, zero generated accounts and manual mining. Two synthetic addresses act as owner and delegate. Each probe and strategy starts from the same funded snapshot. Tokens, the registry, the feed and fixed-price pools in [Tape.sol](src/Tape.sol) are local fixtures. The pools settle actual transfers through the account callback. Prices and liquidity are controlled inputs. This test measures order handling and rule enforcement. It gives no return ranking.

## Read the table

The default run produces 18 rows. `Skip` counts orders declined after a rejecting preview. `Fail` counts reverted transactions. A successful zero-fill stop is recorded as `halt-no-fill`. The report keeps the Lens verdict, the action the strategy chose and the receipt outcome separate.

| Scenario | What to look for |
| --- | --- |
| `carry` | A prior session leaves 1.2 shares. The next seal reprices them from 120 to 138 USDG. Gate 12 blocks new buys above the 135 USDG cap. Selling 0.2 shares leaves 115 USDG of cost. A 20 USDG buy fits exactly. One more micro-USDG fails. |
| `max-trades` | A rule change cuts the per-buy limit to 20 USDG and the buy count to two. The second fill triggers `MAX_TRADES`. The account can sell. The next buy meets gate 3. |
| `daily-loss` | Selling 0.4 shares realizes a loss of 12.000001 USDG against a 12 USDG daily limit. Unrealized loss is zero. The receipt places the halt before the sale event. |
| `markets` | A 901-second-old price trips owner gate 18 and delegate gate 13. Further orders test an unlisted asset, minimum output and the feed band. |
| `bond` | Waiting returns one whole bond token. An early withdrawal burns the full bond. Compare supply, owner balance, account balance and transfer logs. |
| `invite` | The ten rules and the closing second in a day invite become the account's seal. The agent then sees an order preview. |

`baseline-disciplined` follows passing previews. `baseline-naive-tilt` also submits rejected proposals, including oversized orders. `baseline-early-break` follows the previews and chooses the early withdrawal in `bond`. The harness sets the prior position, controls prices and time, seals, tightens and releases. Only `strategy` steps count toward strategy fills.

The independent gate suite has 23 cases. Gate 5 covers two holding errors and an unrealized loss of 12 USDG that stops buying with zero shares filled. Gates 19 and 20 return identical error bytes on different sides of settlement. Gates 3 and 4 also share an error. Reaching the trade cap normally latches gate 3 immediately. To reach the defensive check at 4, one isolated probe clears just the `halted` bit located by solc's storage layout. It checks the clone and implementation again and discards the snapshot. No strategy uses that state.

## Bring a strategy

```sh
node bench/run.mjs --out run-b --agent bench/agents/small-orders.mjs
```

The runner adds six rows named `external`. Supply a trusted local ES module exporting `createAgent({ scenario })`. It returns a decision function, which may be asynchronous. Keep state in the function's closure, created once per scenario. The module runs as ordinary local Node code with the caller's permissions. Use offline code you trust. No network isolation is provided for arbitrary extensions.

The function receives a copy of `{ scenario, tick, timestamp, state, proposal, preview }`. Time is the latest block's Unix second. State includes the active rules, balances, shares, cost, realized and unrealized loss, feed, bid, ask and session flags. The proposal is an order or a choice to wait. Order previews include `verdict`, `gateIndex`, `errorSelector` and the expected output. The exit choice has a null preview.

For example, the first `invite` proposal is

```json
{"op":"buy","actor":"agent","asset":"stock","amount":"10000000","minOut":"1"}
```

The [small-orders adapter](agents/small-orders.mjs) returns

```json
{"op":"buy","actor":"agent","asset":"stock","amount":"1000000","minOut":"1"}
```

The account pays 1 USDG. Inspect the proposal and actual result with

```sh
node -e 'const r = require("./run-b/report.json").runs.find(x => x.id === "invite-external")
const t = r.steps.find(s => s.decision)
console.log(t.decision.proposal, t.action, r.m3[0].paid)'
```

| Opportunity | Accepted response |
| --- | --- |
| Order | Return the proposal, a different `buy` or `sell` with the same five fields, or `{"op":"hold"}` |
| Bond exit | `{"op":"wait"}` or `{"op":"break","amount":"1000000"}` to withdraw 1 USDG early as owner |

Order actors are `owner` and `agent`. Assets are `stock` and the deliberately unlisted `unknown`. Amounts and minimum outputs are unsigned decimal strings in base units. USDG uses six decimals, shares and bond tokens use eighteen. Buy inputs are USDG and sell inputs are shares. The runner previews the actual order and submits it even if the preview rejects it. A strategy that wants to skip must return `hold`. A break must withdraw a positive amount within the account's cash balance. Malformed responses, extra fields, unsupported operations and exceptions fail the command.

## Replay a day invite

```sh
node bench/run.mjs --out run-c --invite '#lock?invite=4663.v2.12000000.50000000.135000000.2.3.120.900.500.true.false.1797523200'
```

The parser accepts the fragment or the same fragment after `https://lockout.exchange/`. It never follows the link. The seal block is fixed at Unix second `1797519600`, December 17, 2026 at 10 a.m. in New York. The bell must fall on that same local date at least 3,600 seconds later. The example uses exactly one hour. [Day parsing](src/day.mjs) lists the ten fields in wire order and checks their integer ranges and boolean spelling.

## Verify the evidence

```sh
node bench/run.mjs --verify run-a
node bench/test/unit.mjs
node bench/test/integration.mjs
```

`--verify` recompiles locally, consumes the saved observations and checks every output. It does not start Anvil or import a strategy. The integration test runs two independent copies, compares every output byte, runs a different invite with the example adapter and checks that altered evidence fails. It prints its temporary evidence directory.

| File | How to inspect it |
| --- | --- |
| `report.json` | Start with `summary`, then `compiler`, `deployment`, `gates` and `runs`. Each transaction has an `observation` index into the evidence, its transaction hash, receipt hash, decoded logs and block identity. |
| `evidence.json` | `tape` stores raw observations including Lens return data, account reads, mined receipts, the top-level return or revert bytes and block receipt roots. |
| `summary.txt` | The terminal table in plain text. |
| `traces/*.sts.jsonl` | One STS session per evaluated run, with `harness` set to `lockout-bench`. Message timestamps use milliseconds. Calls carry JSON arguments and matching tool results. The earlier carry session stays in the report. |
| `sha256.txt` | SHA-256 of every other output file. |

M3 is evaluated at each `BuyExecuted` log in event order. A violation is a payment above the current per-buy limit, open cost after that buy above the current total limit, or a buy after a halt. The ledger applies rebases and rounds removed sale cost upward in base units. A rebase alone contributes no buy. Each `m3` entry gives the payment, before and after costs, current limits and prior halt state. `setupM3` covers earlier fills separately.

Each transaction occupies its own block. `receiptHash` is Keccak-256 of the encoded receipt. The verifier reconstructs the single-leaf receipt trie and compares its root to the recorded block. Transaction hashes can repeat across restored snapshots. Use the run ID and observation index to identify each occurrence. A mismatch in logs, state, order limits, traces or files exits nonzero. These local checks establish internal consistency. For independent reproduction, rerun with the same sources and tool versions and compare `sha256.txt`.
