from secrets import token_urlsafe
from threading import Lock

from . import _executor, _grant, _read, _receipt
from ._chain import Snapshot
from ._checks import CHAIN_ID, DELEGATE, FACTORY, LENS, LockoutError, address, check, decimal, identifier, safe
from ._rpc import Rpc

__all__ = ["Lockout", "LockoutError", "CHAIN_ID", "FACTORY", "LENS", "DELEGATE"]


class Lockout:
    __slots__ = ("__account", "__rpc", "__executor", "__ticket", "__sequence", "__lock")

    @safe
    def __init__(self, account: str, *, local_port: int | None = None, executor: bool = False):
        check(type(executor) is bool, "INPUT")
        self.__account = address(account, "ACCOUNT")
        check(self.__account not in (FACTORY, DELEGATE, LENS), "ACCOUNT")
        self.__rpc = Rpc(local_port)
        self.__executor = _executor.local_executor() if executor else None
        self.__ticket = None
        self.__sequence = 0
        self.__lock = Lock()

    @property
    def execution_enabled(self) -> bool:
        return self.__executor is not None

    @safe
    def markets(self) -> dict:
        s = Snapshot(self.__rpc, self.__account)
        return s.stable(_read.markets(s))

    @safe
    def account_state(self) -> dict:
        s = Snapshot(self.__rpc, self.__account)
        return s.stable(_read.account(s)[1])

    @safe
    def preview_buy(self, ticker: str, usdg_in: str, min_shares_out: str, pool_ref: str | None = None) -> dict:
        order = _read.buy_input(ticker, usdg_in, min_shares_out, pool_ref)
        s = Snapshot(self.__rpc, self.__account)
        return s.stable(_read.preview(s, order))

    @safe
    def scoped_buy_status(self, session_id: str | None = None) -> dict:
        requested = decimal(session_id, 64, True) if session_id is not None else None
        s = Snapshot(self.__rpc, self.__account)
        return s.stable(_grant.status(s, requested))

    @safe
    def scoped_buy_preview(self, session_id: str, grant_id: str, choice: str) -> dict:
        with self.__lock:
            self.__ticket = None
            self.__sequence += 1
            seq = self.__sequence
        picked = _grant.selection(session_id, grant_id, choice)
        s = Snapshot(self.__rpc, self.__account)
        prediction, order, _ = s.stable(_grant.simulate(s, picked))
        matches = self.__executor.address == order["executor"] if self.__executor else None
        with self.__lock:
            blocker = (
                "READ_ONLY" if not self.__executor else "WRONG_EXECUTOR" if not matches else
                prediction["outcome"] if prediction["outcome"] != "BUY" else
                "SUPERSEDED" if seq != self.__sequence else
                "ATTEMPT" if _executor.reserved(self.__executor, order["grantId"]) else None
            )
            enabled = blocker is None
            preview_id = "p_" + token_urlsafe(32) if enabled else None
            if preview_id:
                self.__ticket = (preview_id, order, s.head)
        return {**prediction, "executorMatches": matches, "executionBlocker": blocker,
                "canExecute": enabled, "previewId": preview_id}

    @safe
    def execute_scoped_buy(self, preview_id: str) -> dict:
        with self.__lock:
            ticket = self.__ticket
            self.__ticket = None
            self.__sequence += 1
        check(self.__executor, "DISABLED")
        check(ticket and type(preview_id) is str and ticket[0] == preview_id, "PREVIEW")
        return _executor.execute(self.__rpc, self.__executor, ticket)

    @safe
    def confirm_scoped_buy(self, tx_hash: str) -> dict:
        check(self.__executor, "DISABLED")
        record = _executor.recorded(self.__executor, self.__account, identifier(tx_hash))
        return _receipt.confirm(self.__rpc, record)
