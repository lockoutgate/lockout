from . import Lockout
from ._checks import check
from ._tools import definitions, invoke, parameters


def _handler(client, name):
    def handle(args, **_context):
        return invoke(client, name, args)

    return handle


def register_hermes(client: Lockout, registry=None):
    if registry is None:
        from tools.registry import registry
    specs = list(definitions(client))
    check(not any(registry.get_entry(name) for name, _, _ in specs), "INPUT")
    for name, description, params in specs:
        schema = {"name": name, "description": description, "parameters": parameters(params)}
        registry.register(name=name, toolset="lockout", schema=schema, description=description,
                          handler=_handler(client, name))
    return [name for name, _, _ in specs]
