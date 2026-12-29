from langchain_core.tools import StructuredTool

from . import Lockout
from ._tools import definitions, input_model, invoke


class _StrictTool(StructuredTool):
    @property
    def tool_call_schema(self):
        return self.args_schema

    def _to_args_and_kwargs(self, tool_input, tool_call_id):
        # StructuredTool otherwise discards all fields on a no-argument tool.
        self.args_schema.model_validate(tool_input)
        return super()._to_args_and_kwargs(tool_input, tool_call_id)


def _build(client, name, description, params):
    def call(**kwargs):
        return invoke(client, name, kwargs)

    return _StrictTool.from_function(
        func=call, name=name, description=description, args_schema=input_model(name, params),
        infer_schema=False,
    )


def langchain_tools(client: Lockout):
    return [_build(client, *spec) for spec in definitions(client)]


def langgraph_node(client: Lockout):
    from langgraph.prebuilt import ToolNode

    return ToolNode(langchain_tools(client))
