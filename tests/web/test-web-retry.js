import test from 'tape-six';

import {createIO} from '../../src/io.js';
import {installRetry} from '../../src/services/retry.js';
import {fetchTransport} from '../../src/transports/fetch.js';

// The engine's own fetch against a route that holds its answer: whether this browser aborts a
// stalled request on the attempt's signal is the question, and no mocked transport can answer it.
const scopeOf = () => 'wr-' + Date.now().toString(36) + Math.random().toString(36).slice(2);

test('web: a stalled fetch is aborted at its attempt limit and retried', async t => {
  const io = createIO();
  io.registerTransport('fetch', fetchTransport);
  io.defaultTransport = fetchTransport;
  installRetry(io);
  io.retry.attach();
  const scope = scopeOf();
  // in a full run a request can wait a second for its turn, which counts against its attempt
  const data = await io.get('/--io/stall?times=1&ms=60000&scope=' + scope, null, {
    timeout: 30000,
    retry: {retries: 2, initDelay: 0, attemptTimeout: 3000}
  });
  t.deepEqual(data, {stalled: false}, 'the retry answered, well inside the call timeout');
  const counters = await io.get('/--io/counters?scope=' + scope);
  t.equal(counters.stall, 2, 'the stalled attempt reached the server, then its retry');
});
