import test from 'tape-six';
import {fileURLToPath} from 'node:url';
import * as esbuild from 'esbuild';

// The claims of the wiki's "Cookbook: esbuild bundles" page, checked against the real bundler.

const root = fileURLToPath(new URL('../..', import.meta.url));

// entries are module syntax, which a bundler reads as text
const FULL = "import io from 'double-meh';\nglobalThis.io = io;\n";
const BARE = `import {createIO} from 'double-meh/io.js';
import {installRetry} from 'double-meh/services/retry.js';
import {fetchTransport} from 'double-meh/transports/fetch.js';
const io = createIO();
io.registerTransport('fetch', fetchTransport);
io.defaultTransport = fetchTransport;
installRetry(io);
io.retry.attach();
globalThis.io = io;
`;

const NODE_ONLY = [
  'src/encoders/zlib.js',
  'src/storage/cache-dir.js',
  'src/storage/fs.js',
  'src/storage/sqlite.js'
];

const BACKENDS = [
  'src/storage/indexed-db.js',
  'src/storage/cache-api.js',
  'src/storage/web-storage.js',
  'src/storage/memory.js'
];

const bundle = (contents, extra) =>
  esbuild.build({
    stdin: {contents, resolveDir: root, sourcefile: 'entry.js'},
    absWorkingDir: root,
    bundle: true,
    format: 'esm',
    platform: 'browser',
    write: false,
    metafile: true,
    logLevel: 'silent',
    ...extra
  });

test('esbuild: the main entry bundles for the browser by its package name', async t => {
  const result = await bundle(FULL);
  t.deepEqual(result.warnings, [], 'no warnings');
  const [output] = Object.values(result.metafile.outputs);
  t.deepEqual(output.imports, [], 'nothing is left for the browser to fetch');
  const inputs = Object.keys(result.metafile.inputs);
  t.ok(inputs.includes('src/index.js'), 'the name resolved through the exports map');
  t.deepEqual(
    inputs.filter(path => NODE_ONLY.includes(path)),
    [],
    'no Node-only module is reached'
  );
  t.deepEqual(
    BACKENDS.filter(path => !inputs.includes(path)),
    [],
    'without splitting, every storage backend is inside'
  );
});

test('esbuild: subpath imports keep the unused services out', async t => {
  const result = await bundle(BARE);
  t.deepEqual(result.warnings, [], 'no warnings');
  const [output] = Object.values(result.metafile.outputs);
  t.deepEqual(output.imports, [], 'nothing is left for the browser to fetch');
  const inputs = Object.keys(result.metafile.inputs);
  for (const path of ['src/io.js', 'src/services/retry.js', 'src/transports/fetch.js']) {
    t.ok(inputs.includes(path), 'imported, so bundled: ' + path);
  }
  for (const path of [
    'src/index.js',
    'src/services/cache.js',
    'src/services/track.js',
    'src/services/mock.js',
    'src/services/bundle.js'
  ]) {
    t.notOk(inputs.includes(path), 'not imported, so left out: ' + path);
  }
});

test('esbuild: with splitting, three storage backends load on demand', async t => {
  const result = await bundle(FULL, {splitting: true, outdir: 'out'});
  const outputs = Object.entries(result.metafile.outputs);
  const entry = outputs.find(([, output]) => output.entryPoint)?.[1];
  t.ok(entry, 'one output is the entry');
  const chunkOf = input => outputs.find(([, output]) => input in output.inputs)?.[0];
  const loadedBy = input => entry?.imports.find(item => item.path === chunkOf(input))?.kind;
  for (const backend of BACKENDS.slice(0, 3)) {
    t.equal(loadedBy(backend), 'dynamic-import', 'a chunk loaded on demand: ' + backend);
  }
  t.equal(
    loadedBy('src/storage/memory.js'),
    'import-statement',
    'the memory backend loads with the entry, since the cache uses it from the start'
  );
});

test('esbuild: a Node-only module fails the browser build by name', async t => {
  for (const path of NODE_ONLY) {
    const name = 'double-meh/' + path.slice('src/'.length);
    try {
      await bundle(`import * as m from '${name}';\nglobalThis.m = m;\n`);
      t.fail('should have thrown: ' + name);
    } catch (error) {
      t.ok(
        error.errors?.some(item => /^Could not resolve "node:/.test(item.text)),
        'the error names a node: import, for ' + name
      );
    }
  }
});
