"""Private socket peer for the local coordinator."""

import json
import os
import socket
import struct
import sys

from lockout_guard import Lockout


def require(condition):
    if not condition:
        raise ValueError()


def main():
    require(len(sys.argv) == 1)
    with socket.socket(fileno=3) as channel:
        require(channel.family == socket.AF_UNIX)
        if hasattr(socket, "SO_PEERCRED"):
            pid, uid, _ = struct.unpack("3i", channel.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
            require(pid == os.getppid() and uid == os.getuid())
        channel.settimeout(45)
        with channel.makefile("rb") as stream:
            def receive():
                line = stream.readline(32768)
                require(line.endswith(b"\n"))
                return json.loads(line)

            def send(value):
                channel.sendall(json.dumps(value, separators=(",", ":"), allow_nan=False).encode() + b"\n")

            item = receive()
            port = item["localPort"]
            require(type(port) is int and 0 < port <= 65535)
            action = item["action"]
            base = {"account", "localPort", "action"}
            enabled = action in ("execute", "confirm")
            require(enabled == ("LOCKOUT_EXECUTOR_KEY_FILE" in os.environ))
            client = Lockout(item["account"], local_port=port, executor=enabled)
            if action == "confirm":
                require(set(item) == base | {"txHash"})
                send(client.confirm_scoped_buy(item["txHash"]))
                return
            if action == "status":
                require(set(item) == base)
                send(client.scoped_buy_status())
                return

            require(action in ("preview", "execute") and set(item) == base | {"selection"})
            s = item["selection"]
            require(set(s) == {"sessionId", "grantId", "choice"})
            preview = client.scoped_buy_preview(s["sessionId"], s["grantId"], s["choice"])
            ticket = preview.pop("previewId")
            send(preview)
            if enabled:
                require(preview["canExecute"] and preview["executorMatches"] and ticket)
                require(preview["outcome"] == "BUY" and int(preview["expectedSharesOut"]) > 0)
                require(receive() == "send")
                send(client.execute_scoped_buy(ticket))


if __name__ == "__main__":
    try:
        main()
    except Exception:
        sys.exit(1)
