from typing import Literal

from agents import function_tool

from . import Lockout
from ._rpc import parse_json
from ._tools import definitions, failure, invoke, validate


def _guard(tool, params):
    native = tool.on_invoke_tool
    for p in params:
        tool.params_json_schema["properties"][p["key"]]["description"] = p["description"]

    async def checked(ctx, raw):
        try:
            validate(tool.name, parse_json(raw))
        except Exception:
            return failure()
        return await native(ctx, raw)

    tool.on_invoke_tool = checked
    return tool


def openai_tools(client: Lockout):
    specs = {name: (desc, params) for name, desc, params in definitions(client)}

    def options(name):
        return dict(name_override=name, description_override=specs[name][0], strict_mode=True,
                    use_docstring_info=False, failure_error_function=lambda _ctx, _e: failure())

    @function_tool(**options("lockout_markets"))
    def markets() -> str:
        return invoke(client, "lockout_markets", {})

    @function_tool(**options("lockout_account_state"))
    def account_state() -> str:
        return invoke(client, "lockout_account_state", {})

    @function_tool(**options("lockout_preview_buy"))
    def preview_buy(ticker: str, usdgIn: str, minSharesOut: str, poolRef: str | None) -> str:
        return invoke(client, "lockout_preview_buy", {
            "ticker": ticker, "usdgIn": usdgIn, "minSharesOut": minSharesOut, "poolRef": poolRef,
        })

    @function_tool(**options("lockout_scoped_buy_status"))
    def scoped_buy_status(sessionId: str | None) -> str:
        return invoke(client, "lockout_scoped_buy_status", {"sessionId": sessionId})

    @function_tool(**options("lockout_scoped_buy_preview"))
    def scoped_buy_preview(sessionId: str, grantId: str, choice: Literal["0", "1", "2"]) -> str:
        return invoke(client, "lockout_scoped_buy_preview", {"sessionId": sessionId, "grantId": grantId, "choice": choice})

    tools = [markets, account_state, preview_buy, scoped_buy_status, scoped_buy_preview]
    if client.execution_enabled:
        @function_tool(**options("lockout_execute_scoped_buy"))
        def execute_scoped_buy(previewId: str) -> str:
            return invoke(client, "lockout_execute_scoped_buy", {"previewId": previewId})

        tools.append(execute_scoped_buy)
    return [_guard(tool, specs[tool.name][1]) for tool in tools]
