import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('skill metadata declares each setting without requiring it in the agent process', async () => {
  const source = await readFile(new URL('../skill/SKILL.md', import.meta.url), 'utf8');
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(source);
  assert(match);
  const [, header, body] = match;
  assert.match(header, /^name: lockout-mcp$/m);
  const description = /^description: (.+)$/m.exec(header);
  assert(description && description[1].length <= 1024);
  assert.match(header, /^metadata:\n  openclaw:\n    homepage: https:\/\/github\.com\/lockoutgate\/lockout\n    envVars:$/m);
  const names = [...header.matchAll(/^      - name: (LOCKOUT_[A-Z_]+)$/gm)].map(([, name]) => name);
  assert.equal(names.length, 8);
  const flags = [...header.matchAll(/^      - name: (LOCKOUT_[A-Z_]+)\n        required: (true|false)$/gm)];
  assert.deepEqual(flags.map(([, name]) => name), names);
  assert.deepEqual(flags.filter(([, , value]) => value === 'true').map(([, name]) => name), ['LOCKOUT_ACCOUNT']);
  assert.deepEqual(names.slice().sort(), ['LOCKOUT_ACCOUNT', 'LOCKOUT_AGENT_KEY_FILE', 'LOCKOUT_EXECUTOR_KEY_FILE', 'LOCKOUT_FACTORY',
    'LOCKOUT_LENS', 'LOCKOUT_RPC_FALLBACK', 'LOCKOUT_RPC_URL', 'LOCKOUT_TX_JOURNAL']);
  assert.match(body, /Set only `LOCKOUT_ACCOUNT` on `lockout-mcp@0\.5\.0`.*preview orders/);
  assert.match(body, /To pin a deployment, set `LOCKOUT_FACTORY` and `LOCKOUT_LENS` together.*v1 or v2 pair/);
  assert.match(body, /For agent buys and sells, set `LOCKOUT_AGENT_KEY_FILE`/);
  assert.match(body, /only on local stdio with `LOCKOUT_EXECUTOR_KEY_FILE`/);
  for (const word of ['scoped_buy_status', 'scoped_buy_preview', 'scoped_buy_execute', 'UNCONFIRMED',
    'NOT_SENT', 'zero shares', 'Never retry automatically', '0xbF3E441f45BC29cf946052fD3FC574F9e1538c7b']) {
    assert(body.includes(word));
  }
  assert.doesNotMatch(source, /\u2014|set `LOCKOUT_FACTORY`, `LOCKOUT_LENS` and `LOCKOUT_ACCOUNT`/);
  assert.deepEqual([...new Set(names)].sort(), [...new Set(body.match(/LOCKOUT_[A-Z_]+/g))].sort());
  assert.doesNotMatch(source, /clawdbot|requires:|license:/i);
  assert(body.trim().split(/\s+/).length >= 45);
  assert(body.replace(/\s/g, '').length >= 260);
});
