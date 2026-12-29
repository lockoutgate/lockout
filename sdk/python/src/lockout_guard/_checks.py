from functools import wraps
import re
from typing import Any

from eth_utils import to_checksum_address

FACTORY = "0x0d0Ec8F1FcE3b6c24dF96EaE6e321d170be90Ca2"
LENS = "0xc45C06d6241bd4A6AF90cEa61B4eaAf6DD90B334"
DELEGATE = "0xbF3E441f45BC29cf946052fD3FC574F9e1538c7b"
CODE_HASH = "0x32a6ecd51a4d62c39d792b89dabc7285298e3d3aab851d46f74a7fdfc2a5bf6f"
CHAIN_ID = 4663
ZERO = "0x" + "0" * 40
EMPTY = "0x" + "0" * 64
UNITS = {"usdgDecimals": 6, "shareDecimals": 18, "priceDecimals": 8}

MESSAGES = {
    "INPUT": "Check the required fields, types and units. Do not add fields.",
    "ACCOUNT": "Use an account created by the lockout v2 factory on chain 4663.",
    "CHAIN": "The chain, contract or account identity could not be verified.",
    "BLOCK": "The block changed or was unavailable. Read the state again.",
    "RPC": "The RPC did not return a verifiable response.",
    "DATA": "The contract data did not match the expected state.",
    "TICKER": "Use one unique listed ASCII ticker from markets.",
    "POOL": "Use a listed pool for this stock.",
    "GRANT": "Check the current session, grant ID and candidate in scoped buy status.",
    "PREVIEW": "Obtain a new positive One buy preview on this client before executing.",
    "CHANGED": "The order or expected share amount changed. Preview the choice again.",
    "KEY": "Use the separate local executor file for this grant.",
    "DISABLED": "This client can only read and simulate.",
    "GAS": "Check the gas estimate and executor ETH balance.",
    "NONCE": "Resolve earlier executor transactions before signing.",
    "ATTEMPT": "A send may already exist or the local record is unavailable. Check the record before taking any action.",
    "UNCONFIRMED": "Check this transaction hash again. Do not resend.",
    "HALT": "Gate 05 would stop buys and consume the grant for zero shares.",
    "STOP": "Gate 05 would stop buys without a fill.",
}


class LockoutError(Exception):
    def __init__(self, code: str):
        self.code = code if code in MESSAGES else "DATA"
        super().__init__(MESSAGES[self.code])


def check(ok: Any, code: str = "DATA") -> None:
    if not ok:
        raise LockoutError(code)


def safe(fn):
    @wraps(fn)
    def guarded(*args, **kwargs):
        try:
            return fn(*args, **kwargs)
        except LockoutError as exc:
            code = exc.code
        except TypeError:
            code = "INPUT"
        except Exception:
            code = "DATA"
        # Build a new exception outside the handler. No transport or signer cause.
        raise LockoutError(code)

    return guarded


def matches(pattern: str, x: Any) -> bool:
    return type(x) is str and re.fullmatch(pattern, x) is not None


def address(x: Any, code: str = "DATA") -> str:
    check(matches(r"0x[0-9a-fA-F]{40}", x) and x != ZERO, code)
    result = to_checksum_address(x)
    check(x == result or matches(r"0x(?:[a-f0-9]{40}|[A-F0-9]{40})", x), code)
    return result


def word(x: Any) -> bool:
    return matches(r"0x[0-9a-f]{64}", x)


def identifier(x: Any) -> str:
    check(word(x) and x != EMPTY, "INPUT")
    return x


def quantity(x: Any) -> int:
    check(matches(r"0x(?:0|[1-9a-f][0-9a-f]{0,63})", x), "RPC")
    return int(x, 16)


def decimal(x: Any, bits: int = 256, positive: bool = False) -> int:
    check(matches(r"(?:0|[1-9][0-9]{0,77})", x), "INPUT")
    n = int(x)
    check(n < 1 << bits and (not positive or n > 0), "INPUT")
    return n


def ticker(x: Any) -> bool:
    return matches(r"(?!0[xX])[A-Za-z0-9][A-Za-z0-9._-]{0,31}", x)


def choice(x: Any) -> str:
    check(type(x) is str and x in ("0", "1", "2"), "INPUT")
    return x


def unique(xs) -> None:
    check(len(set(xs)) == len(xs))
