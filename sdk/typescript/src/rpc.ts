import { request as http } from 'node:http';
import { request as https } from 'node:https';
import { TextDecoder } from 'node:util';
import { decodeFunctionResult, encodeFunctionData, encodeFunctionResult, type Abi,
  type Address, type ContractFunctionName, type ContractFunctionReturnType, type Hex } from 'viem';
import { abi } from './abi.js';
import { bytes, check, LockoutError } from './checks.js';

type Row = readonly [method: string, params: readonly unknown[]];
type Reply = { jsonrpc: string; id: number; result?: unknown; error?: { code: number; data?: unknown } };
const limit = 12 * 1024 * 1024;

// JSON.parse otherwise keeps only the last occurrence, even for escaped keys.
export function parseJson(source: string): unknown {
  const value = JSON.parse(source);
  const stack: Set<string>[] = [];
  for (const token of source.matchAll(/"((?:[^"\\]|\\.)*)"(\s*:)?|[{}]/g)) {
    if (token[0] === '{') stack.push(new Set());
    else if (token[0] === '}') stack.pop();
    else if (token[2]) {
      const field = JSON.parse('"' + token[1] + '"') as string;
      const keys = stack.at(-1)!;
      check(!keys.has(field), 'RPC');
      keys.add(field);
    }
  }
  return value;
}

// One connection per request. No redirect, fallback, retry or RPC error text.
async function post(port: number | undefined, payload: unknown) {
  const body = Buffer.from(JSON.stringify(payload));
  const result = await new Promise<Buffer>((resolve, reject) => {
    const fail = () => reject(new LockoutError('RPC'));
    const req = (port ? http : https)({
      hostname: port ? '127.0.0.1' : 'rpc.mainnet.chain.robinhood.com', port: port ?? 443,
      path: '/', method: 'POST', family: 4, agent: false, rejectUnauthorized: true,
      headers: { 'content-type': 'application/json', 'content-length': body.length, connection: 'close' },
    }, res => {
      if (res.statusCode !== 200 || res.headers['content-encoding']) {
        res.destroy();
        fail();
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (b: Buffer) => {
        if ((size += b.length) > limit) { res.destroy(); fail(); }
        else chunks.push(b);
      });
      res.on('error', fail);
      res.on('aborted', fail);
      res.on('end', () => res.complete ? resolve(Buffer.concat(chunks)) : fail());
    });
    const timer = setTimeout(() => { req.destroy(); fail(); }, 12_000);
    req.on('close', () => clearTimeout(timer));
    req.on('error', fail);
    req.end(body);
  });
  return parseJson(new TextDecoder('utf-8', { fatal: true }).decode(result));
}

export class Revert {
  constructor(readonly data: Hex) {}
}
export class Rpc {
  #serial = 0;
  readonly #port?: number;
  constructor(port?: number) {
    check(port === undefined || (Number.isSafeInteger(port) && port > 0 && port <= 65535), 'INPUT');
    this.#port = port;
  }
  async batch(rows: readonly Row[], simulation = false): Promise<unknown[]> {
    const results: unknown[] = [];
    for (let i = 0; i < rows.length; i += 32) {
      const calls = rows.slice(i, i + 32).map(([method, params]) =>
        ({ jsonrpc: '2.0', id: ++this.#serial, method, params }));
      let raw: unknown;
      try { raw = await post(this.#port, calls.length === 1 ? calls[0] : calls); }
      catch { throw new LockoutError('RPC'); }
      const replies = (calls.length === 1 ? [raw] : raw) as Reply[];
      check(Array.isArray(replies) && replies.length === calls.length, 'RPC');
      for (const call of calls) {
        const reply = replies.find(r => r?.id === call.id);
        check(reply && reply.jsonrpc === '2.0' && ('result' in reply) !== ('error' in reply), 'RPC');
        if ('error' in reply) {
          const err = reply.error;
          if (simulation && call.method === 'eth_call' && err &&
              (err.code === 3 || (err.code === -32000 && bytes(err.data) && err.data.length >= 10)) &&
              (err.data === undefined || bytes(err.data))) throw new Revert(err.data ?? '0x');
          throw new LockoutError('RPC');
        }
        results.push(reply.result);
      }
    }
    return results;
  }
  async request(method: string, params: readonly unknown[] = [], simulation = false) {
    return (await this.batch([[method, params]], simulation))[0];
  }
}

type Method = ContractFunctionName<typeof abi>;
export type Result<K extends Method> = ContractFunctionReturnType<typeof abi, 'view' | 'pure' | 'nonpayable' | 'payable', K>;
export type Call = readonly [Address, Method, (readonly unknown[])?];

export function encode(name: Method, args: readonly unknown[] = []) {
  return encodeFunctionData({ abi: abi as Abi, functionName: name, args });
}
export async function many<const C extends readonly Call[]>(rpc: Rpc, tag: Hex, calls: C): Promise<{ -readonly [I in keyof C]: Result<C[I][1]> }> {
  const rows = calls.map(([to, name, args]): Row => ['eth_call', [{ to, data: encode(name, args) }, tag]]);
  const out = await rpc.batch(rows);
  return calls.map(([, name, args = []], i) => {
    const data = out[i];
    check(bytes(data), 'RPC');
    const spec = { abi: abi as Abi, functionName: name, args };
    const value = decodeFunctionResult({ ...spec, data });
    check(encodeFunctionResult({ ...spec, result: value }) === data);
    return value;
  }) as { -readonly [I in keyof C]: Result<C[I][1]> };
}
