from importlib.resources import files
import json
from typing import Literal

from . import _grant, _read
from ._checks import LockoutError, MESSAGES, check, decimal, matches

_SPEC = json.loads(files(__package__).joinpath("tools.json").read_text(encoding="utf-8"))


def definitions(client):
    for item in _SPEC:
        if item["name"] == "lockout_execute_scoped_buy" and not client.execution_enabled:
            continue
        description = item["description"] if client.execution_enabled else item.get("readOnlyDescription", item["description"])
        yield item["name"], description, item["params"]


def parameters(params):
    properties = {}
    for p in params:
        field = {"anyOf": [{"type": "string"}, {"type": "null"}]} if p["nullable"] else {"type": "string"}
        if p["key"] == "choice":
            field["enum"] = ["0", "1", "2"]
        properties[p["key"]] = {**field, "description": p["description"]}
    return {"type": "object", "properties": properties, "required": list(properties), "additionalProperties": False}


def input_model(name, params):
    from pydantic import ConfigDict, Field, create_model

    fields = {}
    for p in params:
        kind = str | None if p["nullable"] else str
        if p["key"] == "choice":
            kind = Literal["0", "1", "2"]
        fields[p["key"]] = (kind, Field(..., description=p["description"]))
    config = ConfigDict(extra="forbid", strict=True, hide_input_in_errors=True)
    return create_model(name + "_args", __config__=config, **fields)


def validate(name, args):
    params = next(item["params"] for item in _SPEC if item["name"] == name)
    check(type(args) is dict and set(args) == {p["key"] for p in params}, "INPUT")
    for p in params:
        value = args[p["key"]]
        check(type(value) is str or (p["nullable"] and value is None), "INPUT")
    if name == "lockout_preview_buy":
        _read.buy_input(args["ticker"], args["usdgIn"], args["minSharesOut"], args["poolRef"])
    elif name == "lockout_scoped_buy_status" and args["sessionId"] is not None:
        decimal(args["sessionId"], 64, True)
    elif name == "lockout_scoped_buy_preview":
        _grant.selection(args["sessionId"], args["grantId"], args["choice"])
    elif name == "lockout_execute_scoped_buy":
        check(matches(r"p_[A-Za-z0-9_-]{43}", args["previewId"]), "INPUT")


def failure(code="INPUT"):
    return json.dumps({"error": code, "message": MESSAGES[code]}, separators=(",", ":"))


def invoke(client, name, args):
    try:
        validate(name, args)
        if name == "lockout_markets":
            result = client.markets()
        elif name == "lockout_account_state":
            result = client.account_state()
        elif name == "lockout_preview_buy":
            result = client.preview_buy(args["ticker"], args["usdgIn"], args["minSharesOut"], args["poolRef"])
        elif name == "lockout_scoped_buy_status":
            result = client.scoped_buy_status(args["sessionId"])
        elif name == "lockout_scoped_buy_preview":
            result = client.scoped_buy_preview(args["sessionId"], args["grantId"], args["choice"])
        elif name == "lockout_execute_scoped_buy":
            result = client.execute_scoped_buy(args["previewId"])
        else:
            return failure()
        return json.dumps(result, separators=(",", ":"), allow_nan=False)
    except LockoutError as exc:
        return failure(exc.code)
    except Exception:
        return failure()
