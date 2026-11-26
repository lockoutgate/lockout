#!/usr/bin/env python3
"""Run keyless account transactions through read-only eth_simulateV1."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parents[1]
PUBLIC_RPC = "https://rpc.mainnet.chain.robinhood.com"
USDG = "0x5fc5360d0400a0fd4f2af552add042d716f1d168"
REGISTRY = "0xe10b6f6b275de231345c20d14ab812db62151b00"
V3_FACTORY = "0x1f7d7550b1b028f7571e69a784071f0205fd2efa"
META_FACTORY = "0xc63d7338c178e805c544b8f897066bd3bbcbe136"
V4_MANAGER = "0x8366a39cc670b4001a1121b8f6a443a643e40951"
OWNER = "0x4700000000000000000000000000000000000051"
BOND = "0xda4a075417d613ec018c8959fea6ab5ac5d5b78c"
BOND_HOLDER = "0x0e0d103f14b9c8549ce01851688c6054c869672b"
ZERO = "0x" + "00" * 20
SPY_LIQUIDITY = "0x4a9b7ccba4a3cd9ee604afa95d3dfa77d0d593e5"
NVDA_LIQUIDITY = "0xd4eb21209c4d6093f80b5b84f5c45cc093ea14a3"
RULE_TYPES = "(uint256,uint256,uint256,uint32,uint32,uint32,uint32,uint16,bool,bool)"
MARKETS = {
    "NVDA v3": ("0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec",
                "0x379ec4f7c378f34a1b47e4f3cbebcbac3e8e9f15", 0, NVDA_LIQUIDITY),
    "NVDA MetaDEX": ("0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec",
                     "0x379ec4f7c378f34a1b47e4f3cbebcbac3e8e9f15", 1,
                     "0xa1513da56f71b83d98124d645828a14a191b8010"),
    "SPY MetaDEX": ("0x117cc2133c37b721f49de2a7a74833232b3b4c0c",
                    "0x319724394d3a0e3669269846abe664cd621f9f6a", 1, SPY_LIQUIDITY),
    "SPY v4": ("0x117cc2133c37b721f49de2a7a74833232b3b4c0c",
               "0x319724394d3a0e3669269846abe664cd621f9f6a", 2, (500, 5)),
    "MSTR v4": ("0xec262a75e413fafd0df80480274532c79d42da09",
                "0x396118bdfb181e6240e74d243f266b061c0edc3d", 2, (2500, 25)),
}


def cast(*args):
    return subprocess.run(["cast", *map(str, args)], check=True, text=True, capture_output=True).stdout.strip()


def create_address(sender, nonce):
    output = cast("compute-address", "--nonce", nonce, sender)
    return re.search(r"0x[0-9a-fA-F]{40}", output)[0]


def artifact(name):
    return json.loads((ROOT / f"out/{name}.sol/{name}.json").read_text())["bytecode"]["object"]


def rpc(method, params):
    payload = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
    urls = [os.environ.get("RHC_RPC_URL") or PUBLIC_RPC]
    fallback = os.environ.get("RHC_RPC_FALLBACK")
    if fallback and fallback not in urls:
        urls.append(fallback)
    last_transport = None
    last_rpc_code = None
    for url in urls:
        for retry in range(8):
            try:
                response = subprocess.run(
                    ["curl", "-4", "-fsS", "--max-time", "90", "-H", "Content-Type: application/json",
                     "--data-binary", "@-", url], input=payload, text=True, capture_output=True,
                )
                last_transport = response.returncode
                if response.returncode == 0:
                    decoded = json.loads(response.stdout)
                    if "result" in decoded:
                        return decoded["result"]
                    rpc_error = decoded.get("error", {})
                    last_rpc_code = rpc_error.get("code")
                    if rpc_error.get("code") != 429:
                        raise RuntimeError(f"{method} returned code {rpc_error.get('code')}")
            except ValueError:
                pass
            time.sleep(min(2 * (retry + 1), 10))
    raise RuntimeError(f"{method} unavailable after IPv4 retries (transport {last_transport}, RPC {last_rpc_code})")


def transaction(to, signature, *args, sender=OWNER):
    return {"to": to, "from": sender, "data": cast("calldata", signature, *args), "gas": hex(2_000_000)}


def deployment(data):
    return {"from": OWNER, "data": data, "gas": hex(10_000_000)}


def token_word(token, signature):
    return rpc("eth_call", [{"to": token, "data": cast("calldata", signature)}, "latest"])


def token_balance(token, address):
    result = rpc("eth_call", [{"to": token, "data": cast("calldata", "balanceOf(address)", address)}, "latest"])
    return int(result, 16)


def bond_holder():
    if token_balance(BOND, BOND_HOLDER) >= 4 * 10**18:
        return BOND_HOLDER
    candidates = rpc("eth_getLogs", [{
        "address": BOND,
        "topics": [cast("keccak", "Transfer(address,address,uint256)")],
        "fromBlock": hex(int(rpc("eth_blockNumber", []), 16) - 50_000), "toBlock": "latest",
    }])
    seen = set()
    for event in reversed(candidates):
        holder = "0x" + event["topics"][2][-40:]
        if holder != ZERO and holder not in seen:
            seen.add(holder)
            if token_balance(BOND, holder) >= 4 * 10**18:
                return holder
    raise RuntimeError("No funded bond token holder found for the simulation")


def quote_code(answer):
    # Return a five-word round with the block timestamp and the supplied price.
    return "0x7f" + f"{answer:064x}" + "6020524260605260a06000f3"


def pool_spec(stock, venue, detail):
    if venue != 2:
        return cast("abi-encode", "f(address)", detail), "0x" + detail[2:].zfill(64)
    low, high = sorted((USDG, stock))
    fee, spacing = detail
    encoded = cast("abi-encode", "f((address,address,uint24,int24,address))", f"({low},{high},{fee},{spacing},{ZERO})")
    return encoded, cast("keccak", encoded)


def decode_receipts(plan, blocks):
    if len(plan) != len(blocks):
        raise RuntimeError("Unexpected simulated block count")
    steps = {}
    for (_, labeled_calls), result in zip(plan, blocks, strict=True):
        if len(labeled_calls) != len(result["calls"]):
            raise RuntimeError("Unexpected simulated call count")
        for (label, _), receipt in zip(labeled_calls, result["calls"], strict=True):
            steps[label] = receipt
            expected = 0 if label == "buy after latch" else 1
            actual = int(receipt["status"], 16)
            if actual != expected:
                selector = receipt.get("returnData", "")[:10]
                raise RuntimeError(f"{label}: status {actual}, expected {expected}, selector {selector}")
    return steps


def simulate(market, holder, early_exit=False):
    stock, feed, venue, detail = market
    spec, ref = pool_spec(stock, venue, detail)
    initial_round = token_word(feed, "latestRoundData()")
    answer = int(initial_round[66:130], 16)
    if not 0 < answer < 2**255:
        raise RuntimeError("Cannot read a positive trading mark")
    head = rpc("eth_getBlockByNumber", ["latest", False])
    ts = int(head["timestamp"], 16) + 1
    bell = ts + 3_601
    impl = create_address(OWNER, 0)
    factory = create_address(OWNER, 1)
    account = create_address(factory, 1)
    constructor = cast("abi-encode", "f(address,address,address,address,address,address)",
                       USDG, REGISTRY, impl, V3_FACTORY, META_FACTORY, V4_MANAGER)
    funder = NVDA_LIQUIDITY if stock == MARKETS["SPY MetaDEX"][0] else SPY_LIQUIDITY
    setup = [
        ("deploy account", deployment(artifact("LockoutAccount"))),
        ("deploy factory", deployment(artifact("LockoutFactory") + constructor[2:])),
        ("bond configuration", transaction(factory, "setToken(address,uint256)", BOND, 10**18)),
        ("list asset", transaction(factory, "listAsset(address,address)", stock, feed)),
        ("list pool", transaction(factory, "listPool(address,uint8,bytes)", stock, venue, spec)),
        ("create account", transaction(factory, "createAccount(address)", ZERO)),
        ("fund USDG", transaction(USDG, "transfer(address,uint256)", OWNER, 1_000 * 10**6, sender=funder)),
        ("fund bond", transaction(BOND, "transfer(address,uint256)", OWNER, 2 * 10**18, sender=holder)),
        ("approve USDG", transaction(USDG, "approve(address,uint256)", account, 1_000 * 10**6)),
        ("approve bond", transaction(BOND, "approve(address,uint256)", account, 10**18)),
        ("deposit", transaction(account, "depositUsdg(uint256)", 1_000 * 10**6)),
        ("seal", transaction(account, f"seal({RULE_TYPES},uint64,uint256)",
                             "(100000000,500000000,1000000000,0,0,0,90000,0,false,false)", bell, 10**18)),
    ]
    starting_overrides = {OWNER: {"nonce": "0x0", "balance": hex(10**22)}}
    buy = "buy(address,uint256,uint256,bytes32)"
    sell = "sell(address,uint256,uint256,bytes32)"
    slice_ = max(1, (200 * 10**6 * 10**20 // answer) // 20)
    if early_exit:
        setup.append(("emergencyWithdraw", transaction(account, "emergencyWithdraw(address,uint256)", USDG, 10**6)))
        plan = [({"time": hex(ts)}, setup)]
        overrides = [starting_overrides]
    else:
        setup += [
            ("first buy", transaction(account, buy, stock, 200 * 10**6, 1, ref)),
            ("repeat buy", transaction(account, buy, stock, 200 * 10**6, 1, ref)),
            ("loss sell", transaction(account, sell, stock, slice_, 1, ref)),
        ]
        stop = [
            ("gate 05 latch", transaction(account, buy, stock, 0, 0, ref)),
            ("buy after latch", transaction(account, buy, stock, 10**6, 1, ref)),
            ("owner sell", transaction(account, sell, stock, slice_, 1, ref)),
        ]
        plan = [({"time": hex(ts)}, setup), ({"time": hex(ts + 1)}, stop),
                ({"time": hex(bell)}, [("release", transaction(account, "release()"))])]
        overrides = [starting_overrides, {feed: {"code": quote_code(answer // 4)}}, {}]
    blocks = [{"blockOverrides": block, "stateOverrides": state, "calls": [call for _, call in calls]}
              for (block, calls), state in zip(plan, overrides, strict=True)]
    request = [{"blockStateCalls": blocks, "validation": False}, head["number"]]
    response = rpc("eth_simulateV1", request)
    results = decode_receipts(plan, response)
    if int(results["create account"]["returnData"], 16) != int(account, 16):
        raise RuntimeError("Unexpected factory clone address")
    if not early_exit:
        check_latch(results)
    return int(head["number"], 16), {label: int(receipt["gasUsed"], 16) for label, receipt in results.items()}


def check_latch(results):
    executed = cast("keccak", "BuyExecuted(uint64,address,address,uint256,uint256,bytes32)")
    triggered = cast("keccak", "LockoutTriggered(uint64,uint8,int256,uint256)")
    latch = results["gate 05 latch"]
    topics = {log["topics"][0]: log for log in latch["logs"]}
    if int(latch["returnData"], 16) != 0 or triggered not in topics or executed in topics:
        raise RuntimeError("Gate 05 receipts did not show a zero-fill latch")
    if int(topics[triggered]["topics"][2], 16) != 2:
        raise RuntimeError("Unexpected latch reason")
    rejection = results["buy after latch"]
    reason = rejection.get("returnData")
    if not reason or reason == "0x":
        reason = (rejection.get("error") or {}).get("data", "")
    if not isinstance(reason, str) or reason[:10] != cast("sig", "AccountHalted()"):
        raise RuntimeError(f"Unexpected post-latch rejection data: {rejection!r}")
    sold = cast("keccak", "SellExecuted(uint64,address,address,uint256,uint256,int256,bytes32)")
    sale = next(log for log in results["loss sell"]["logs"] if log["topics"][0] == sold)
    pnl = int(sale["data"][130:194], 16)
    if pnl < 2**255:
        raise RuntimeError("Initial sale did not record a realized loss")


def write_gas(rows, fork_path):
    fork = json.loads(fork_path.read_text()) if fork_path else {}
    labels = ("seal", "first buy", "repeat buy", "loss sell", "gate 05 latch", "owner sell", "release", "emergencyWithdraw")
    lines = ["# Account gas", "", "Public simulation receipts include intrinsic gas. Fork measurements use gasleft() "
             "around the account call and reflect the fork block, caller and warmed state.", "",
             "Fork values use block " + str(fork.get("_block", "unavailable")) + ". "
             "Fork calls share warmed state, use a live-feed timestamp fixture and supply the ArbSys block-number read. "
             "Public calls have transaction receipts and separate transaction access lists. "
             "Owner sale quantities and halt state differ between these samples.", "",
             "| Market | Base block | Step | Public node | Forge fork | Node minus fork |",
             "|---|---:|---|---:|---:|---:|"]
    for market, block, gas in rows:
        for label in labels:
            if label in gas:
                fork_value = fork.get(market, {}).get(label)
                difference = f"{gas[label] - fork_value:+,}" if isinstance(fork_value, int) else "—"
                shown_fork = f"{fork_value:,}" if isinstance(fork_value, int) else "—"
                lines.append(f"| {market} | {block:,} | {label} | {gas[label]:,} | {shown_fork} | {difference} |")
    (ROOT / "gas.md").write_text("\n".join(lines) + "\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--market", choices=MARKETS)
    parser.add_argument("--fork-gas", type=Path)
    args = parser.parse_args()
    holder = bond_holder()
    names = [args.market] if args.market else list(MARKETS)
    rows = []
    for name in names:
        block, gas = simulate(MARKETS[name], holder)
        rows.append((name, block, gas))
        print(f"{name} at block {block}: {gas}", flush=True)
        time.sleep(5)
    block, gas = simulate(MARKETS[names[0]], holder, early_exit=True)
    rows.append(("Emergency", block, gas))
    print(f"Emergency at block {block}: {gas}", flush=True)
    write_gas(rows, args.fork_gas)


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, ValueError, KeyError, StopIteration, OSError, subprocess.SubprocessError) as failure:
        print(f"Simulation failed: {failure}", file=sys.stderr)
        sys.exit(1)
