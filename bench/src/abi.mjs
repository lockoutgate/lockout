import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export const keccak = bytes => '0x' + createHash('keccak-256').update(bytes).digest('hex');
export const hexBytes = hex => {
  assert.match(hex, /^0x(?:[0-9a-f]{2})*$/);
  return Buffer.from(hex.slice(2), 'hex');
};
export const codeHash = hex => keccak(hexBytes(hex));
export const selector = signature => keccak(signature).slice(0, 10);
export const word = n => BigInt.asUintN(256, BigInt(n)).toString(16).padStart(64, '0');
export const ref = address => '0x' + word(address);
export const ZERO = '0x' + '00'.repeat(20);
export const canonical = value => JSON.stringify(value, (_, x) =>
  x && typeof x === 'object' && !Array.isArray(x)
    ? Object.fromEntries(Object.keys(x).sort().map(k => [k, x[k]])) : x);
export const digest = value => sha256(canonical(value));

function abiType(field) {
  return field.type === 'tuple' ? '(' + field.components.map(abiType).join(',') + ')' : field.type;
}
const signature = item => item.name + '(' + item.inputs.map(abiType).join(',') + ')';
export function entry(artifact, type, name) {
  const matches = artifact.abi.filter(i => i.type === type && i.name === name);
  if (type === 'constructor' && !matches.length) return { inputs: [] };
  assert.equal(matches.length, 1, 'Expected one ABI entry for ' + (name || type));
  return matches[0];
}

// Only the fixed-width types in the calls below, plus listPool's 32-byte spec.
function encode(field, value) {
  const { type, components } = field;
  if (type === 'tuple') {
    assert.deepEqual(Object.keys(value).sort(), components.map(c => c.name).sort());
    return components.map(c => encode(c, value[c.name])).join('');
  }
  if (type === 'bool') {
    assert.equal(typeof value, 'boolean');
    return word(value);
  }
  if (type === 'address') {
    assert.match(value, /^0x[0-9a-f]{40}$/);
    return word(value);
  }
  if (type === 'bytes32' || type === 'bytes4') {
    assert.equal(hexBytes(value).length, Number(type.slice(5)));
    return value.slice(2).padEnd(64, '0');
  }
  const int = /^(u?)int(\d+)$/.exec(type);
  assert(int, 'Unsupported ABI field ' + type);
  const n = BigInt(value);
  assert.equal(n, (int[1] ? BigInt.asUintN : BigInt.asIntN)(Number(int[2]), n), 'ABI integer range');
  return word(n);
}

export function calldata(artifact, name, args = [], type = 'function') {
  const item = entry(artifact, type, name);
  assert.equal(item.inputs.length, args.length);
  const head = type === 'constructor' ? '0x' + artifact.evm.bytecode.object : selector(signature(item));
  return head + item.inputs.map((field, i) => {
    if (field.type !== 'bytes') return encode(field, args[i]);
    assert(name === 'listPool' && i === 2 && hexBytes(args[i]).length === 32);
    return word(96) + word(32) + args[i].slice(2);
  }).join('');
}

function decode(fields, hex) {
  hexBytes(hex);
  let offset = 2;
  function take(field) {
    const { type } = field;
    if (type === 'tuple') return named(field.components);
    const raw = hex.slice(offset, offset += 64);
    assert.equal(raw.length, 64, 'Missing ABI word');
    const n = BigInt('0x' + raw);
    let value;
    if (type === 'address') value = '0x' + raw.slice(24);
    else if (type === 'bool') value = n === 1n;
    else if (type.startsWith('bytes')) value = '0x' + raw.slice(0, 2 * Number(type.slice(5)));
    else value = String(type.startsWith('int') ? BigInt.asIntN(256, n) : n);
    assert.equal(encode(field, value), raw, 'Noncanonical ABI word');
    return value;
  }
  function named(items) {
    return Object.fromEntries(items.map(f => [f.name, take(f)]));
  }
  const values = fields.map(take);
  assert.equal(offset, hex.length, 'Unexpected ABI tail');
  return values;
}

export function returned(artifact, name, data) {
  const { outputs } = entry(artifact, 'function', name);
  const values = decode(outputs, data);
  if (outputs.length === 1) return values[0];
  return Object.fromEntries(outputs.map((f, i) => [f.name, values[i]]));
}

export function decodeLog(artifact, log) {
  const [topic, ...topics] = log.topics;
  const event = artifact.abi.find(e => e.type === 'event' && keccak(signature(e)) === topic);
  assert(event, 'Unknown event in receipt');
  const body = decode(event.inputs.filter(f => !f.indexed), log.data);
  const args = {};
  for (const field of event.inputs) {
    args[field.name] = field.indexed ? decode([field], topics.shift())[0] : body.shift();
  }
  assert.equal(topics.length, 0);
  return { logIndex: Number(log.logIndex), name: event.name, args };
}

// Each block contains exactly one transaction, hence one receipt trie leaf.
// Its key is the hex-prefix encoding of RLP(0) with the leaf flag.
function rlp(x) {
  const list = Array.isArray(x);
  const bytes = list ? Buffer.concat(x.map(rlp)) : x;
  if (!list && bytes.length === 1 && bytes[0] < 128) return bytes;
  const base = list ? 192 : 128;
  if (bytes.length < 56) return Buffer.concat([Buffer.of(base + bytes.length), bytes]);
  const len = quantity(bytes.length);
  return Buffer.concat([Buffer.of(base + 55 + len.length), len, bytes]);
}
function quantity(n) {
  const digits = BigInt(n).toString(16);
  return BigInt(n) === 0n ? Buffer.alloc(0) : Buffer.from(digits.padStart(digits.length + digits.length % 2, '0'), 'hex');
}
export function receiptProof(receipt) {
  const logs = receipt.logs.map(l => [hexBytes(l.address), l.topics.map(hexBytes), hexBytes(l.data)]);
  const body = rlp([quantity(receipt.status), quantity(receipt.cumulativeGasUsed), hexBytes(receipt.logsBloom), logs]);
  const encoded = Buffer.concat([quantity(receipt.type), body]);
  return {
    receiptHash: keccak(encoded),
    receiptsRoot: keccak(rlp([Buffer.of(0x20, 0x80), encoded])),
    rpcSha256: digest(receipt),
  };
}
