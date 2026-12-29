from dataclasses import dataclass
import json
import os
from os import getenv
import stat
from threading import Lock

from eth_account import Account
from eth_utils import keccak

from ._chain import Snapshot, canonical
from ._checks import (
    CHAIN_ID, DELEGATE, LockoutError, address, check, choice, decimal, identifier, matches, quantity,
)
from ._grant import simulate
from ._receipt import confirm, uncertain
from ._rpc import parse_json


@dataclass(frozen=True, repr=False, slots=True)
class Executor:
    path: str
    address: str


def _private_file(path, limit):
    check(os.path.isabs(path) and os.path.realpath(path) == path and stat.S_ISREG(os.lstat(path).st_mode), "KEY")
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        info = os.fstat(fd)
        check(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and info.st_nlink == 1 and
              0 < info.st_size <= limit and stat.S_IMODE(info.st_mode) in (0o400, 0o600), "KEY")
        data = os.read(fd, limit + 1)
        check(len(data) == info.st_size, "KEY")
        return data
    finally:
        os.close(fd)


def _signer(path):
    try:
        raw = _private_file(path, 68).decode("ascii")
        check(matches(r"0x[0-9a-fA-F]{64}(?:\r?\n)?", raw), "KEY")
        return Account.from_key(raw[:66])
    except Exception:
        pass
    raise LockoutError("KEY")


def local_executor():
    path = getenv("LOCKOUT_EXECUTOR_KEY_FILE")
    check(path, "KEY")
    return Executor(path, _signer(path).address)


def _ledger(ex, create):
    folder = os.path.join(os.path.dirname(ex.path), ".lockout-guard")
    if create:
        os.makedirs(folder, mode=0o700, exist_ok=True)
    st = os.lstat(folder)
    check(os.path.realpath(folder) == folder and stat.S_ISDIR(st.st_mode) and
          st.st_uid == os.getuid() and stat.S_IMODE(st.st_mode) == 0o700, "ATTEMPT")
    return folder


def recorded(ex, account, tx_hash):
    try:
        folder = _ledger(ex, False)
        row = parse_json(_private_file(os.path.join(folder, tx_hash + ".json"), 4096))
        check(type(row) is dict and set(row) == {
            "txHash", "nonce", "gasLimit", "maxFeePerGas", "blockNumber", "account", "owner", "executor",
            "sessionId", "revision", "grantId", "expiresAt", "unlockAt", "usdgIn", "choice", "stock", "poolRef",
            "minSharesOut", "expectedSharesOut",
        })
        check(row["txHash"] == tx_hash and row["account"] == account and row["executor"] == ex.address)
        address(row["owner"])
        address(row["stock"])
        identifier(row["grantId"])
        identifier(row["poolRef"])
        choice(row["choice"])
        for field in ("sessionId", "revision", "expiresAt", "unlockAt"):
            decimal(row[field], 64, True)
        for field in ("gasLimit", "maxFeePerGas", "blockNumber", "usdgIn", "minSharesOut", "expectedSharesOut"):
            decimal(row[field], 256, True)
        decimal(row["nonce"], 64)
        return row
    except Exception:
        pass
    raise LockoutError("ATTEMPT")


def _write_once(path, text):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        data = text.encode("ascii")
        check(os.write(fd, data) == len(data), "ATTEMPT")
        os.fsync(fd)
    finally:
        os.close(fd)


# Both runtimes reserve the same files before signing. An interruption leaves them closed.
_lock = Lock()
_active = set()
_attempts = set()


def reserved(ex, grant_id):
    name = "grant-" + grant_id
    with _lock:
        if name in _attempts:
            return True
    try:
        os.lstat(os.path.join(_ledger(ex, False), name))
        return True
    except FileNotFoundError:
        return False
    except (OSError, LockoutError):
        return True


def _sign(ex, order, data, block, nonce, gas, fee):
    files = []
    code = "ATTEMPT"
    try:
        folder = _ledger(ex, True)
        account = _signer(ex.path)
        check(account.address == ex.address == order["executor"], "KEY")
        names = ("grant-" + order["grantId"], f"nonce-{ex.address.lower()}-{nonce}")
        for name in names:
            with _lock:
                check(name not in _attempts, "ATTEMPT")
            path = os.path.join(folder, name)
            _write_once(path, block + "\n")
            files.append(path)
        signed = account.sign_transaction({
            "type": 2, "chainId": CHAIN_ID, "to": DELEGATE, "value": 0, "data": data,
            "gas": gas, "nonce": nonce, "maxFeePerGas": fee, "maxPriorityFeePerGas": 0,
        })
        tx_hash = "0x" + keccak(signed.raw_transaction).hex()
        record = {**order, "blockNumber": block, "nonce": str(nonce), "gasLimit": str(gas),
                  "maxFeePerGas": str(fee), "txHash": tx_hash}
        _write_once(os.path.join(folder, tx_hash + ".json"), json.dumps(record, separators=(",", ":")) + "\n")
        fd = os.open(folder, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
        with _lock:
            _attempts.update(names)
        return record, "0x" + signed.raw_transaction.hex()
    except Exception as exc:
        if isinstance(exc, LockoutError) and exc.code == "KEY":
            code = "KEY"
        for path in files:
            try:
                os.unlink(path)
            except OSError:
                pass
    raise LockoutError(code)


def _submit(rpc, ex, ticket):
    _, order, head = ticket
    account, executor = order["account"], order["executor"]
    check(executor == ex.address and executor not in (order["owner"], account, DELEGATE), "KEY")
    picked = order["sessionId"], order["grantId"], order["choice"]
    initial = Snapshot(rpc, account)
    check(int(initial.block, 16) >= int(head["number"], 16) and initial.now >= int(head["timestamp"], 16), "BLOCK")
    canonical(rpc, head["number"], head)
    preview, before, call = simulate(initial, picked)
    check(before == order and preview["outcome"] == "BUY", "CHANGED")
    estimate, price, count = rpc.batch([
        ("eth_estimateGas", [call, initial.block]), ("eth_gasPrice", []),
        ("eth_getTransactionCount", [executor, initial.block]),
    ])
    gas = (quantity(estimate) * 125 + 99) // 100
    fee = 2 * quantity(price)
    nonce = quantity(count)
    check(quantity(estimate) >= 21_000 and gas <= 1_500_000 and 0 < fee < 1 << 256, "GAS")
    check(nonce < 1 << 53, "NONCE")
    initial.stable(True)
    s = Snapshot(rpc, account)
    check(s.now >= initial.now and int(s.block, 16) >= int(initial.block, 16) and
          (s.block != initial.block or s.head["hash"] == initial.head["hash"]), "BLOCK")
    fixed, pending, current, balance, available = rpc.batch([
        ("eth_getTransactionCount", [executor, tag]) for tag in (s.block, "pending", "latest")
    ] + [("eth_getBalance", [executor, s.block]), ("eth_getBalance", [executor, "pending"])])
    check(fixed == pending == current == count, "NONCE")
    check(quantity(balance) >= gas * fee and quantity(available) >= gas * fee, "GAS")
    result, after, final_call = s.stable(simulate(s, picked))
    check(result["outcome"] == "BUY" and after == order and final_call == call and len(call["data"]) == 266, "CHANGED")
    record, raw = _sign(ex, after, final_call["data"], s.identity["blockNumber"], nonce, gas, fee)
    try:
        returned = rpc.request("eth_sendRawTransaction", [raw])
        if returned != record["txHash"]:
            return uncertain(record)
        return confirm(rpc, record, wait=True)
    except Exception:
        return uncertain(record)


def execute(rpc, ex, ticket):
    with _lock:
        check(ex.address not in _active, "ATTEMPT")
        _active.add(ex.address)
    try:
        return _submit(rpc, ex, ticket)
    finally:
        with _lock:
            _active.discard(ex.address)
