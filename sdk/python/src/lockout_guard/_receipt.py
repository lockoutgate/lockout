from time import sleep

from . import _abi
from ._chain import Snapshot
from ._checks import CHAIN_ID, DELEGATE, FACTORY, MESSAGES, UNITS, address, check, matches, quantity, word
from ._grant import order_data, status

_TOPICS = {k for k, v in _abi.EVENTS.items() if v["name"] != "AccountCreated"}


def _evidence(rc, order):
    fill = previous = reason = used = None
    rebased = []
    for log in rc["logs"]:
        index = quantity(log["logIndex"])
        check(used is None and log["removed"] is False and (previous is None or index == previous + 1) and
              all(log[k] == rc[k] for k in ("blockNumber", "blockHash", "transactionHash", "transactionIndex")) and
              type(log["topics"]) is list and all(map(word, log["topics"])) and
              matches(r"0x(?:[0-9a-f]{2})*", log["data"]))
        previous = index
        emitter = address(log["address"])
        if emitter not in (DELEGATE, order["account"]):
            check(not log["topics"] or log["topics"][0] not in _TOPICS)
            continue
        name, args = _abi.event(log)
        check(name != "AccountCreated" and args["sessionId"] == int(order["sessionId"]))
        if emitter == DELEGATE:
            check(name == "GrantConsumed" and args["account"] == order["account"] and
                  args["executor"] == order["executor"] and args["grantId"] == order["grantId"] and
                  args["choice"] == int(order["choice"]))
            used = args["sharesOut"]
        elif name == "BuyExecuted":
            check(not fill and not reason and args["caller"] == DELEGATE and args["stock"] == order["stock"] and
                  args["poolRef"] == order["poolRef"] and args["usdgPaid"] <= int(order["usdgIn"]) and
                  args["sharesOut"] >= int(order["minSharesOut"]))
            fill = args
        elif name == "LockoutTriggered":
            check(not reason and 1 <= args["reasonCode"] <= 4)
            reason = args["reasonCode"]
        else:
            check(name == "CostRebased" and not fill and not reason and args["newCost"] > 0 and
                  all(r["stock"] != args["stock"] for r in rebased))
            rebased.append({"stock": address(args["stock"]), "oldCost": str(args["oldCost"]),
                            "newCost": str(args["newCost"])})
    check(used is not None and (used == fill["sharesOut"] and used > 0 if fill else used == 0 and reason == 2))
    return {
        "outcome": "EXECUTED" if fill else "HALT_LATCHED", "executed": bool(fill), "consumed": True,
        "reasonCode": reason, "gateIndex": None if fill else 5, "halted": bool(reason), "sharesOut": str(used),
        "usdgPaid": str(fill["usdgPaid"] if fill else 0), "rebased": rebased,
    }


def _context(order):
    details = dict(order)
    details["simulationBlock"] = details.pop("blockNumber")
    return {**details, "chainId": CHAIN_ID, "version": "v2", "factory": FACTORY,
            "delegate": DELEGATE, "simulated": False, **UNITS}


def uncertain(order):
    return {**_context(order), "confirmed": False, "outcome": "UNCONFIRMED",
            "executed": None, "consumed": None, "sharesOut": None, "usdgPaid": None,
            "warning": MESSAGES["UNCONFIRMED"]}


def _inspect(rpc, order, wait):
    tx_hash = order["txHash"]
    rc = rpc.request("eth_getTransactionReceipt", [tx_hash])
    for delay in (0.125, 0.25, 0.5, 1):
        if not wait or rc is not None:
            break
        sleep(delay)
        rc = rpc.request("eth_getTransactionReceipt", [tx_hash])
    check(rc)
    tx = rpc.request("eth_getTransactionByHash", [tx_hash])
    data = order_data(order["account"], (order["sessionId"], order["grantId"], order["choice"]))
    check(tx and rc and tx["hash"] == tx_hash == rc["transactionHash"] and word(rc["blockHash"]) and
          quantity(rc["blockNumber"]) > int(order["blockNumber"]) and
          all(tx[k] == rc[k] for k in ("blockHash", "blockNumber", "transactionIndex")) and
          type(rc["logs"]) is list and address(rc["from"]) == order["executor"] == address(tx["from"]) and
          address(rc["to"]) == DELEGATE == address(tx["to"]) and tx["chainId"] == "0x1237" and
          rc.get("chainId", tx["chainId"]) == tx["chainId"] and tx["type"] == "0x2" and
          rc.get("type", tx["type"]) == tx["type"] and tx["value"] == "0x0" and
          quantity(tx["nonce"]) == int(order["nonce"]) and tx["input"] == data and
          quantity(tx["gas"]) == int(order["gasLimit"]) and quantity(tx["maxFeePerGas"]) == int(order["maxFeePerGas"]) and
          tx["maxPriorityFeePerGas"] == "0x0")
    index = quantity(rc["transactionIndex"])
    s = Snapshot(rpc, order["account"], rc["blockNumber"])
    txs = s.head["transactions"]
    check(s.head["hash"] == rc["blockHash"] and type(txs) is list and txs[index] == tx_hash and txs.count(tx_hash) == 1)
    g = status(s, int(order["sessionId"]))
    item = g["candidates"][int(order["choice"])]
    check(all(g[k] == order[k] for k in ("owner", "grantId", "revision", "executor", "usdgIn", "expiresAt")) and
          all(item[k] == order[k] for k in ("minSharesOut", "stock", "poolRef")))
    if rc["status"] == "0x0":
        check(not rc["logs"])
        result = {"outcome": "REVERTED", "executed": False, "consumed": False, "halted": g["halted"],
                  "reasonCode": None, "gateIndex": None, "sharesOut": "0", "usdgPaid": "0", "rebased": []}
    else:
        check(rc["status"] == "0x1")
        result = _evidence(rc, order)
        check(g["sealed"] and g["consumed"] and g["choice"] == order["choice"] and
              g["sharesOut"] == result["sharesOut"] and g["agent"] == DELEGATE and
              g["unlockAt"] == order["unlockAt"] and g["halted"] == result["halted"] and
              s.now < int(order["expiresAt"]) and s.now < int(order["unlockAt"]))
    return s.stable({**_context(order), **result, "confirmed": True, "txStatus": int(rc["status"], 16),
                     "blockNumber": g["blockNumber"], "blockHash": s.head["hash"], "transactionIndex": index,
                     "grantConsumedAtBlockEnd": g["consumed"]})


def confirm(rpc, order, wait=False):
    try:
        return _inspect(rpc, order, wait)
    except Exception:
        return uncertain(order)
