#!/usr/bin/env python3
"""Write or check the three v2 ABIs and the ordered account gate table after forge build."""
import argparse
import json
import re
import subprocess
from functools import cache
from pathlib import Path

from extract_gate_lines import MARKER, REJECTION, SWAP

ROOT = Path(__file__).resolve().parents[1]
ACCOUNT = "src/v2/LockoutAccountV2.sol"
NAMES = ("LockoutAccountV2", "LockoutFactoryV2", "LockoutLensV2")
LATCH = "_halt(REASON_MTM_LOSS, mark.unrealized); // @latch buy.05 REASON_MTM_LOSS"
ZERO_FILL = "return (0, 0, REASON_MTM_LOSS);"


@cache
def cast(command, value):
    return subprocess.check_output(["cast", command, value], text=True).strip()


def artifact(name):
    obj = json.loads((ROOT / "out" / f"{name}.sol" / f"{name}.json").read_text())
    metadata = json.loads(obj["rawMetadata"])
    if metadata["settings"]["compilationTarget"] != {f"src/v2/{name}.sol": name}:
        raise ValueError(f"Wrong compilation target for {name}")
    for path, entry in metadata["sources"].items():
        if cast("keccak", "0x" + (ROOT / path).read_bytes().hex()) != entry["keccak256"]:
            raise ValueError(f"Rebuild {name} after changing {path}")
    def canonical(abi):
        return sorted(json.dumps(item, sort_keys=True) for item in abi)

    if canonical(obj["abi"]) != canonical(metadata["output"]["abi"]):
        raise ValueError(f"ABI differs from compiler metadata for {name}")
    return obj["abi"]


def extract(source, abi):
    # Reuse the published numbering, shared sell checks and unchanged error signatures.
    base = json.loads((ROOT / "gate-lines.json").read_text())
    table = {"version": "v2", "file": ACCOUNT, "buyCount": 21, "sellCount": 7,
             "ownerSellCount": 4, "swapLine": {}, "buy": [], "sell": []}
    signatures = {e["name"]: e["name"] + "(" + ",".join(i["type"] for i in e["inputs"]) + ")"
                  for e in abi if e["type"] == "error"}
    declarations = {}
    for name, params in re.findall(r"^\s*error (\w+)\(([^)]*)\);", source, re.MULTILINE):
        types = [arg.split()[0] for arg in params.split(",") if arg.strip()]
        declarations[name] = name + "(" + ",".join(types) + ")"

    lines = source.splitlines()
    gates = {}
    swaps = table["swapLine"]
    latch = checks = 0
    for line_no, line in enumerate(lines, 1):
        if "// @latch" in line:
            if (latch or line.strip() != LATCH or line_no >= len(lines)
                    or lines[line_no].strip() != ZERO_FILL):
                raise ValueError(f"Invalid zero-fill halt at line {line_no}")
            latch = line_no
        if "= _buyOrderChecks(" in line:
            checks = line_no
        if "// @swap" in line or "= _swap(" in line:
            swap = SWAP.search(line)
            if not swap or swap[1] in swaps:
                raise ValueError(f"Invalid swap at line {line_no}")
            swaps[swap[1]] = line_no
        rejection = REJECTION.search(line)
        if "// @gate" not in line and not (rejection and rejection[1] != "0"):
            continue
        marker = MARKER.search(line)
        if not marker or not rejection:
            raise ValueError(f"Missing gate or rejection at line {line_no}")
        fn, number, name = marker.groups()
        n = int(number)
        if (rejection.groups() != (str(n), name) or name not in declarations
                or declarations[name] != signatures.get(name)):
            raise ValueError(f"Gate, selector or error mismatch at line {line_no}")
        signature = signatures[name]
        gates.setdefault((fn, n), []).append({
            "line": line_no, "error": signature, "selector": cast("sig", signature), "result": "REVERT",
        })

    if set(swaps) != {"buy", "sell"} or not latch or "constant REASON_MTM_LOSS = 2;" not in source:
        raise ValueError("Missing swap, halt or reason code")
    for fn in ("buy", "sell"):
        for n in range(1, table[fn + "Count"] + 1):
            row = dict(base[fn][n - 1])
            errors = gates.pop((fn, n), [])
            halt = (fn, n) == ("buy", 5)
            expected = [row["error"]] + (["UnpricedHolding(address)"] if halt else [])
            if (row["fn"], row["n"]) != (fn, n) or [e["error"] for e in errors] != expected:
                raise ValueError(f"Missing, duplicate or wrong rejection at {fn}.{n:02}")
            if halt:
                del row["error"]
                row.update(line=latch, returnLine=latch + 1, reasonCode=2, result="HALT_LATCHED",
                           cond="loss limit reached, unreadable mark or required session feed missing on a holding",
                           rejections=errors)
            else:
                row.update(errors[0])
            if (fn, n) == ("buy", 18):
                row["cond"] = "required session feed missing, unreadable or stale"
            table[fn].append(row)

    buy = [item["line"] for item in table["buy"]]
    sell = [item["line"] for item in table["sell"]]
    mark, unpriced = table["buy"][4]["rejections"]
    # Checks 06–19 are in a helper called after all three outcomes of 05 and before the swap.
    order = [*buy[:5], latch + 1, mark["line"], unpriced["line"], checks, swaps["buy"],
             *buy[19:], *buy[5:19], *sell[:5], swaps["sell"], *sell[5:]]
    if gates or order != sorted(set(order)):
        raise ValueError("Unexpected gate or invalid halt, rejection or swap order")
    return table


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="compare without writing")
    args = parser.parse_args()
    outputs = {ROOT / "abi/v2" / f"{name}.json": artifact(name) for name in NAMES}
    account_abi = outputs[ROOT / "abi/v2/LockoutAccountV2.json"]
    outputs[ROOT / "gate-lines.v2.json"] = extract((ROOT / ACCOUNT).read_text(), account_abi)
    for path, obj in outputs.items():
        data = (json.dumps(obj, indent=2) + "\n").encode()
        if args.check:
            if not path.exists() or path.read_bytes() != data:
                raise SystemExit(f"Regenerate {path.relative_to(ROOT)}")
        else:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
        print(path.relative_to(ROOT))


if __name__ == "__main__":
    main()
