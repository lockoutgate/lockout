# Order verdict record

Capture a portable JSON verdict for a single proposed order against a live `lockout` account, then replay that same record with a different order size on a later block.

Requires Node.js 20+ only — no wallet, private key, gas, or model API key.

## Capture a verdict

```sh
node examples/verdict-record/index.mjs --stock AMD --amount 5.0 --out verdict.json
```

Include a decimal point for display units (`"5.0"` = 5 USDG, `"1.0"` = 1 share). A plain integer without a decimal point is interpreted as raw base units (`"5"` = `0.000005 USDG`), and the returned `requestedInput` field echoes both forms.

Check `resolvedStock` against the token address in `markets`. A unique listed ticker also works for a preview. In USDG, `"25"` is 25 raw units. Both `"25.0"` and `"25000000"` mean 25 USDG.

`blockNumber` belongs to the verdict. `limits.blockNumber` belongs to the parallel account read and can differ. The session, seal and halt fields come from that account read. A missing value stays null. `openCostHeadroomUsdg` uses stored cost, including holdings without a feed. `buyAmountCeilingUsdg` also applies the balance and single-buy cap. A pending rebase can change cost. Preview again before deciding.

[Check your own seal](https://lockout.exchange/#lock) for wallet shortfalls, feed coverage and gas. This example never connects a wallet or sends an order.

## Replay with a different amount

```sh
node examples/verdict-record/index.mjs --replay verdict.json --amount 60.0
```

The replay preserves the original observation block and verdict alongside the fresh verdict at the current head. The account's tracked balance, open cost, and sealed rules decide which gate stops the order first. The same amount can produce `InsufficientTracked`, `OverPerTradeCap`, or `OverOpenCostCap` under different account states. The record includes the observed block and selected pool so you can compare results.
