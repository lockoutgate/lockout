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
  assert.equal(names.length, 7);
  assert.deepEqual([...new Set(names)].sort(), [...new Set(body.match(/LOCKOUT_[A-Z_]+/g))].sort());
  assert.doesNotMatch(source, /clawdbot|requires:|license:/i);
  assert(body.trim().split(/\s+/).length >= 45);
  assert(body.replace(/\s/g, '').length >= 260);
});
