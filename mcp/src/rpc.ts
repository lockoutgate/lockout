import { request as http, Agent as HttpAgent } from 'node:http';
import { request as https, Agent as HttpsAgent } from 'node:https';
import { setTimeout as delay } from 'node:timers/promises';
import type { Hex } from 'viem';
import { ToolError } from './config.js';

const httpAgent = new HttpAgent({ keepAlive: true, maxSockets: 4 });
const httpsAgent = new HttpsAgent({ keepAlive: true, maxSockets: 4 });

export class RpcError extends ToolError {
  constructor(readonly code: number, readonly revertData?: Hex, readonly retryable = false) {
    super(retryable ? 'RPC temporarily unavailable' : 'RPC rejected the request');
  }
}

function reverted(data: unknown): Hex | undefined {
  if (typeof data === 'string' && /^0x(?:[a-fA-F0-9]{2})*$/.test(data)) return data as Hex;
  if (typeof data === 'object' && data !== null && 'data' in data) return reverted(data.data);
  return undefined;
}

type Reply = { id: number; result?: unknown; error?: { code: number; data?: unknown } };
let sequence = 0;

function post(url: URL, id: number, payload: string, timeout: number): Promise<unknown> {
  if (url.hostname.includes(':')) return Promise.reject(new RpcError(-1, undefined, true));
  return new Promise((resolve, reject) => {
    const secure = url.protocol === 'https:';
    const request = (secure ? https : http)(url, {
      family: 4, method: 'POST',
      agent: secure ? httpsAgent : httpAgent,
      signal: AbortSignal.timeout(timeout),
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
    }, (response) => {
      response.once('error', () => reject(new RpcError(-1, undefined, true)));
      if (response.statusCode !== 200) {
        response.resume();
        reject(new RpcError(response.statusCode ?? -1, undefined,
          response.statusCode === 429 || (response.statusCode ?? 0) >= 500));
        return;
      }
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => {
        body += chunk;
        if (body.length > 16_000_000) request.destroy();
      });
      response.on('end', () => {
        try {
          const reply = JSON.parse(body) as Reply;
          if (reply.id !== id) throw new Error();
          if (reply.error) {
            const code = Number(reply.error.code);
            reject(new RpcError(code, reverted(reply.error.data), code === 429 || code === -32005));
          } else if ('result' in reply) resolve(reply.result);
          else throw new Error();
        } catch { reject(new RpcError(-1, undefined, true)); }
      });
    });
    request.once('error', () => reject(new RpcError(-1, undefined, true)));
    request.end(payload);
  });
}

export class Rpc {
  constructor(readonly urls: URL[]) {}

  async transactionVisible(hash: Hex, deadline: number): Promise<boolean> {
    const timeout = Math.min(1_000, deadline - Date.now());
    if (timeout <= 0) return false;
    const id = ++sequence;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method: 'eth_getTransactionByHash', params: [hash] });
    try {
      // A null result on one endpoint does not rule out acceptance on another.
      await Promise.any(this.urls.map(async (url) => {
        const result = await post(url, id, payload, timeout) as { hash?: unknown } | null;
        if (typeof result?.hash !== 'string' || result.hash.toLowerCase() !== hash.toLowerCase()) throw new Error();
      }));
      return true;
    } catch { return false; }
  }

  async request<T>(method: string, params: readonly unknown[] = [], deadline = Date.now() + 70_000): Promise<T> {
    const id = ++sequence;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    // A submission is attempted once. Its locally computed hash remains usable on ambiguity.
    const submit = method === 'eth_sendRawTransaction';
    const urls = submit ? this.urls.slice(0, 1) : this.urls;
    for (let attempt = 0; attempt < (submit ? 1 : 5); attempt++) {
      for (const url of urls) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new RpcError(-1, undefined, true);
        try { return await post(url, id, payload, Math.min(12_000, remaining)) as T; }
        catch (error) {
          if (!(error instanceof RpcError) || !error.retryable || submit) throw error;
        }
      }
      const backoff = Math.min(200 * 2 ** attempt, deadline - Date.now());
      if (backoff > 0) await delay(backoff);
    }
    throw new RpcError(-1, undefined, true);
  }
}
