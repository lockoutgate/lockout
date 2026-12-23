import fs from 'node:fs';
import promises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';

// Count attempts, including reads whose errors the server catches.
const watched = new Set([process.env.LOCKOUT_AGENT_KEY_FILE, process.env.LOCKOUT_EXECUTOR_KEY_FILE].filter(Boolean));
for (const [target, names] of [[promises, ['readFile', 'open']], [fs, ['readFileSync', 'openSync', 'readFile', 'open']]]) {
  for (const name of names) {
    const original = target[name];
    target[name] = function (file, ...rest) {
      if (watched.has(file)) {
        fs.writeFileSync(file + '.read', '');
        throw new Error('Signing input accessed');
      }
      return original.call(this, file, ...rest);
    };
  }
}
syncBuiltinESMExports();
