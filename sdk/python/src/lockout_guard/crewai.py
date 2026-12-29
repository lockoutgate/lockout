from crewai.tools import BaseTool

from . import Lockout
from ._checks import MESSAGES
from ._rpc import parse_json
from ._tools import definitions, failure, input_model, invoke


def _arguments(raw):
    if isinstance(raw, str):
        try:
            raw = parse_json(raw)
        except Exception:
            raw = None
    if type(raw) is not dict:
        raise ValueError(MESSAGES["INPUT"])
    return raw


def _build(client, name, description, params):
    class LockoutTool(BaseTool):
        def _run(self, *args, **kwargs) -> str:
            return failure() if args else invoke(client, name, kwargs)

        def to_structured_tool(self):
            tool = super().to_structured_tool()
            parse = tool._parse_args
            # Both invoke and ainvoke accept raw JSON. Keep duplicate keys visible to our parser.
            tool._parse_args = lambda raw_args: parse(_arguments(raw_args))
            return tool

    return LockoutTool(name=name, description=description, args_schema=input_model(name, params),
                       cache_function=lambda *args, **kwargs: False)


def crewai_tools(client: Lockout):
    return [_build(client, *spec) for spec in definitions(client)]
