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

The replay preserves the original observation block and verdict alongside the fresh verdict evaluated at the current head block (for example, showing an order over the `$50` per-trade cap reverting at gate 11 `OverPerTradeCap`).
