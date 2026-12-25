import test from 'tape-six';

import {createIO} from '../../src/io.js';
import {fetchTransport} from '../../src/transports/fetch.js';
import {until} from '../helper.js';

// The engine's own fetch: whether cancelling a refusal that never ends closes its connection.
test('web: a refused stream carries its reason, and an endless refusal is cut and closed', async t => {
  const io = createIO();
  io.registerTransport('fetch', fetchTransport);
  io.defaultTransport = fetchTransport;
  const failure = promise => promise.catch(error => error);
  const refused = await failure(io.stream.get('/--io/status?code=403'));
  t.ok(refused instanceof io.BadStatus, 'BadStatus');
  t.deepEqual(refused.problem, {code: 403}, "the server's reason");
  const scope = 'wf-' + Date.now().toString(36) + Math.random().toString(36).slice(2);
  const error = await failure(io.stream.get('/--io/flood?scope=' + scope));
  t.deepEqual([error.status, error.data?.length], [500, 1024 * 1024], 'the first 1 MiB');
  const counters = () => io.get('/--io/counters?scope=' + scope);
  t.ok(await until(async () => (await counters()).left === 1, 10000), 'the connection was closed');
});
