// Start an isolated market, with either an order ready to review or a fresh owner for the browser.
import { writeFileSync } from 'node:fs';
import { setup } from './chain.mjs';
import { json, requireThat } from '../lib/chain.mjs';

const mode = process.argv[2];
requireThat(process.argv.length === 3 && ['order', 'web'].includes(mode), 'Choose order or web');
const s = await setup();
try {
  const info = { port: s.port, owner: s.owner, executor: s.executor, pin: s.pin };
  if (mode === 'order') {
    const { account, grant } = await s.open();
    Object.assign(info, { account, session: '1', grant });
  } else {
    info.config = await s.webConfig();
  }
  s.save();
  if (info.config) writeFileSync(new URL('../local/web.json', import.meta.url), json(info.config) + '\n', { mode: 0o600 });
  console.log(json(info));
  await new Promise(resolve => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
} finally {
  await s.stop();
}
