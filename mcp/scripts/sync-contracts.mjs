import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';

const origin = new URL('../../contracts/', import.meta.url);
const target = new URL('../src/contracts/', import.meta.url);
const names = ['LockoutAccount.json', 'LockoutFactory.json', 'LockoutLens.json', 'gate-lines.json'];
const check = process.argv[2] === '--check';
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

await mkdir(target, { recursive: true });
for (const name of names) {
  const input = await readFile(new URL(name.endsWith('-lines.json') ? name : 'abi/' + name, origin));
  const output = new URL(name, target);
  if (check) {
    if (digest(await readFile(output)) !== digest(input)) throw new Error('Contract artifact mismatch: ' + name);
  } else {
    await writeFile(output, input);
  }
  console.log(name, digest(input));
}
