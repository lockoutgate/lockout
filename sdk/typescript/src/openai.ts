import { tool } from '@openai/agents';
import type { Lockout } from './index.js';
import { parseJson } from './rpc.js';
import { schema } from './schema.js';
import { definitions, invalid, invoke, validate } from './tools.js';

export function openaiTools(client: Lockout) {
  return definitions(client).map(def => {
    const fn = tool({
      name: def.name,
      description: def.description,
      parameters: schema(def),
      strict: true,
      execute: input => invoke(client, def, input),
      errorFunction: invalid,
    });
    const native = fn.invoke;
    fn.invoke = async (context, input, details) => {
      try { validate(def, parseJson(input)); } catch { return invalid(); }
      return native(context, input, details);
    };
    return fn;
  });
}
