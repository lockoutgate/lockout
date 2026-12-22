import { join } from 'node:path';
import { address, hash, nodeIdentity, requireThat, verifyDeployment } from './chain.mjs';
import { preview, sessionNumber } from './order.mjs';
import { available, history, pending, record, reserve, resolve } from './history.mjs';

export async function run(rpc, args) {
  const [action, input, number, signer, choice, flag, digest] = args;
  const account = address(input);
  const session = sessionNumber(number);
  const pin = await verifyDeployment(rpc);
  const { dir, last, next } = history(pin, account, session);

  if (action === 'check') {
    requireThat(last && (args.length === 3 || (args.length === 4 && hash(signer))), 'Use check ACCOUNT SESSION [HASH]');
    return resolve(rpc, pin, last, account, session, signer);
  }
  requireThat((action === 'preview' && args.length === 5) ||
    (action === 'submit' && args.length === 7 && flag === '--confirm' && hash(digest)),
  'Use preview ACCOUNT SESSION EXECUTOR CHOICE or submit ACCOUNT SESSION EXECUTOR CHOICE --confirm DIGEST');
  await available(rpc, pin, last, account, session);
  const executor = address(signer);
  const intent = await preview(rpc, pin, account, session, executor, choice);
  if (action === 'preview') return intent;
  requireThat(intent.confirmation === digest, 'The order has changed. Preview it again');
  requireThat(await nodeIdentity(rpc) === pin.genesis, 'Test chain changed');
  requireThat((await rpc('eth_accounts')).map(address).includes(executor), 'Executor unavailable');

  // Reserve before asking the wallet. A crash or missing response keeps the slot closed.
  reserve({ dir, next }, intent);
  let txHash;
  try {
    const answer = await rpc('eth_sendTransaction', [intent.review.tx]);
    if (!hash(answer)) return pending();
    txHash = answer;
    record(join(next, 'hash.json'), txHash);
    return await resolve(rpc, pin, next, account, session);
  } catch {
    return pending(txHash);
  }
}
