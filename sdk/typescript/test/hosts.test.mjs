import assert from 'node:assert/strict';
import test from 'node:test';
import { asSchema } from 'ai';
import { Agent, RunContext, setTracingDisabled } from '@openai/agents';
import { actionToJsonSchema, AgentRuntime, validateToolArgs } from '@elizaos/core';
import { Lockout } from 'lockout-sdk';
import { aiTools } from 'lockout-sdk/ai';
import { elizaActions } from 'lockout-sdk/eliza';
import { openaiTools } from 'lockout-sdk/openai';

setTracingDisabled(true);
const c = new Lockout({ account: '0x' + '1'.repeat(40), localPort: 8545 });

function schema(sc) {
  assert.equal(sc.additionalProperties, false);
  assert.deepEqual(Object.keys(sc.properties).sort(), [...sc.required ?? []].sort());
}

test('AI SDK keeps null distinct from a missing session ID', async () => {
  const tools = aiTools(c);
  assert.equal(Object.keys(tools).length, 5);
  assert(!tools.lockout_execute_scoped_buy);
  for (const t of Object.values(tools)) schema(asSchema(t.inputSchema).jsonSchema);
  const input = asSchema(tools.lockout_scoped_buy_status.inputSchema);
  assert((await input.validate({ sessionId: null })).success);
  for (const bad of [{}, { sessionId: 1 }, { sessionId: '1', rpc: 'other' }]) {
    assert(!(await input.validate(bad)).success);
  }
});

test('OpenAI tools reject duplicate and extra fields before execution', async () => {
  const agent = new Agent({ name: 'Local', tools: openaiTools(c) });
  assert.equal(agent.tools.length, 5);
  assert(!agent.tools.some(t => t.name === 'lockout_execute_scoped_buy'));
  for (const t of agent.tools) { assert(t.strict); schema(t.parameters); }
  const tool = agent.tools.find(t => t.name === 'lockout_scoped_buy_status');
  for (const raw of ['{}', '{"sessionId":1}', '{"sessionId":"1","sessionId":"2"}', '{"sessionId":null,"data":"x"}']) {
    assert.equal(JSON.parse(await tool.invoke(new RunContext({}), raw)).error, 'INPUT');
  }
});

test('ElizaOS registers read actions and validates named parameters', async () => {
  const runtime = new AgentRuntime({ character: { name: 'Local', bio: [] }, disableBasicCapabilities: true });
  for (const action of elizaActions(c)) runtime.registerAction(action);
  assert.equal(runtime.actions.length, 5);
  assert(!runtime.actions.some(t => t.name === 'LOCKOUT_EXECUTE_SCOPED_BUY'));
  for (const action of runtime.actions) schema(actionToJsonSchema(action));
  const status = runtime.actions.find(a => a.name === 'LOCKOUT_SCOPED_BUY_STATUS');
  assert(validateToolArgs(status, { sessionId: null }).valid);
  assert(!validateToolArgs(status, {}).valid);
  const bad = { parameters: { sessionId: '1', data: '0x' } };
  assert(!await status.validate(runtime, {}, undefined, bad));
  assert(!(await status.handler(runtime, {}, undefined, bad)).success);
});
