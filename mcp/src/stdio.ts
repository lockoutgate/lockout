import { Transform } from 'node:stream';
import { ambiguousScopedCall } from './tools/scoped-input.js';

// Keep the SDK transport and its framing limit. Invalid One buy messages are
// rejected here, before duplicate field names are lost in deserialization.
export function checkedStdin() {
  let partial: Buffer[] = [];
  let size = 0;
  const filter = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      let start = 0;
      for (;;) {
        const end = chunk.indexOf(10, start);
        const part = chunk.subarray(start, end === -1 ? chunk.length : end + 1);
        size += part.length;
        if (size > 10 * 1024 * 1024) return done(new Error('Message too large'));
        if (part.length) partial.push(part);
        if (end === -1) return done();
        const line = Buffer.concat(partial, size);
        partial = [];
        size = 0;
        start = end + 1;
        let parsed;
        try {
          const raw = new TextDecoder('utf-8', { fatal: true }).decode(line);
          parsed = JSON.parse(raw);
          if (!ambiguousScopedCall(raw, parsed)) {
            this.push(line);
            continue;
          }
        } catch { /* No malformed message reaches a signing tool. */ }
        if (parsed && Object.hasOwn(parsed, 'id') &&
            (typeof parsed.id === 'number' || typeof parsed.id === 'string')) {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: parsed.id,
            error: { code: -32602, message: 'Invalid or duplicate One buy argument' } }) + '\n');
        }
      }
    },
  });
  return process.stdin.pipe(filter);
}
