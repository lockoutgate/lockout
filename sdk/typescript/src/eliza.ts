import { validateToolArgs, type Action, type ActionParameter } from '@elizaos/core';
import type { Lockout } from './index.js';
import { definitions, invalid, invoke, validate, type Definition } from './tools.js';

function action(client: Lockout, def: Definition): Action {
  const parameters = def.params.map(({ key, nullable, description }): ActionParameter => ({
    name: key, description, required: true,
    schema: nullable ? { anyOf: [{ type: 'string' }, { type: 'null' }] } :
      key === 'choice' ? { type: 'string', pattern: '^[012]$' } : { type: 'string' },
  }));
  function valid(input: unknown) {
    try {
      validate(def, input);
      return validateToolArgs(item, input).valid;
    } catch { return false; }
  }
  const item: Action = {
    name: def.name.toUpperCase(), description: def.description, parameters, allowAdditionalParameters: false,
    validate: async (_runtime, _message, _state, opts) => {
      if (opts?.parameterErrors) return false;
      return !opts || !('parameters' in opts) || valid(opts.parameters === undefined ? {} : opts.parameters);
    },
    handler: async (_runtime, _message, _state, opts) => {
      const input = opts?.parameters === undefined ? {} : opts.parameters;
      const text = !opts?.parameterErrors && valid(input) ? await invoke(client, def, input) : invalid();
      const data = JSON.parse(text);
      return { success: !data.error, text, data };
    },
  };
  return item;
}

export function elizaActions(client: Lockout): Action[] {
  return definitions(client).map(def => action(client, def));
}
