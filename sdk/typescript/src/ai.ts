import { tool, type Tool } from 'ai';
import type { Lockout } from './index.js';
import { schema } from './schema.js';
import { definitions, invoke, type Args, type Definition } from './tools.js';

function build(client: Lockout, def: Definition): Tool<Args, string> {
  return tool({
    description: def.description,
    inputSchema: schema(def),
    execute: input => invoke(client, def, input),
  });
}

export function aiTools(client: Lockout): Record<string, ReturnType<typeof build>> {
  return Object.fromEntries(definitions(client).map(def => [def.name, build(client, def)]));
}
