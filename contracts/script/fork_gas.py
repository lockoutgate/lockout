#!/usr/bin/env python3
"""Extract named gas measurements from the market tests at a fixed fork block."""

import argparse
from contextlib import contextmanager
import json
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time


ROOT = Path(__file__).resolve().parents[1]
BLOCK = 121331862
MARKETS = {
    "testVenueNvdaV3": "NVDA v3",
    "testVenueNvdaMeta": "NVDA MetaDEX",
    "testVenueSpyMeta": "SPY MetaDEX",
    "testVenueSpyV4": "SPY v4",
    "testVenueMstrV4": "MSTR v4",
}
VENUE_LABELS = {"Fork block", "seal", "first buy", "repeat buy", "owner sell", "agent sell", "release"}
EMERGENCY = "testEmergencyBurnAndNoEarlyRelease"
LATCH = "testMtmLatchAndNoRecovery"
TESTS = {name: VENUE_LABELS for name in MARKETS} | {
    EMERGENCY: {"Fork block", "seal", "emergencyWithdraw"},
    LATCH: {"Fork block", "seal", "gate 05 latch"},
}


@contextmanager
def relay():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as reservation:
        reservation.bind(("127.0.0.1", 0))
        port = reservation.getsockname()[1]
    process = subprocess.Popen(
        [sys.executable, str(ROOT / "script/rpc4.py"), "--port", str(port)],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    try:
        expires = time.monotonic() + 10
        while True:
            if process.poll() is not None or time.monotonic() >= expires:
                raise RuntimeError("The read-only IPv4 relay did not start")
            try:
                with socket.create_connection(("127.0.0.1", port), timeout=0.25):
                    break
            except OSError:
                time.sleep(0.05)
        yield f"http://127.0.0.1:{port}"
    finally:
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()


def extract(report, block):
    suite = report["test/fork/Rhc.t.sol:RhcTest"]["test_results"]
    if set(suite) != {name + "()" for name in TESTS}:
        raise RuntimeError("The fork ran an unexpected set of measurement tests")
    readings = {}
    for name, expected in TESTS.items():
        row = suite[name + "()"]
        if row["status"] != "Success":
            raise RuntimeError(f"{name} did not pass")
        values = {}
        for log in row["decoded_logs"]:
            label, delimiter, value = log.partition(": ")
            if label not in expected:
                continue
            if label in values or not delimiter or not value.isascii() or not value.isdecimal() or int(value) < 1:
                raise RuntimeError(f"{name} reported an invalid measurement for {label}")
            values[label] = int(value)
        if set(values) != expected or values["Fork block"] != block:
            raise RuntimeError(f"{name} did not report all gas values at the selected block")
        readings[name] = values
    result = {market: readings[name] for name, market in MARKETS.items()}
    result["NVDA v3"]["gate 05 latch"] = readings[LATCH]["gate 05 latch"]
    result["Emergency"] = readings[EMERGENCY]
    result["_block"] = block
    return result


def measure(block):
    pattern = "^(" + "|".join(TESTS) + r")\(\)$"
    with relay() as url:
        result = subprocess.run(
            ["forge", "test", "--match-path", "test/fork/Rhc.t.sol", "--match-contract", "^RhcTest$",
             "--match-test", pattern, "--fork-url", url, "--fork-block-number", str(block),
             "--rpc-timeout", "180", "--fork-retries", "3", "--fork-retry-backoff", "1000",
             "--compute-units-per-second", "100000", "--threads", "1", "--json", "-vv"],
            cwd=ROOT, capture_output=True, text=True, timeout=900,
        )
    try:
        measurements = extract(json.loads(result.stdout), block)
    except (ValueError, KeyError, TypeError, AttributeError):
        raise RuntimeError(f"Forge did not return complete measurement JSON (exit {result.returncode})") from None
    if result.returncode:
        raise RuntimeError(f"Forge exited with status {result.returncode}")
    return measurements


def main():
    parser = argparse.ArgumentParser(
        description=__doc__, epilog="RHC_RPC_URL and RHC_RPC_FALLBACK configure the read-only IPv4 relay.",
    )
    parser.add_argument("--block", type=int, default=BLOCK)
    parser.add_argument("--out", type=Path, help="write JSON atomically to this file instead of standard output")
    args = parser.parse_args()
    if args.block < 1:
        parser.error("--block must be a positive integer")
    body = json.dumps(measure(args.block), indent=2) + "\n"
    if args.out is None:
        sys.stdout.write(body)
        return
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=args.out.parent, delete=False) as handle:
        temporary = Path(handle.name)
        try:
            handle.write(body)
            handle.close()
            temporary.replace(args.out)
        finally:
            temporary.unlink(missing_ok=True)


if __name__ == "__main__":
    try:
        main()
    except RuntimeError as failure:
        sys.exit(f"Fork gas measurement failed: {failure}")
    except (OSError, subprocess.SubprocessError):
        sys.exit("Fork gas measurement could not start or finish")
