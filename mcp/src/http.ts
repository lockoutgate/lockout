import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { buildServer } from './mcp-server.js';
import { ambiguousScopedCall } from './tools/scoped-input.js';
import type { makeTrader } from './tools/trade.js';

type Trade = ReturnType<typeof makeTrader>;
type Environment = NodeJS.ProcessEnv;
type HttpOptions = { host: string; port: number; env: Environment; trade: Trade };

const loopbacks = new Set(['127.0.0.1', '::1', 'localhost']);
const loopbackAuthority = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i;
const maxBody = 1024 * 1024;
const hash = (value: string) => createHash('sha256').update(value).digest();
const usage = 'Usage: lockout-mcp --http [--host 127.0.0.1] [--port 8787]';

class HttpConfigError extends Error {}

function reject(res: ServerResponse, status: number, message: string, code = -32000) {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null }));
}

function originAllowed(origin: string) {
  const authority = /^[a-z][a-z\d+.-]*:\/\/([^/?#]+)$/i.exec(origin)?.[1];
  return authority !== undefined && loopbackAuthority.test(authority);
}

async function body(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  if (Number(req.headers['content-length']) > maxBody) return;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > maxBody) return;
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, size);
}

export async function serveHttp({ host, port, env, trade }: HttpOptions) {
  const local = loopbacks.has(host);
  const token = env.LOCKOUT_HTTP_TOKEN;
  if ((!local || env.LOCKOUT_AGENT_KEY_FILE || token) && (!token || [...token].length < 32)) {
    throw new HttpConfigError('LOCKOUT_HTTP_TOKEN must be set, at least 32 characters, when using a non-loopback host or an agent key file');
  }
  const expected = token ? hash(token) : undefined;

  const server = createServer((req, res) => {
    async function handle() {
      if (req.url?.split('?', 1)[0] !== '/mcp') return reject(res, 404, 'Not found');
      if (local && !loopbackAuthority.test(req.headers.host ?? '')) return reject(res, 403, 'Host is forbidden');
      if (req.headers.origin !== undefined && !originAllowed(req.headers.origin)) {
        return reject(res, 403, 'Origin is forbidden');
      }
      if (expected) {
        const supplied = /^Bearer (.+)$/i.exec(req.headers.authorization ?? '')?.[1];
        if (!supplied || !timingSafeEqual(hash(supplied), expected)) {
          res.setHeader('WWW-Authenticate', 'Bearer');
          return reject(res, 401, 'Unauthorized');
        }
      }
      if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST');
        return reject(res, 405, 'Method not allowed');
      }

      const bytes = await body(req);
      if (!bytes) {
        res.setHeader('Connection', 'close');
        return reject(res, 413, 'Request body exceeds 1 MiB');
      }
      let parsed: unknown;
      try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        parsed = JSON.parse(text);
        if (ambiguousRequest(text, parsed)) return reject(res, 400, 'Invalid or duplicate One buy argument', -32602);
      }
      catch { return reject(res, 400, 'Parse error', -32700); }
      if (res.destroyed) return;

      const mcp = buildServer(trade);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      // McpServer.close also closes its attached transport.
      res.once('close', () => { void mcp.close().catch(() => {}); });
      await mcp.connect(transport);
      if (!res.destroyed) await transport.handleRequest(req, res, parsed);
    }
    void handle().catch(() => reject(res, 500, 'Could not handle the request'));
  });

  await new Promise<void>((ready, fail) => {
    const onError = () => fail(new Error('Could not start HTTP server'));
    server.once('error', onError);
    server.listen(port, host, () => {
      server.removeListener('error', onError);
      ready();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('HTTP port unavailable');
  const displayHost = host.includes(':') ? '[' + host + ']' : host;
  let closing: Promise<void> | undefined;
  return {
    url: 'http://' + displayHost + ':' + address.port + '/mcp',
    close: () => closing ??= new Promise<void>((done, fail) =>
      server.close((error) => error ? fail(error) : done())),
  };
}

export async function httpCli(args: string[], env: Environment, trade: Trade) {
  const options = { host: '127.0.0.1', port: 8787, env, trade };
  const names = new Set();
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i];
    const value = args[i + 1];
    if ((name !== '--host' && name !== '--port') || !value || value.startsWith('--') || names.has(name) ||
        (name === '--port' && (!/^\d+$/.test(value) || Number(value) > 65535))) {
      console.error(usage);
      return 2;
    }
    names.add(name);
    if (name === '--host') options.host = value;
    else options.port = Number(value);
  }

  try {
    const { url, close } = await serveHttp(options);
    const shutdown = () => { void close().catch(() => { process.exitCode = 1; }); };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    // The ready line comes after the handlers, so a signal sent on seeing it always closes the listener.
    console.error('lockout-mcp listening on ' + url);
    return 0;
  } catch (error) {
    console.error(error instanceof HttpConfigError ? error.message : 'Could not start HTTP server');
    return error instanceof HttpConfigError ? 2 : 1;
  }
}

// The HTTP transport also accepts batches. Give each message its own raw
// spelling so an unrelated call cannot hide or change its selection.
function ambiguousRequest(text: string, parsed: unknown) {
  if (!Array.isArray(parsed)) return ambiguousScopedCall(text, parsed);
  // Leave malformed envelopes to the SDK, which rejects the whole batch.
  if (!parsed.every(item => item && typeof item === 'object' && !Array.isArray(item))) return false;
  let start = 0, depth = 0, index = 0;
  for (const token of text.matchAll(/"(?:\\.|[^"\\])*"|[{}]/g)) {
    if (token[0] === '{') {
      if (depth++ === 0) start = token.index!;
    } else if (token[0] === '}' && --depth === 0) {
      if (ambiguousScopedCall(text.slice(start, token.index! + 1), parsed[index++])) return true;
    }
  }
  return false;
}
