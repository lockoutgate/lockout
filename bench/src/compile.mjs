import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { canonical, codeHash, digest, sha256, selector, word } from './abi.mjs';

const root = new URL('../../contracts/', import.meta.url);
const read = file => readFileSync(new URL(file, root), 'utf8');
const targets = ['LockoutFactoryV2', 'LockoutAccountV2', 'LockoutLensV2'];
const sourceFile = name => 'src/v2/' + name + '.sol';
const oz = 'lib/openzeppelin-contracts/contracts/';
const remap = '@openzeppelin/contracts/';

function compiler() {
  const local = ['.local/share/svm', '.svm'].map(dir => join(homedir(), dir, '0.8.35/solc-0.8.35'));
  const opts = { encoding: 'utf8', env: { PATH: process.env.PATH }, cwd: tmpdir(), stdio: ['ignore', 'pipe', 'pipe'] };
  for (const exe of [...local.filter(existsSync), 'solc-0.8.35', 'solc']) {
    const { status, stdout } = spawnSync(exe, ['--version'], opts);
    if (status === 0 && /Version: 0\.8\.35\+commit\.47b9dedd\b/.test(stdout)) {
      return input => {
        const dir = mkdtempSync(join(tmpdir(), 'bench-solc-'));
        const path = join(dir, 'input.json');
        let run;
        try {
          writeFileSync(path, JSON.stringify(input));
          const fd = openSync(path, 'r');
          try {
            run = spawnSync(exe, ['--standard-json', '--no-import-callback'], {
              ...opts, stdio: [fd, 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024,
            });
          } finally { closeSync(fd); }
        } finally { rmSync(dir, { recursive: true, force: true }); }
        assert(!run.error && run.status === 0, 'solc failed');
        const result = JSON.parse(run.stdout);
        const errors = result.errors?.filter(e => e.severity === 'error') ?? [];
        assert(!errors.length, errors[0]?.formattedMessage);
        return result;
      };
    }
  }
  assert.fail('Install local solc 0.8.35 (47b9dedd)');
}

export function compile() {
  const config = read('foundry.toml');
  for (const line of ['solc = "0.8.35"', 'evm_version = "cancun"', 'optimizer = true',
    'optimizer_runs = 200', 'via_ir = false']) assert(config.split(/\r?\n/).includes(line), 'Compiler settings changed');
  const remappings = read('remappings.txt').trim().split(/\r?\n/);
  assert(remappings.includes(remap + '=' + oz));
  // Foundry adds the library directory mapping alongside the explicit ones.
  remappings.push('openzeppelin-contracts/=lib/openzeppelin-contracts/');
  const sources = {};
  function add(file) {
    if (Object.hasOwn(sources, file)) return;
    assert((file.startsWith('src/') || file.startsWith(oz)) && /^[a-zA-Z0-9_/-]+\.sol$/.test(file));
    const content = read(file);
    sources[file] = { content };
    for (const [, path] of content.matchAll(/^import\s+(?:[^;]*?\s+from\s+)?["']([^"']+)["'];/gm)) {
      add(path.startsWith(remap) ? oz + path.slice(remap.length) : posix.join(posix.dirname(file), path));
    }
  }
  targets.forEach(name => add(sourceFile(name)));
  sources['Tape.sol'] = { content: readFileSync(new URL('Tape.sol', import.meta.url), 'utf8') };
  const settings = { optimizer: { enabled: true, runs: 200 }, viaIR: false, evmVersion: 'cancun',
    metadata: { bytecodeHash: 'ipfs' }, remappings };
  const fields = ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object',
    'evm.deployedBytecode.immutableReferences', 'storageLayout'];
  const input = { language: 'Solidity', sources, settings: { ...settings, outputSelection: {
    '*': { '': ['ast'] }, 'Tape.sol': { '*': fields },
    ...Object.fromEntries(targets.map(name => [sourceFile(name), { [name]: fields }])),
  } } };
  const result = compiler()(input);
  const immutable = {};
  for (const { ast } of Object.values(result.sources)) {
    for (const node of ast.nodes) {
      for (const field of node.nodes ?? []) {
        if (field.mutability === 'immutable') immutable[field.id] = field.name;
      }
    }
  }
  const artifacts = { ...result.contracts['Tape.sol'] };
  const files = ['foundry.toml', 'remappings.txt', 'gate-lines.v2.json'];
  const gates = JSON.parse(read(files[2]));
  assert.equal(gates.buy.length, 21);
  for (const [i, gate] of gates.buy.entries()) {
    assert.equal(gate.n, i + 1);
    for (const failure of gate.rejections ?? [gate]) {
      assert.equal(failure.selector, selector(failure.error));
      const line = sources[gates.file].content.split('\n')[failure.line - 1];
      assert(line.includes('@gate buy.' + String(gate.n).padStart(2, '0') + ' ' + failure.error.split('(')[0]));
    }
  }
  for (const name of targets) {
    const file = 'abi/v2/' + name + '.json';
    files.push(file);
    const artifact = result.contracts[sourceFile(name)][name];
    const sorted = abi => abi.map(canonical).sort();
    assert.deepEqual(sorted(artifact.abi), sorted(JSON.parse(read(file))), name + ' ABI differs');
    artifacts[name] = artifact;
  }
  const manifest = {
    solc: '0.8.35+commit.47b9dedd', settings, inputSha256: digest(input),
    files: { ...Object.fromEntries(files.map(f => [f, sha256(read(f))])),
      ...Object.fromEntries(Object.entries(sources).map(([file, { content }]) => [file, sha256(content)])) },
    targets: Object.fromEntries(targets.map(name => {
      const { bytecode, deployedBytecode } = artifacts[name].evm;
      const template = '0x' + deployedBytecode.object;
      return [name, { creationHash: codeHash('0x' + bytecode.object), templateHash: codeHash(template),
        runtimeBytes: deployedBytecode.object.length / 2 }];
    })),
  };
  return { artifacts, manifest, immutable, gates };
}

export function runtime(build, name, values = {}) {
  const { object, immutableReferences } = build.artifacts[name].evm.deployedBytecode;
  let code = object;
  const patched = {};
  for (const [id, positions] of Object.entries(immutableReferences)) {
    const field = build.immutable[id];
    assert(Object.hasOwn(values, field), 'Unresolved immutable ' + field);
    patched[field] = { value: values[field], offsets: positions.map(p => p.start) };
    for (const { start, length } of positions) {
      assert.equal(length, 32);
      assert.equal(code.slice(start * 2, start * 2 + 64), word(0));
      code = code.slice(0, start * 2) + word(values[field]) + code.slice(start * 2 + 64);
    }
  }
  assert.deepEqual(Object.keys(patched).sort(), Object.keys(values).sort());
  return { code: '0x' + code, patched };
}
