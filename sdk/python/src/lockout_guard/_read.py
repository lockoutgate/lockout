from . import _abi
from ._chain import pools
from ._checks import (
    EMPTY, FACTORY, LENS, MESSAGES, ZERO, address, check, decimal, identifier, ticker, unique,
)
from ._rpc import Revert


def _absent(addr):
    return addr if addr != ZERO else None


def _feed(feed, answer, age, max_age):
    check(feed != ZERO or not answer)
    status = ("UNREGISTERED" if feed == ZERO else "UNAVAILABLE" if not answer else
              "STALE" if age > max_age else "FRESH")
    return {"feed": _absent(feed), "feedStatus": status, "price": str(answer) if answer else None,
            "feedAgeSeconds": None if age == (1 << 256) - 1 else str(age)}


def _marks(state):
    unreadable = [p for p in state["positions"] if p["shares"] and p["feed"] != ZERO and not p["answer"]]
    missing = [p["stock"] for p in state["positions"] if p["shares"] and p["feed"] == ZERO]
    unavailable = ([p["stock"] for p in unreadable if p["pending"]] +
                   [p["stock"] for p in unreadable] + state["unavailable"] + [None])[0]
    required = missing[0] if state["rules"]["requireLiveFeed"] and missing else None
    return unavailable, missing, required


def account(s):
    state, = s.many([(LENS, "accountState", s.account)])
    rules = state["rules"]
    positions = state["positions"]
    check(state["exists"] and state["agent"] == s.agent and state["sessionId"] == s.session_id and
          state["sealed_"] == s.sealed and state["unlockAt"] == s.bell and state["halted"] == s.halted and
          state["sessionBroken"] == s.broken)
    unique([address(p["stock"]) for p in positions])
    max_age = min(90_000, rules["maxFeedAgeSec"] or 90_000) if s.sealed else 90_000
    unavailable, missing, required = _marks(state)
    cost = sum(p["cost"] for p in positions)
    room = max(0, rules["maxOpenCostBasisUsdg"] - cost)
    loss = max(0, rules["maxDailyLossUsdg"] - state["effectiveTotalLossUsdg"])
    limits = []
    if s.agent == ZERO:
        limits.append("NO_AGENT")
    if not s.sealed:
        limits.append("NOT_SEALED")
    elif s.now >= s.bell:
        limits.append("BELL_REACHED")
    else:
        if s.broken:
            limits.append("SESSION_BROKEN")
        if s.halted:
            limits.append("HALTED")
        if rules["maxTradesPerSession"] and state["sessionTradeCount"] >= rules["maxTradesPerSession"]:
            limits.append("TRADE_LIMIT")
        if not limits:
            if not loss:
                limits.append("LOSS_LIMIT")
            elif unavailable:
                limits.append("MARK_UNAVAILABLE")
            elif required:
                limits.append("UNPRICED_HOLDING")
        if any(p["pending"] for p in positions):
            limits.append("REBASE_PENDING")
        if s.now < state["cooldownUntil"]:
            limits.append("COOLDOWN")
        if not rules["maxSlippageBps"]:
            limits.append("AGENT_DISABLED")
    ceiling = None if limits else min(room, rules["maxPerTradeUsdg"], state["trackedUsdg"])
    summary = {
        **s.identity, **s.current, "cooldownUntil": str(state["cooldownUntil"]),
        "secondsUntilBell": str(max(0, s.bell - s.now)), "sessionTradeCount": state["sessionTradeCount"],
        "consecutiveLosses": state["consecutiveLosses"], "trackedUsdg": str(state["trackedUsdg"]),
        "realizedPnlUsdg": str(state["realizedPnlUsdg"]), "unrealizedLossUsdg": str(state["unrealizedLossUsdg"]),
        "effectiveTotalLossUsdg": str(state["effectiveTotalLossUsdg"]), "lossHeadroomUsdg": str(loss),
        "openCostBasisUsdg": str(cost), "openCostHeadroomUsdg": str(room) if s.sealed else None,
        "buyRestrictions": limits, "buyAmountCeilingUsdg": str(ceiling) if ceiling is not None else None,
        "rules": {k: str(v) if k.endswith("Usdg") else v for k, v in rules.items()},
        "bondToken": _absent(state["bondToken"]), "bondAmount": str(state["bondAmount"]), "bondDecimals": 18,
        "feedScope": "SESSION" if s.sealed else "FACTORY", "agentMaxFeedAgeSeconds": max_age,
        "unpricedHoldings": missing, "unavailable": state["unavailable"],
        "positions": [{
            "stock": p["stock"], "shares": str(p["shares"]), "costUsdg": str(p["cost"]),
            "markCostUsdg": str(p["markCost"]), "pending": p["pending"], "unreconciled": p["unreconciled"],
            **_feed(p["feed"], p["answer"], p["age"], max_age),
        } for p in positions],
    }
    return state, summary


def _listings(s, state):
    stocks, rows, mint = s.many([
        (FACTORY, "listedAssets"), (LENS, "markets", state["rules"]) if s.sealed else (LENS, "markets"),
        (LENS, "mintWindow", s.now),
    ])
    check([address(r["stock"]) for r in rows] == stocks)
    unique(stocks)
    names = s.many([(a, "symbol") for a in stocks])
    check(all(0 < len(n) <= 128 for n in names))
    return rows, names, mint


def _describe(s, state, summary, rows, names):
    listed = pools(s, rows)
    feeds = s.many([(s.account, "sessionFeed", r["stock"]) for r in rows])
    rules = state["rules"]
    flags = s.many([(LENS, "chainGates", r["stock"], s.account, rules) for r in rows])
    agent = (s.sealed and s.agent != ZERO and rules["maxSlippageBps"] > 0 and
             not any(p["pending"] and not p["answer"] for p in state["positions"]))
    assets = []
    for row, name, feed, flag in zip(rows, names, feeds, flags, strict=True):
        check((feed == row["feed"] or (s.sealed and feed == ZERO)) and not flag["registrySkipped"])
        data = _feed(feed, flag["answer"], flag["age"], summary["agentMaxFeedAgeSeconds"])
        eligible = (agent and not flag["agentNeedsLiveFeed"] and data["feedStatus"] == "FRESH" and
                    not flag["oraclePaused"] and bool(row["poolRefs"]))
        held = any(p["stock"] == row["stock"] and p["shares"] > 0 for p in state["positions"])
        assets.append({
            "stock": row["stock"], "symbol": name if ticker(name) else None,
            "factoryFeed": _absent(row["feed"]), **data, "paused": flag["paused"],
            "oraclePaused": flag["oraclePaused"], "blocked": flag["blocked"],
            "outsideMintWindow": flag["outsideWindow"], "ownerFeedRequiredOrStale": flag["feedRequiredOrStale"],
            "agentNeedsLiveFeed": flag["agentNeedsLiveFeed"], "pools": [listed[ref] for ref in row["poolRefs"]],
            "agentCanBuy": (eligible and not flag["paused"] and not flag["blocked"] and
                            not (rules["blockOutsideMintWindow"] and flag["outsideWindow"]) and
                            int(summary["buyAmountCeilingUsdg"] or "0") > 0),
            "agentCanSell": eligible and not flag["paused"] and held,
        })
    return assets


def markets(s):
    state, summary = account(s)
    rows, names, (outside, next_time) = _listings(s, state)
    return {**summary, "outsideMintWindow": outside, "nextMintWindowAt": str(next_time),
            "assets": _describe(s, state, summary, rows, names)}


def _simulate(s, state, stock, amount, minimum, ref):
    args = (s.agent, stock, amount, minimum, ref)
    (kind, gate, selector, reason, output), = s.many([(LENS, "previewBuy", s.account, *args)])
    tx = {"to": s.account, "data": _abi.calldata("simulateBuy", *args)}
    data = None
    try:
        s.rpc.request("eth_call", [tx, s.block], simulation=True)
    except Revert as exc:
        data = exc.data
    check(data)
    base = {"poolRef": ref, "expectedSharesOut": None, "expectedUsdgPaid": None, "reasonCode": None,
            "gateIndex": None, "errorName": None, "errorSelector": None, "holding": None}
    if kind == 1:
        check(not reason and not output)
        base.update(outcome="REVERTED", gateIndex=gate, errorSelector=selector)
        if _abi.ERRORS.get(data[:10], {}).get("name") == "GateRevert":
            _, args = _abi.error(data)
            check(args[0] == gate)
            raw = args[1]
        else:
            check(gate == 255)
            raw = data
        check(raw[:10].ljust(10, "0") == selector)
        # Swaps and flag reads can carry empty or foreign revert bytes.
        if gate == 255 or (13 <= gate <= 16 and
                           _abi.ERRORS.get(selector, {}).get("name") not in _abi.BUY_ERRORS[gate]):
            return base
        name, args = _abi.error(raw)
        check(name in _abi.BUY_ERRORS[gate])
        if gate == 5:
            unavailable, _, required = _marks(state)
            target = unavailable or required
            check(state["effectiveTotalLossUsdg"] < state["rules"]["maxDailyLossUsdg"] and target and
                  name == ("MarkUnavailable" if unavailable else "UnpricedHolding") and args[0] == target)
            base["holding"] = target
        return {**base, "errorName": name}
    name, args = _abi.error(data)
    check(name == "BuyPreview" and selector == "0x00000000")
    shares, paid, why = args
    check(output == shares and why == reason and paid <= amount)
    if kind == 2:
        check(gate == 5 and reason == 2 and not shares and not paid and
              state["effectiveTotalLossUsdg"] >= state["rules"]["maxDailyLossUsdg"])
        return {**base, "outcome": "HALT_LATCHED", "gateIndex": 5, "reasonCode": 2,
                "expectedSharesOut": "0", "expectedUsdgPaid": "0"}
    check(kind == 0 and not gate and shares > 0 and shares >= minimum and reason <= 4)
    return {**base, "outcome": "BUY", "reasonCode": reason or None,
            "expectedSharesOut": str(shares), "expectedUsdgPaid": str(paid)}


def buy_input(symbol, usdg_in, min_shares_out, pool_ref):
    check(ticker(symbol), "TICKER")
    return (symbol.upper(), decimal(usdg_in), decimal(min_shares_out),
            identifier(pool_ref) if pool_ref is not None else None)


def preview(s, order):
    symbol, amount, minimum, ref = order
    state, summary = account(s)
    rows, names, _ = _listings(s, state)
    matches = [(r, n) for r, n in zip(rows, names, strict=True) if ticker(n) and n.upper() == symbol]
    check(len(matches) == 1, "TICKER")
    row, name = matches[0]
    market, = _describe(s, state, summary, [row], [name])
    check(ref is None or ref in row["poolRefs"], "POOL")
    options = [ref] if ref else (row["poolRefs"] or [EMPTY])
    sims = [_simulate(s, state, row["stock"], amount, minimum, pool) for pool in options]
    best = max(sims, key=lambda x: int(x["expectedSharesOut"] or "0"))
    return {**summary, **best, "market": market, "simulations": sims, "usdgIn": str(amount),
            "minSharesOut": str(minimum), "simulated": True, "executed": False, "canExecute": False,
            "warning": MESSAGES["STOP"] if best["outcome"] == "HALT_LATCHED" else None}
