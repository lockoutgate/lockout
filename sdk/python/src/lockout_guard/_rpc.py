from http.client import HTTPResponse
from itertools import count
import json
import socket
import ssl
import time

from . import _abi
from ._checks import LockoutError, check, matches

_HOST = "rpc.mainnet.chain.robinhood.com"
_LIMIT = 12 * 1024 * 1024


def _unique(items):
    result = {}
    for key, value in items:
        check(key not in result, "RPC")
        result[key] = value
    return result


def _invalid(_):
    raise LockoutError("RPC")


def parse_json(raw):
    return json.loads(raw, object_pairs_hook=_unique, parse_constant=_invalid)


def _post(port, payload):
    """Use one IPv4 connection. Never follow a redirect or hand a signed body to a logger."""
    host = "127.0.0.1" if port else _HOST
    authority = f"{host}:{port}" if port else host
    data = json.dumps(payload, separators=(",", ":"), allow_nan=False).encode()
    header = (
        f"POST / HTTP/1.1\r\nHost: {authority}\r\nConnection: close\r\n"
        f"Content-Type: application/json\r\nContent-Length: {len(data)}\r\n\r\n"
    ).encode("ascii")
    end = time.monotonic() + 12
    target = socket.getaddrinfo(host, port or 443, socket.AF_INET, socket.SOCK_STREAM)[0][4]
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as raw:
        raw.settimeout(12)
        raw.connect(target)
        if port:
            sock = raw
        else:
            context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
            context.load_default_certs()
            sock = context.wrap_socket(raw, server_hostname=host)
        with sock:
            sock.sendall(header + data)
            with HTTPResponse(sock, debuglevel=0, method="POST") as response:
                response.begin()
                check(response.status == 200 and not response.getheader("content-encoding"), "RPC")
                size = response.length
                check(size is None or size <= _LIMIT, "RPC")
                result = bytearray()
                while not response.isclosed():
                    sock.settimeout(max(0.001, end - time.monotonic()))
                    part = response.read1(65536)
                    if not part:
                        break
                    result.extend(part)
                    check(len(result) <= _LIMIT and time.monotonic() < end, "RPC")
                check(size is None or size == len(result), "RPC")
    return parse_json(result.decode("utf-8"))


class Revert(Exception):
    def __init__(self, data):
        super().__init__()
        self.data = data


class Rpc:
    __slots__ = ("_serial", "_port")

    def __init__(self, port=None):
        check(port is None or (type(port) is int and 0 < port <= 65535), "INPUT")
        self._port = port
        self._serial = count(1)

    def batch(self, rows, simulation=False):
        results = []
        for start in range(0, len(rows), 32):
            calls = [
                {"jsonrpc": "2.0", "id": next(self._serial), "method": method, "params": params}
                for method, params in rows[start:start + 32]
            ]
            try:
                raw = _post(self._port, calls[0] if len(calls) == 1 else calls)
            except Exception:
                raw = None
            replies = [raw] if len(calls) == 1 else raw
            check(type(replies) is list and len(replies) == len(calls), "RPC")
            by_id = {}
            for r in replies:
                check(type(r) is dict and type(r.get("id")) is int and r["id"] not in by_id and
                      r.get("jsonrpc") == "2.0" and ("result" in r) != ("error" in r), "RPC")
                by_id[r["id"]] = r
            for call in calls:
                check(call["id"] in by_id, "RPC")
                reply = by_id[call["id"]]
                if "error" in reply:
                    error = reply["error"]
                    check(type(error) is dict and type(error.get("code")) is int, "RPC")
                    data = error.get("data", "0x")
                    if simulation and call["method"] == "eth_call" and matches(r"0x(?:[0-9a-f]{2})*", data) and (
                        error["code"] == 3 or (error["code"] == -32000 and len(data) >= 10)
                    ):
                        raise Revert(data)
                    raise LockoutError("RPC")
                results.append(reply["result"])
        return results

    def request(self, method, params=(), simulation=False):
        return self.batch([(method, params)], simulation)[0]

    def many(self, tag, calls):
        rows = [("eth_call", [{"to": to, "data": _abi.calldata(name, *args)}, tag]) for to, name, *args in calls]
        values = self.batch(rows)
        return [_abi.result(name, args, value) for (_, name, *args), value in zip(calls, values, strict=True)]
