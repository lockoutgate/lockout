import json
from importlib.resources import files

from eth_abi import decode, encode
from eth_utils import keccak, to_checksum_address
from eth_utils.abi import collapse_if_tuple

from ._checks import check, matches

_spec = json.loads(files(__package__).joinpath("abi.json").read_text(encoding="utf-8"))
BUY_ERRORS = _spec["buyErrors"]


def _signature(item):
    return item["name"] + "(" + ",".join(map(collapse_if_tuple, item["inputs"])) + ")"


def _selector(item):
    return keccak(text=_signature(item))[:4]


def _hex(data):
    return "0x" + data.hex()


FUNCTIONS = {(x["name"], len(x["inputs"])): x for x in _spec["abi"] if x["type"] == "function"}
EVENTS = {_hex(keccak(text=_signature(x))): x for x in _spec["abi"] if x["type"] == "event"}
ERRORS = {_hex(_selector(x)): x for x in _spec["abi"] if x["type"] == "error"}
CREATED = next(key for key, x in EVENTS.items() if x["name"] == "AccountCreated")
TERMS = FUNCTIONS["grant", 2]["outputs"][0]["components"][6]
POOL_KEY = FUNCTIONS["pools", 1]["outputs"][0]["components"][3]


def _map(item, value, reading):
    typ = item["type"]
    if typ.endswith("[]"):
        return [_map({**item, "type": typ[:-2]}, v, reading) for v in value]
    if typ == "tuple":
        if reading:
            return {f["name"]: _map(f, v, True) for f, v in zip(item["components"], value, strict=True)}
        return tuple(_map(f, value[f["name"]], False) for f in item["components"])
    if typ.startswith("bytes"):
        return _hex(value) if reading else bytes.fromhex(value[2:])
    if typ == "address" and reading:
        return to_checksum_address(value)
    return value


def digest(fields, values):
    items = [{"type": v} if isinstance(v, str) else v for v in fields]
    return _hex(keccak(_pack(items, values)))


def _pack(fields, values):
    return encode(list(map(collapse_if_tuple, fields)), [
        _map(f, v, False) for f, v in zip(fields, values, strict=True)
    ])


def _unpack(fields, raw):
    check(matches(r"0x(?:[0-9a-f]{2})*", raw), "RPC")
    data = bytes.fromhex(raw[2:])
    types = list(map(collapse_if_tuple, fields))
    values = decode(types, data, strict=True)
    check(encode(types, values) == data)
    return [_map(f, v, True) for f, v in zip(fields, values, strict=True)]


def calldata(name, *args):
    method = FUNCTIONS[name, len(args)]
    return _hex(_selector(method) + _pack(method["inputs"], args))


def result(name, args, data):
    values = _unpack(FUNCTIONS[name, len(args)]["outputs"], data)
    return values[0] if len(values) == 1 else values


def event(log):
    topics = log["topics"]
    item = EVENTS[topics[0]]
    indexed = [i for i in item["inputs"] if i["indexed"]]
    data = [i for i in item["inputs"] if not i["indexed"]]
    check(len(topics) == len(indexed) + 1)
    args = {i["name"]: _unpack([i], t)[0] for i, t in zip(indexed, topics[1:], strict=True)}
    args.update({i["name"]: v for i, v in zip(data, _unpack(data, log["data"]), strict=True)})
    return item["name"], args


def error(data):
    item = ERRORS[data[:10]]
    return item["name"], _unpack(item["inputs"], "0x" + data[10:])
