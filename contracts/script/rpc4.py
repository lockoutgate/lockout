#!/usr/bin/env python3
"""Forward read-only JSON-RPC requests over a persistent IPv4 connection."""
import argparse
import http.client
import json
import os
import socket
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

READ_METHODS = {
    "eth_chainId", "eth_blockNumber", "eth_getBlockByNumber", "eth_getBlockByHash",
    "eth_getTransactionCount", "eth_getBalance", "eth_getCode", "eth_getStorageAt",
    "eth_getProof", "eth_getLogs", "eth_call", "eth_simulateV1", "net_version",
    "web3_clientVersion", "eth_getBlockReceipts", "eth_getTransactionReceipt",
    "eth_getTransactionByHash", "eth_feeHistory", "eth_gasPrice", "eth_blobBaseFee",
    "eth_maxPriorityFeePerGas", "eth_syncing", "eth_getAccount",
}


def ipv4_connection(address, timeout=30, source_address=None, **kwargs):
    host, port = address
    last_error = None
    for _, kind, protocol, _, remote in socket.getaddrinfo(host, port, socket.AF_INET, socket.SOCK_STREAM):
        connection = socket.socket(socket.AF_INET, kind, protocol)
        connection.settimeout(timeout)
        try:
            if source_address:
                connection.bind(source_address)
            connection.connect(remote)
            return connection
        except OSError as failure:
            last_error = failure
            connection.close()
    raise OSError("IPv4 upstream unavailable") from last_error


class Upstream:
    def __init__(self, url, warm_empty_pool=False):
        self.url = urlsplit(url)
        self.connection = None
        self.lock = threading.RLock()
        self.cache = {}
        self.requests = 0
        self.bitmap_slots = {}
        if warm_empty_pool:
            from eth_hash.auto import keccak
            self.bitmap_slots = {
                "0x" + keccak((word % (1 << 256)).to_bytes(32, "big") + (6).to_bytes(32, "big")).hex(): word
                for word in range(-3466, 3467)
            }

    def send(self, payload):
        if isinstance(payload, list):
            return [self.send(call) for call in payload]
        calls = [payload]
        if any(call.get("method") not in READ_METHODS for call in calls):
            raise ValueError("Read-only RPC methods required")
        key = json.dumps((payload["method"], payload.get("params")), sort_keys=True)
        cacheable = len(calls) == 1 and calls[0]["method"] in {
            "eth_getCode", "eth_getStorageAt", "eth_getBalance", "eth_getTransactionCount", "eth_getProof",
        } and "latest" not in json.dumps(calls[0].get("params"))
        with self.lock:
            if cacheable and key not in self.cache:
                self._warm_bitmap(calls[0])
            if cacheable and key in self.cache:
                result = dict(self.cache[key])
                result["id"] = calls[0].get("id")
                return result
            for attempt in range(8):
                try:
                    if self.connection is None:
                        self.connection = http.client.HTTPSConnection(self.url.hostname, self.url.port or 443, timeout=30)
                        self.connection._create_connection = ipv4_connection
                    path = self.url.path or "/"
                    if self.url.query:
                        path += "?" + self.url.query
                    if self.requests < 20 or calls[0]["method"] == "eth_getProof":
                        print(f"Read {self.requests + 1}: {calls[0]['method']}", flush=True)
                    self.connection.request("POST", path, json.dumps(payload), {"Content-Type": "application/json"})
                    response = self.connection.getresponse()
                    data = response.read()
                    decoded = json.loads(data)
                    results = decoded if isinstance(decoded, list) else [decoded]
                    if response.status == 429 or any((item.get("error") or {}).get("code") == 429 for item in results):
                        time.sleep(min(attempt + 1, 5))
                        continue
                    if response.status != 200:
                        raise OSError(f"Upstream HTTP {response.status}")
                    self.requests += 1
                    if self.requests % 100 == 0:
                        print(f"IPv4 reads {self.requests}, cache entries {len(self.cache)}", flush=True)
                    if cacheable and "result" in decoded:
                        self.cache[key] = decoded
                    time.sleep(0.06)
                    return decoded
                except (OSError, ValueError, http.client.HTTPException):
                    if self.connection:
                        self.connection.close()
                    self.connection = None
                    time.sleep(min(attempt + 1, 5))
            raise OSError("Upstream retries exhausted")


    def _warm_bitmap(self, call):
        if call["method"] != "eth_getStorageAt":
            return
        address, slot, block = call["params"]
        if address.lower() != "0xb75d2d02b0ec3de50d32e40a4f1a8dae8acc4333" or slot not in self.bitmap_slots:
            return
        slots = list(self.bitmap_slots)
        # This code only returns sload(calldataload(offset)) for each calldata word.
        # The override applies to this read call and preserves the selected block's storage.
        reader = "0x6080604052348015600e575f5ffd5b505f5b3681101560245780355481526020016011565b50365ff3"
        response = self.send({
            "jsonrpc": "2.0", "id": 1, "method": "eth_call",
            "params": [
                {"to": address, "data": "0x" + "".join(candidate[2:] for candidate in slots), "gas": hex(30_000_000)},
                block, {address: {"code": reader}},
            ],
        })
        data = response.get("result", "")
        if len(data) != 2 + 64 * len(slots):
            error = response.get("error") or {}
            print(f"Storage read unavailable at {block}: {error.get('message')}", flush=True)
            return
        for index, canonical_slot in enumerate(slots):
            key = json.dumps(("eth_getStorageAt", [address, canonical_slot, block]), sort_keys=True)
            self.cache[key] = {
                "jsonrpc": "2.0", "id": 1, "result": "0x" + data[2 + 64 * index:2 + 64 * (index + 1)],
            }
        print(f"Cached {len(slots)} bitmap words from the selected block", flush=True)



def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=18476)
    parser.add_argument("--warm-empty-pool", action="store_true", help="Read bitmap words in one eth_call with a storage reader override (requires eth_hash)")
    args = parser.parse_args()
    urls = [os.environ.get("RHC_RPC_URL") or "https://rpc.mainnet.chain.robinhood.com"]
    fallback = os.environ.get("RHC_RPC_FALLBACK")
    if fallback and fallback not in urls:
        urls.append(fallback)
    upstreams = [Upstream(url, args.warm_empty_pool) for url in urls]

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        disable_nagle_algorithm = True

        def do_POST(self):
            try:
                payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                result = None
                for upstream in upstreams:
                    try:
                        result = upstream.send(payload)
                        break
                    except OSError:
                        continue
                if result is None:
                    raise OSError("Read-only upstreams unavailable")
                reply = json.dumps(result).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(reply)))
                self.end_headers()
                self.wfile.write(reply)
            except BrokenPipeError:
                pass
            except ValueError:
                self.send_error(400, "Invalid read-only JSON-RPC")
            except (OSError, KeyError):
                self.send_error(502, "Upstream unavailable")

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
