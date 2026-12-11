# Order verdict record

Capture a portable JSON verdict for a single proposed order against a live `lockout` account, then replay that same record with a different order size on a later block.

Requires Node.js 20+ only — no wallet, private key, gas, or model API key.

## Capture a verdict

```sh
node examples/verdict-record/index.mjs --stock AMD --amount 5.0 --out verdict.json
```

Include a decimal point for display units (`"5.0"` = 5 USDG, `"1.0"` = 1 share). A plain integer without a decimal point is interpreted as raw base units (`"5"` = `0.000005 USDG`), and the returned `requestedInput` field echoes both forms.

## Replay with a different amount

```sh
node examples/verdict-record/index.mjs --replay verdict.json --amount 60.0
```

The replay preserves the original observation block and verdict alongside the fresh verdict at the current head. The account's tracked balance, open cost, and sealed rules decide which gate stops the order first. The same amount can produce `InsufficientTracked`, `OverPerTradeCap`, or `OverOpenCostCap` under different account states. The record includes the observed block and selected pool so you can compare results.
