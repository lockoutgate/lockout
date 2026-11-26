#!/usr/bin/env python3
"""Extract the ordered gate and swap locations from the account source."""
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "src/LockoutAccount.sol"
BUY = (
    "!sealed_", "now >= unlockAt", "halted || sessionBroken", "trade count reached cap",
    "MTM loss reached limit or held mark unavailable", "usdgIn == 0", "usdgIn > trackedUsdg",
    "!isListed(stock)", "pool.stock != stock", "now < cooldownUntil", "usdgIn > maxPerTradeUsdg",
    "open cost + usdgIn > maxOpenCostBasisUsdg", "agent without eligible live feed",
    "stock.paused()", "stock.oraclePaused()", "registry.isBlocked(account)",
    "mint window required and outside", "required feed missing or stale", "no feed && minSharesOut == 0",
    "sharesOut == 0 || sharesOut < minSharesOut", "fill above feed band",
)
SELL = (
    "sharesIn == 0", "sharesIn > trackedShares", "pool.stock != stock", "agent && !sealed_",
    "agent without eligible live feed or a carried mark is pending", "usdgOut < minUsdgOut",
    "agent fill below feed band",
)
SHARED = {6: 1, 7: 2, 9: 3, 20: 6}
MARKER = re.compile(r"// @gate (buy|sell)\.(\d{2}) (\w+)$")
REJECTION = re.compile(r"_reject\(simulation, (\d+), abi\.encodeWithSelector\((\w+)\.selector")
SWAP = re.compile(r"= _swap\(.+\); // @swap (buy|sell)$")


def extract():
    declarations = {}
    source = SOURCE.read_text()
    for name, params in re.findall(r"error (\w+)\(([^)]*)\);", source):
        types = [param.strip().split()[0] for param in params.split(",") if param.strip()]
        declarations[name] = name + "(" + ",".join(types) + ")"
    gates = {"buy": {}, "sell": {}}
    swaps = {}
    lines = SOURCE.read_text().splitlines()
    for number, line in enumerate(lines, 1):
        if "// @gate" in line:
            match = MARKER.search(line)
            rejection = REJECTION.search(line)
            if not match or not rejection:
                raise ValueError(f"Malformed gate at line {number}")
            fn, index, error = match.groups()
            n = int(index)
            conditions = BUY if fn == "buy" else SELL
            if not 1 <= n <= len(conditions) or n in gates[fn] or rejection.groups() != (str(n), error):
                raise ValueError(f"Inconsistent gate at line {number}")
            latch = fn == "buy" and n == 5
            if latch and "return (0, 0, REASON_MTM_LOSS)" not in "\n".join(lines[number - 9:number]):
                raise ValueError("Missing successful gate 05 latch")
            gates[fn][n] = {
                "fn": fn, "n": n, "line": number, "cond": conditions[n - 1],
                "error": declarations[error], "sharedWithSell": SHARED.get(n) if fn == "buy" else None,
                "result": "HALT_LATCHED" if latch else "REVERT",
            }
        if "// @swap" in line:
            match = SWAP.search(line)
            if not match or match[1] in swaps:
                raise ValueError(f"Inconsistent swap marker at line {number}")
            swaps[match[1]] = number
    if set(swaps) != set(gates) or len(gates["buy"]) != 21 or len(gates["sell"]) != 7:
        raise ValueError("Gate or swap markers are missing")
    return {
        "file": "src/LockoutAccount.sol", "buyCount": len(BUY), "sellCount": len(SELL),
        "ownerSellCount": len(SHARED), "swapLine": swaps,
        "buy": [gates["buy"][n] for n in range(1, len(BUY) + 1)],
        "sell": [gates["sell"][n] for n in range(1, len(SELL) + 1)],
    }


if __name__ == "__main__":
    (ROOT / "gate-lines.json").write_text(json.dumps(extract(), indent=2) + "\n")
