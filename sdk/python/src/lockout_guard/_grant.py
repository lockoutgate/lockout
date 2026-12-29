from . import _abi
from ._chain import pool_info
from ._checks import (
    CHAIN_ID, DELEGATE, EMPTY, FACTORY, MESSAGES, ZERO, address, check, choice,
    decimal, identifier, unique, word,
)
from ._rpc import Revert


def selection(session_id, grant_id, position):
    decimal(session_id, 64, True)
    return session_id, identifier(grant_id), choice(position)


def _check_grant(s, session, g):
    terms = g["terms"]
    executor, expires, usdg, candidates = (terms[k] for k in ("executor", "expiresAt", "usdgIn", "candidates"))
    if not g["revision"]:
        check(g["id"] == EMPTY and not g["cancelled"] and not g["consumed"] and not g["choice"] and
              not g["sharesOut"] and executor == ZERO and not expires and not usdg and not candidates)
        return "NONE"
    # Cancellation advances the revision without replacing the ID or terms.
    revision = g["revision"] - int(g["cancelled"])
    scope = _abi.digest(["uint256", "address", "address", "address", "uint64"],
                        [CHAIN_ID, FACTORY, s.owner, s.account, session])
    check(revision > 0 and g["id"] != EMPTY and g["id"] == _abi.digest(
        ["address", "bytes32", "uint64", _abi.TERMS], [DELEGATE, scope, revision, terms],
    ))
    check(executor not in (ZERO, s.owner, s.account, DELEGATE) and expires > 0 and
          0 < usdg < 1 << 255 and 0 < len(candidates) <= 3)
    unique([address(c["stock"]) for c in candidates])
    check(all(c["poolRef"] != EMPTY and c["minSharesOut"] > 0 for c in candidates))
    if g["consumed"]:
        check(not g["cancelled"] and g["choice"] < len(candidates) and
              (not g["sharesOut"] or g["sharesOut"] >= candidates[g["choice"]]["minSharesOut"]))
    else:
        check(not g["choice"] and not g["sharesOut"])
    return "CANCELLED" if g["cancelled"] else "CONSUMED" if g["consumed"] else "CONFIGURED"


def status(s, requested=None):
    sid = requested if requested is not None else s.session_id + int(not s.sealed)
    check(0 < sid < 1 << 64, "INPUT")
    session = ("past" if sid < s.session_id or (sid == s.session_id and not s.sealed) else
               "current" if sid == s.session_id else "next" if sid == s.session_id + 1 else "future")
    g, = s.many([(DELEGATE, "grant", s.account, sid)])
    state = _check_grant(s, sid, g)
    empty = state == "NONE"
    current = session == "current"
    check((session != "future" or empty) and
          (session != "next" or (not g["consumed"] and (not s.sealed or empty))) and
          (not current or not g["consumed"] or g["sharesOut"] > 0 or s.halted))
    terms = g["terms"]
    candidates = terms["candidates"]
    listed = s.many([(FACTORY, "isListed", c["stock"]) for c in candidates])
    pools = s.many([(FACTORY, "pools", c["poolRef"]) for c in candidates])
    check(all(listed))
    reason = (
        "NO_GRANT" if empty else "CANCELLED" if g["cancelled"] else "CONSUMED" if g["consumed"] else
        "RELEASED" if session == "past" else "NOT_SEALED" if not current else "SESSION_BROKEN" if s.broken else
        "HALTED" if s.halted else "WRONG_AGENT" if s.agent != DELEGATE else "BELL_REACHED" if s.now >= s.bell else
        "EXPIRED" if s.now >= terms["expiresAt"] else None
    )
    return {
        **s.identity, "accountState": s.current, "sessionId": str(sid), "session": session, "state": state,
        "available": reason is None, "reason": reason, "sealed": current, "released": session == "past",
        "halted": s.halted if current else None, "sessionBroken": s.broken if current else None,
        "agent": s.agent if current else None, "unlockAt": str(s.bell) if current else None,
        "grantId": None if empty else g["id"], "revision": str(g["revision"]),
        "executor": None if empty else terms["executor"], "usdgIn": None if empty else str(terms["usdgIn"]),
        "expiresAt": None if empty else str(terms["expiresAt"]), "expired": None if empty else s.now >= terms["expiresAt"],
        "cancelled": g["cancelled"], "consumed": g["consumed"],
        "choice": str(g["choice"]) if g["consumed"] else None,
        "sharesOut": str(g["sharesOut"]) if g["consumed"] else None,
        "candidates": [
            {"choice": str(i), "stock": c["stock"], "minSharesOut": str(c["minSharesOut"]),
             **pool_info(c["stock"], c["poolRef"], pools[i])}
            for i, c in enumerate(candidates)
        ],
    }


def order_data(account, picked):
    sid, grant_id, position = selection(*picked)
    data = _abi.calldata("executeBuy", account, int(sid), grant_id, int(position))
    check(len(data) == 266)
    return data


def simulate(s, picked):
    sid, grant_id, position = picked
    grant = status(s, int(sid))
    check(grant["available"] and grant["grantId"] == grant_id and grant["executor"] and grant["usdgIn"] and
          grant["expiresAt"] and grant["unlockAt"] and int(position) < len(grant["candidates"]), "GRANT")
    candidate = grant["candidates"][int(position)]
    check(candidate["choice"] == position)
    call = {"from": grant["executor"], "to": DELEGATE, "value": "0x0", "data": order_data(s.account, picked)}
    try:
        raw = s.rpc.request("eth_call", [call, s.block], simulation=True)
        check(word(raw))
        shares = int(raw, 16)
        check(not shares or shares >= int(candidate["minSharesOut"]))
    except Revert:
        shares = None
    outcome = "REVERTED" if shares is None else "BUY" if shares else "HALT_LATCHED"
    prediction = {
        **grant, **candidate, "simulated": True, "executed": False, "outcome": outcome,
        "expectedSharesOut": None if shares is None else str(shares), "wouldConsume": shares is not None,
        "gateIndex": 5 if shares == 0 else None, "warning": MESSAGES["HALT"] if shares == 0 else None,
    }
    # Keep only scalar values. The grant ID binds all candidates in order.
    order = {k: prediction[k] for k in (
        "account", "owner", "executor", "sessionId", "revision", "grantId", "expiresAt", "unlockAt",
        "usdgIn", "choice", "stock", "poolRef", "minSharesOut", "expectedSharesOut",
    )}
    return prediction, order, call
