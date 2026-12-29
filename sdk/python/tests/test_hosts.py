from importlib.util import find_spec
from unittest import TestCase, skipUnless

from lockout_guard import Lockout
from lockout_guard._rpc import parse_json


class Tools(TestCase):
    def setUp(self):
        self.client = Lockout("0x" + "1" * 40, local_port=8545)

    def schema(self, item):
        self.assertIs(item["additionalProperties"], False)
        self.assertEqual(set(item["properties"]), set(item.get("required", [])))

    @skipUnless(find_spec("agents"), "OpenAI Agents")
    def test_openai(self):
        import asyncio
        from agents import Agent, set_tracing_disabled
        from agents.tool_context import ToolContext
        from lockout_guard.openai import openai_tools

        set_tracing_disabled(True)
        agent = Agent(name="Local", tools=openai_tools(self.client))
        self.assertEqual(len(agent.tools), 5)
        for tool in agent.tools:
            self.assertTrue(tool.strict_json_schema)
            self.schema(tool.params_json_schema)
        status = agent.tools[3]
        for arg in ("{}", '{"sessionId":1}', '{"sessionId":"1","sessionId":"2"}', '{"sessionId":null,"data":"x"}'):
            ctx = ToolContext(context={}, tool_name=status.name, tool_call_id="local", tool_arguments=arg)
            text = asyncio.run(status.on_invoke_tool(ctx, arg))
            self.assertEqual(parse_json(text)["error"], "INPUT")

    @skipUnless(find_spec("langchain_core"), "LangChain")
    def test_langchain(self):
        from lockout_guard.langchain import langchain_tools

        tools = langchain_tools(self.client)
        self.assertEqual(len(tools), 5)
        for tool in tools:
            self.schema(tool.tool_call_schema.model_json_schema())
        self.assertRaises(ValueError, tools[0].invoke, {"account": "other"})
        self.assertRaises(ValueError, tools[3].invoke, {})
        tools[3].args_schema.model_validate({"sessionId": None})

    @skipUnless(find_spec("langgraph"), "LangGraph")
    def test_langgraph(self):
        from lockout_guard.langchain import langgraph_node

        tools = langgraph_node(self.client).tools_by_name
        self.assertEqual(len(tools), 5)
        self.assertNotIn("lockout_execute_scoped_buy", tools)
        for tool in tools.values():
            self.schema(tool.args_schema.model_json_schema())

    @skipUnless(find_spec("crewai"), "CrewAI")
    def test_crewai(self):
        import asyncio
        from unittest.mock import patch
        from lockout_guard.crewai import crewai_tools

        tools = [t.to_structured_tool() for t in crewai_tools(self.client)]
        self.assertEqual(len(tools), 5)
        for tool in tools:
            self.schema(tool.args_schema.model_json_schema())
        self.assertRaises(ValueError, tools[0].invoke, {"rpc": "other"})
        self.assertRaises(ValueError, tools[3].invoke, {})
        with patch.object(Lockout, "scoped_buy_status", return_value={"state": "NONE"}) as read:
            for raw in ('{"sessionId":"2","sessionId":null}', r'{"sessionId":"2","\u0073essionId":null}'):
                self.assertRaises(ValueError, tools[3].invoke, raw)
                self.assertRaises(ValueError, asyncio.run, tools[3].ainvoke(raw))
            read.assert_not_called()
            self.assertEqual(parse_json(tools[3].invoke('{"sessionId":null}')), {"state": "NONE"})
            read.assert_called_once_with(None)

    @skipUnless(find_spec("tools") and find_spec("tools.registry"), "Hermes Agent")
    def test_hermes(self):
        from tools.registry import ToolRegistry
        from lockout_guard.hermes import register_hermes

        registry = ToolRegistry()
        names = register_hermes(self.client, registry)
        self.assertEqual(len(names), 5)
        self.assertNotIn("lockout_execute_scoped_buy", names)
        for tool in registry.get_definitions(set(names)):
            self.schema(tool["function"]["parameters"])
        self.assertEqual(parse_json(registry.dispatch(names[0], {"data": "0x"}))["error"], "INPUT")
