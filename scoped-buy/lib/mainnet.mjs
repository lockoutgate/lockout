import { request } from 'node:https';
import { address, hash, MAINNET, requireThat, verifyMainnet } from './chain.mjs';
import { available, history, reserve, resolve } from './history.mjs';
import { preview, sessionNumber } from './order.mjs';

const reads = new Set(['eth_chainId', 'eth_getBlockByNumber', 'eth_getCode', 'eth_getTransactionByHash',
  'eth_getTransactionReceipt', 'eth_getTransactionCount', 'eth_call']);
let serial = 0;

// One fixed HTTPS endpoint. A redirect is a failed read.
export async function publicRead(method, params = []) {
  requireThat(reads.has(method), 'Unsupported read');
  const id = ++serial;
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error('Could not read ' + method));
    const req = request('https://rpc.mainnet.chain.robinhood.com/', {
      method: 'POST', family: 4, headers: { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(15_000),
    }, res => {
      if (res.statusCode !== 200) { res.resume(); return fail(); }
      let raw = '';
      res.setEncoding('utf8');
      res.on('error', fail);
      res.on('data', part => {
        raw += part;
        if (raw.length > 4_000_000) { res.destroy(); fail(); }
      });
      res.on('end', () => {
        try {
          const reply = JSON.parse(raw);
          if (reply?.id !== id || reply.jsonrpc !== '2.0' || 'error' in reply || !('result' in reply)) return fail();
          resolve(reply.result);
        } catch { fail(); }
      });
    });
    req.on('error', fail);
    req.end(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
  });
}

export async function mainnet(rpc, args, home) {
  const [action, input, number, signer, choice, flag, digest] = args;
  if (action === 'verify' && args.length === 1) {
    return { outcome: 'VERIFIED', deployment: await verifyMainnet(rpc) };
  }
  requireThat((action === 'preview' && args.length === 5) ||
    (action === 'prepare' && args.length === 7 && flag === '--confirm' && hash(digest)) ||
    (action === 'check' && (args.length === 3 || (args.length === 4 && hash(signer)))),
    'Use verify, preview ACCOUNT SESSION EXECUTOR CHOICE, prepare ACCOUNT SESSION EXECUTOR CHOICE --confirm DIGEST or check ACCOUNT SESSION [HASH]');
  const account = address(input);
  const session = sessionNumber(number);
  const slot = history(MAINNET, account, session, home);
  if (action === 'check') {
    requireThat(slot.last, 'No prepared call for this account and session');
    return resolve(rpc, MAINNET, slot.last, account, session, signer);
  }

  const executor = address(signer);
  requireThat(/^[012]$/.test(choice), 'Use a candidate position from 0 to 2');
  await verifyMainnet(rpc);
  await available(rpc, MAINNET, slot.last, account, session);
  const intent = await preview(rpc, MAINNET, account, session, executor, choice);
  const { tx, ...review } = intent.review;
  if (action === 'preview') return { outcome: 'SIMULATED', review, confirmation: intent.confirmation };
  requireThat(intent.confirmation === digest, 'The order has changed. Preview it again');
  // Keep the approved bytes before handing them to the operator. Only the external wallet can submit.
  reserve(slot, intent);
  return { outcome: 'PREPARED', review, confirmation: digest, transaction: { chainId: MAINNET.chainId, ...tx } };
}
