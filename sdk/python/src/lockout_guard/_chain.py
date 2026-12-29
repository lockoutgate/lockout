from eth_utils import keccak

from . import _abi
from ._checks import (
    CHAIN_ID, CODE_HASH, DELEGATE, EMPTY, FACTORY, LENS, UNITS, ZERO,
    address, check, matches, quantity, unique, word,
)

_FIRST = 138319420
_DEPLOYMENT = 144273818
_WINDOW = 10_000_000


def canonical(rpc, tag, expected=None):
    chain, b = rpc.batch([("eth_chainId", []), ("eth_getBlockByNumber", [tag, False])])
    check(chain == "0x1237", "CHAIN")
    check(type(b) is dict and quantity(b["number"]) >= _DEPLOYMENT and
          (tag == "latest" or tag == b["number"]) and word(b["hash"]) and b["hash"] != EMPTY and
          0 < quantity(b["timestamp"]) < 1 << 64 and
          (expected is None or (b["hash"] == expected["hash"] and b["timestamp"] == expected["timestamp"])), "BLOCK")
    return b


def _creation(rpc, block, account, owner):
    end = int(block, 16)
    check(end - _FIRST < 32 * _WINDOW, "ACCOUNT")
    ranges = [(i, min(end, i + _WINDOW - 1)) for i in range(_FIRST, end + 1, _WINDOW)]
    rows = rpc.batch([
        ("eth_getLogs", [{"address": FACTORY, "fromBlock": hex(lo), "toBlock": hex(hi)}])
        for lo, hi in ranges
    ])
    seen = {}
    accounts = {}
    for (lo, hi), group in zip(ranges, rows, strict=True):
        check(type(group) is list and len(group) < 10_000, "ACCOUNT")
        for log in group:
            check(address(log["address"]) == FACTORY and log["removed"] is False and
                  lo <= quantity(log["blockNumber"]) <= hi and word(log["transactionHash"]) and
                  log["transactionHash"] != EMPTY and word(log["blockHash"]) and
                  type(log["topics"]) is list and all(map(word, log["topics"])) and
                  matches(r"0x(?:[0-9a-f]{2})*", log["data"]), "ACCOUNT")
            key = (log["transactionHash"], quantity(log["logIndex"]))
            data = (log["blockNumber"], log["blockHash"], log["topics"], log["data"])
            if key in seen:
                check(seen[key] == data, "ACCOUNT")
                continue
            seen[key] = data
            if log["topics"][:1] == [_abi.CREATED]:
                name, args = _abi.event(log)
                check(name == "AccountCreated" and args["account"] not in accounts, "ACCOUNT")
                accounts[address(args["account"])] = address(args["owner"])
    check(accounts.get(account) == owner, "ACCOUNT")


class Snapshot:
    def __init__(self, rpc, account, tag="latest"):
        self.rpc = rpc
        self.account = account
        self.head = canonical(rpc, tag)
        self.block = self.head["number"]
        self.now = int(self.head["timestamp"], 16)
        code = rpc.request("eth_getCode", [DELEGATE, self.block])
        check(matches(r"0x[0-9a-f]{12636}", code) and "0x" + keccak(hexstr=code).hex() == CODE_HASH, "CHAIN")
        target, registered, lens = self.many([
            (DELEGATE, "FACTORY"), (FACTORY, "isAccount", account), (LENS, "factory"),
        ])
        check(target == lens == FACTORY, "CHAIN")
        check(registered, "ACCOUNT")
        (factory, self.owner, self.agent, self.session_id, self.sealed, self.halted,
         self.broken, self.bell) = self.many([(account, name) for name in (
             "factory", "owner", "agent", "sessionId", "sealed_", "halted", "sessionBroken", "unlockAt",
         )])
        check(factory == FACTORY and address(self.owner) not in (account, self.agent), "ACCOUNT")
        check((not self.sealed or self.session_id > 0) and (not self.broken or self.halted) and
              (self.sealed or (not self.halted and not self.broken and self.bell <= self.now)) and
              (self.session_id == 0) == (self.bell == 0))
        _creation(rpc, self.block, account, self.owner)
        self.identity = {
            "chainId": CHAIN_ID, "version": "v2", "factory": FACTORY, "lens": LENS, "delegate": DELEGATE,
            "account": account, "owner": self.owner, "blockNumber": str(int(self.block, 16)),
            "blockHash": self.head["hash"], "timestamp": str(self.now), **UNITS,
        }
        self.current = {
            "agent": self.agent, "sessionId": str(self.session_id), "sealed": self.sealed, "halted": self.halted,
            "sessionBroken": self.broken, "unlockAt": str(self.bell),
        }

    def many(self, calls):
        return self.rpc.many(self.block, calls)

    def stable(self, result):
        canonical(self.rpc, self.block, self.head)
        return result


def pool_info(stock, ref, pool):
    venue = pool["venue"]
    check(word(ref) and ref != EMPTY and pool["stock"] == address(stock) and
          pool["pool"] != ZERO and venue <= 2, "POOL")
    expected = (_abi.digest([_abi.POOL_KEY], [pool["key"]]) if venue == 2
                else "0x" + pool["pool"][2:].lower().rjust(64, "0"))
    check(ref == expected, "POOL")
    return {"poolRef": ref, "venue": ("UNI_V3", "METADEX_CL", "UNI_V4")[venue], "pool": pool["pool"]}


def pools(s, assets):
    pairs = [(r["stock"], ref) for r in assets for ref in r["poolRefs"]]
    unique([ref for _, ref in pairs])
    values = s.many([(FACTORY, "pools", ref) for _, ref in pairs])
    return {ref: pool_info(stock, ref, pool) for (stock, ref), pool in zip(pairs, values, strict=True)}
