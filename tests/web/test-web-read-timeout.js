import test from 'tape-six';

import {createIO} from '../../src/io.js';
import {installTrack} from '../../src/services/track.js';
import {fetchTransport} from '../../src/transports/fetch.js';
import {until} from '../helper.js';

// The engine's own fetch against a route that sends half its answer: Chromium fails the read of
// such a body with an error of its own, and only a real request shows whether the connection closes.
test('web: an answer that goes silent halfway ends the calls that share it, and the next one starts afresh', async t => {
  const io = createIO();
  io.registerTransport('fetch', fetchTransport);
  io.defaultTransport = fetchTransport;
  installTrack(io);
  // in a full run a request can wait a second for its turn, which counts as silence
  io.readTimeout = 3000;
  const scope = 'wt-' + Date.now().toString(36) + Math.random().toString(36).slice(2);
  const url = '/--io/cut?scope=' + scope;
  const settled = await Promise.allSettled([io.get(url), io.get(url)]);
  t.ok(
    settled.every(({reason}) => reason instanceof io.TimedOut),
    'both calls ended'
  );
  t.deepEqual(await io.get(url), {cut: false}, 'the next call sent its own request');
  const counters = () => io.get('/--io/counters?scope=' + scope);
  t.ok(await until(async () => (await counters()).left === 1, 10000), 'the silent one was closed');
  t.equal((await counters()).cut, 2, 'two requests in all');
});
