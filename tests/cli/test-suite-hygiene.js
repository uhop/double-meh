import test from 'tape-six';
import {readdir, readFile} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

// The shared `io` must come from helper.js, which pins its cache to memory. A file importing the
// default export straight from src gets the real default instead: an origin-scoped, persistent
// store that another test file has already written to. That is invisible wherever the runner
// keeps files in one worker and fails wherever it does not, so a static check is the only kind
// that catches it before a browser does.
const DIRECT_DEFAULT = /^\s*import\s+io\s+from\s+['"][^'"]*src\/index\.js['"]/m;

// A registry on the shared instance holds the library's own entries too: the bundle service's
// response inspector unpacks every bundle. A test file that empties one breaks each file after it
// that shares the instance, which only an in-process runner (tape6-seq) shows. Remove your own
// entry instead.
const EMPTIED_REGISTRY =
  /\bio\.(requestInspectors|responseInspectors|services|dataProcessors|mimeProcessors|optionDefaults)(\.length\s*=\s*0|\s*=\s*\[\]|\.splice\(\s*0\s*\))/;

const offendersOf = async pattern => {
  const offenders = [];
  for (const dir of ['', 'cli', 'web']) {
    const here = join(ROOT, dir);
    for (const name of await readdir(here)) {
      if (!name.startsWith('test-') || !/\.m?js$/.test(name)) continue;
      const path = join(here, name);
      if (pattern.test(await readFile(path, 'utf8'))) offenders.push(join(dir, name));
    }
  }
  return offenders;
};

test('suite hygiene: the shared instance comes from the helper', async t => {
  t.deepEqual(
    await offendersOf(DIRECT_DEFAULT),
    [],
    'no test file imports the default io straight from src/index.js'
  );
});

test('suite hygiene: no test empties a registry of the shared instance', async t => {
  t.deepEqual(
    await offendersOf(EMPTIED_REGISTRY),
    [],
    'no test file empties io.requestInspectors, io.responseInspectors, or another registry'
  );
});
