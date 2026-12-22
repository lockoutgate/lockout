#!/usr/bin/env node
import { json, localRPC } from '../lib/chain.mjs';
import { run } from '../lib/request.mjs';

try {
  const result = await run(localRPC(), process.argv.slice(2));
  console.log(json(result));
  if (result.outcome === 'UNCONFIRMED') process.exitCode = 2;
  if (result.outcome === 'REVERTED') process.exitCode = 3;
} catch (error) {
  console.error(json({ outcome: 'BLOCKED', reason: error.message }));
  process.exitCode = 1;
}
