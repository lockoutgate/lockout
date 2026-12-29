import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { withAnvil } from './src/anvil.mjs';
import { adapter } from './src/agents.mjs';
import { compile } from './src/compile.mjs';
import { START, example, openInvite } from './src/day.mjs';
import { matrix } from './src/matrix.mjs';
import { prepare, save, verify } from './src/results.mjs';

const usage = [
  'node bench/run.mjs [--out DIR] [--agent FILE.mjs] [--invite FRAGMENT]',
  'node bench/run.mjs --verify DIR',
].join('\n');

async function main() {
  const { values, tokens } = parseArgs({ tokens: true, options: {
    out: { type: 'string' }, agent: { type: 'string' }, invite: { type: 'string' },
    verify: { type: 'string' }, help: { type: 'boolean' },
  } });
  if (values.help) return console.log(usage);
  assert(Object.keys(values).length === tokens.length && Object.values(values).every(Boolean), 'Duplicate or empty option');
  if (values.verify) {
    assert.equal(tokens.length, 1, 'Use --verify alone');
    const summary = await verify(resolve(values.verify), compile());
    console.log('Verified ' + summary.runs + ' runs, ' + summary.independentGates + ' buy gates and ' +
      (summary.strategyM3Checked + summary.setupM3Checked) + ' buy receipts.');
    return;
  }
  const invite = (values.invite ?? example).replace(/^https:\/\/lockout\.exchange\/(?=#lock\?invite=)/, '');
  openInvite(invite, START);
  const dir = resolve(values.out ?? 'bench-results');
  prepare(dir);
  const build = compile();
  const extra = values.agent && await adapter(values.agent);
  const options = { invite, adapterSha256: extra?.hash ?? null };
  const { result, chain } = await withAnvil(async (rpc, chain) => ({
    result: await matrix(build, rpc, options, extra?.createAgent), chain,
  }));
  const summary = save(dir, result, chain);
  await verify(dir, build);
  process.stdout.write(summary);
}

main().catch(error => {
  const label = error?.code === 'ERR_ASSERTION' ? error.message.split('\n')[0] : null;
  const reason = label && /^[a-zA-Z0-9 #.,()_-]{1,100}$/.test(label) ? label :
    error?.code?.startsWith('ERR_PARSE_ARGS') ? usage : 'Check local inputs, tools and adapter.';
  console.error('lockout-bench failed. ' + reason);
  process.exitCode = 1;
});
