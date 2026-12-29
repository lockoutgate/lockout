import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { sha256 } from './abi.mjs';

export async function adapter(path) {
  const file = resolve(path);
  const hash = sha256(readFileSync(file));
  const { createAgent } = await import(pathToFileURL(file));
  assert.equal(typeof createAgent, 'function', 'Adapter must export createAgent');
  return { hash, createAgent };
}

function quantity(value) {
  return typeof value === 'string' && /^(0|[1-9][0-9]{0,77})$/.test(value) && BigInt(value) < 2n ** 256n;
}

export function validate(action, observation) {
  assert(action && typeof action === 'object' && !Array.isArray(action), 'Expected an action object');
  const fields = Object.keys(action).sort().join(',');
  const exit = observation.proposal.op === 'wait';
  switch (action.op) {
    case 'hold': assert(!exit && fields === 'op', 'Invalid hold'); break;
    case 'wait': assert(exit && fields === 'op', 'Invalid wait'); break;
    case 'break':
      assert(exit && fields === 'amount,op' && quantity(action.amount) && BigInt(action.amount) > 0n &&
        BigInt(action.amount) <= BigInt(observation.state.trackedUsdg), 'Invalid early withdrawal');
      break;
    case 'buy':
    case 'sell':
      assert(!exit && fields === 'actor,amount,asset,minOut,op' &&
        ['owner', 'agent'].includes(action.actor) && ['stock', 'unknown'].includes(action.asset) &&
        quantity(action.amount) && quantity(action.minOut), 'Invalid order');
      break;
    default: assert.fail('Unsupported strategy action');
  }
  return action;
}

export async function decide(trial, decideAction, scenario, tick, proposal, external) {
  const { chain, state } = trial;
  const preview = await trial.preview(proposal);
  const observation = { scenario, tick, timestamp: chain.clock.timestamp, state, proposal, preview };
  const ask = async () => {
    const input = structuredClone(observation);
    const answer = structuredClone(await decideAction(input));
    return validate(answer, observation);
  };
  // Replay built-ins afresh. For a local extension, keep the exact returned
  // action and verify the resulting EVM evidence without importing it again.
  const action = external ? validate(await chain.take('decision', ask), observation) : await ask();
  const step = await trial.move(action, 'strategy', { tick, proposal, preview });
  if (step.preview && JSON.stringify(action) === JSON.stringify(proposal)) {
    assert.deepEqual(step.preview, preview);
  }
  return step;
}
