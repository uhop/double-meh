import test from 'tape-six';
import {withTestServer} from 'tape-six/test-server.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {create} from '../../src/index.js';
import {fsStorage} from '../../src/storage/fs.js';
import fixtures from '../server/fixtures.js';
import {until} from '../helper.js';

const OPTIONS = {plugins: [fixtures]};

const tempDir = () => fs.mkdtemp(path.join(os.tmpdir(), 'dm-wire-'));

const jsonResponse = data =>
  new Response(JSON.stringify(data), {headers: {'content-type': 'application/json'}});

test('wire: echo fixture round-trips method, headers, and body', async t => {
  await withTestServer(OPTIONS, async base => {
    const io = create();
    const echoed = await io.post(base + '/--io/echo?scope=w-echo', {hello: 'wire'});
    t.equal(echoed.method, 'POST', 'method echoed');
    t.deepEqual(JSON.parse(echoed.body), {hello: 'wire'}, 'body echoed');
    t.ok(echoed.headers['content-type'].includes('json'), 'request headers echoed');
  });
});

test('wire: a stalled fetch is aborted at its attempt limit and retried', async t => {
  await withTestServer(OPTIONS, async base => {
    const io = create();
    const data = await io.get(base + '/--io/stall?scope=w-stall&times=1&ms=5000', null, {
      cache: false,
      timeout: 4000,
      retry: {retries: 2, initDelay: 0, attemptTimeout: 200}
    });
    t.deepEqual(data, {stalled: false}, 'the retry answered, well inside the call timeout');
    const counters = await io.get(base + '/--io/counters?scope=w-stall', null, {cache: false});
    t.equal(counters.stall, 2, 'the stalled attempt reached the server, then its retry');
  });
});

test('wire: an answer that goes silent halfway ends the calls that share it, and the next one starts afresh', async t => {
  await withTestServer(OPTIONS, async base => {
    const io = create();
    io.readTimeout = 200;
    const url = base + '/--io/cut?scope=w-cut';
    const settled = await Promise.allSettled([io.get(url), io.get(url)]);
    t.ok(
      settled.every(({reason}) => reason instanceof io.TimedOut),
      'both calls ended'
    );
    t.deepEqual(await io.get(url), {cut: false}, 'the next call sent its own request');
    const counters = () => io.get(base + '/--io/counters?scope=w-cut', null, {cache: false});
    t.ok(await until(async () => (await counters()).left === 1), 'the silent one was closed');
    t.equal((await counters()).cut, 2, 'two requests in all');
  });
});

test('wire: a refused stream carries its reason, and an endless refusal is cut and closed', async t => {
  await withTestServer(OPTIONS, async base => {
    const io = create();
    const failure = promise => promise.catch(error => error);
    const refused = base + '/--io/status?code=403&scope=w-refused';
    const up = io.stream.put(refused);
    up.writable.close().catch(() => {});
    const errors = await Promise.all([
      failure(io.stream.get(refused)),
      failure(up.response),
      failure(io.records.get(refused).next())
    ]);
    for (const error of errors) {
      t.ok(error instanceof io.BadStatus, 'BadStatus');
      t.deepEqual(error.problem, {code: 403}, "the server's reason");
    }
    const error = await failure(io.stream.get(base + '/--io/flood?scope=w-flood'));
    t.deepEqual([error.status, error.data?.length], [500, 1024 * 1024], 'the first 1 MiB');
    const counters = () => io.get(base + '/--io/counters?scope=w-flood', null, {cache: false});
    t.ok(await until(async () => (await counters()).left === 1), 'the connection was closed');
  });
});

test('wire: a job whose monitor answers 303 resolves with the result it points at', async t => {
  await withTestServer(OPTIONS, async base => {
    const io = create();
    const redirected = [];
    const data = await io.job(
      base + '/--io/job?scope=w-job&polls=2',
      {requests: [1]},
      {deadline: 4000, onStatus: env => redirected.push(env.response.redirected)}
    );
    t.deepEqual(data, {answers: [42]}, 'the result the 303 pointed at');
    t.deepEqual(redirected, [false, false, true], 'two running polls, then the followed 303');
    const counters = await io.get(base + '/--io/counters?scope=w-job', null, {cache: false});
    t.equal(counters['job-result'], 1, 'the redirect read the result, and nothing read it again');
  });
});

test('wire: a job deadline aborts a status poll stalled on the wire', async t => {
  await withTestServer(OPTIONS, async base => {
    const io = create();
    const started = Date.now();
    let error = null;
    try {
      await io.job.wait(base + '/--io/stall?scope=w-job-stall&times=1&ms=5000', {deadline: 200});
    } catch (e) {
      error = e;
    }
    t.ok(error instanceof io.TimedOut, 'TimedOut');
    t.ok(Date.now() - started < 2000, 'at the deadline, long before the server answers');
    const counters = await io.get(base + '/--io/counters?scope=w-job-stall', null, {cache: false});
    t.equal(counters.stall, 1, 'the one poll reached the server and was cut off there');
  });
});

test('wire: filesystem cache persists across instances', async t => {
  await withTestServer(OPTIONS, async base => {
    const directory = await tempDir();
    const url = base + '/--io/etag?scope=w-fs';
    const one = create();
    one.cache.storage = fsStorage({directory});
    const a = await one.get(url);
    t.equal(a.version, 1, 'first GET hits the server');
    const two = create();
    two.cache.storage = fsStorage({directory});
    const b = await two.get(url);
    t.deepEqual(b, a, 'a fresh instance is served from disk');
    const counters = await two.get(base + '/--io/counters?scope=w-fs', null, {cache: false});
    t.equal(counters.etag, 1, 'exactly one server hit for both instances');
    await fs.rm(directory, {recursive: true, force: true});
  });
});

test('wire: expired entries revalidate with If-None-Match and reuse the body on 304', async t => {
  await withTestServer(OPTIONS, async base => {
    const io = create();
    const url = base + '/--io/etag?scope=w-304';
    const a = await io.get(url, null, {cache: {ttl: 0}});
    const b = await io.get(url, null, {cache: {ttl: 0}});
    t.deepEqual(b, a, 'cached body reused on 304');
    let counters = await io.get(base + '/--io/counters?scope=w-304', null, {cache: false});
    t.equal(counters.etag, 2, 'the second GET went to the server for revalidation');
    await io.put(url, {updated: true});
    const c = await io.get(url, null, {cache: {ttl: 0}});
    t.equal(c.version, 2, 'a bumped resource misses the validator and refetches');
    counters = await io.get(base + '/--io/counters?scope=w-304', null, {cache: false});
    t.equal(counters.etag, 4, 'PUT and refetch both hit the server');
  });
});

test('wire: adopt seeds the persistent cache; bare GETs never touch the network', async t => {
  await withTestServer(OPTIONS, async base => {
    const directory = await tempDir();
    const url = base + '/--io/etag?scope=w-adopt';
    const one = create();
    one.cache.storage = fsStorage({directory});
    await one.adopt(url, jsonResponse({version: 99, data: {adopted: true}}));
    await one.cache.idle();
    const data = await one.get(url);
    t.equal(data.version, 99, 'bare GET served from the adopted entry');
    const two = create();
    two.cache.storage = fsStorage({directory});
    const again = await two.get(url);
    t.equal(again.version, 99, 'the adopted entry is durable across instances');
    const counters = await two.get(base + '/--io/counters?scope=w-adopt', null, {cache: false});
    t.equal(counters.etag, undefined, 'the etag route was never hit');
    await fs.rm(directory, {recursive: true, force: true});
  });
});

test('wire: io.records iterates JSONL from the generator fixture', async t => {
  await withTestServer(OPTIONS, async base => {
    const io = create();
    const got = [];
    for await (const record of io.records.get(base + '/--io/jsonl?n=3&scope=w-jsonl')) {
      got.push(record);
    }
    t.deepEqual(got, [{n: 0}, {n: 1}, {n: 2}], 'records parsed in order');
  });
});

test('wire: io.sse resumes a dropped stream via Last-Event-ID', async t => {
  await withTestServer(OPTIONS, async base => {
    const io = create();
    const events = [];
    const url = base + '/--io/sse?n=4&drop=2&scope=w-sse';
    for await (const event of io.sse(url, null, {reconnect: 10})) events.push(event);
    t.deepEqual(
      events.map(event => JSON.parse(event.data).n),
      [0, 1, 2, 3],
      'all events arrive exactly once across the drop'
    );
    t.equal(events.at(-1).id, '3', 'last event id tracked');
    const counters = await io.get(base + '/--io/counters?scope=w-sse', null, {cache: false});
    t.equal(counters.sse, 3, 'two streams plus the terminating 204');
  });
});

test('wire: the upload sink drains and reports the request body', async t => {
  await withTestServer(OPTIONS, async base => {
    const io = create();
    const url = base + '/--io/upload?scope=w-upload';
    const report = await io.post(url, 'hello wire');
    t.equal(report.bytes, 10, 'body drained and counted');
    const last = await io.get(url, null, {cache: false});
    t.deepEqual(last, report, 'the sink recorded the upload');
  });
});

test('wire: a compressed upload crosses smaller, header intact', async t => {
  await withTestServer(OPTIONS, async base => {
    const io = create();
    const payload = 'double-meh compresses the wire '.repeat(100);
    const echoed = await io.post(base + '/--io/echo?scope=w-gzip', payload, {compress: 'gzip'});
    t.equal(echoed.headers['content-encoding'], 'gzip', 'the header crossed the wire');
    const report = await io.post(base + '/--io/upload?scope=w-gzip', payload, {compress: 'gzip'});
    t.ok(report.bytes > 0, 'something arrived');
    t.ok(report.bytes < payload.length, 'fewer bytes than the raw payload');
  });
});

test('wire: a bundle round-trips through the reference bundler fixture', async t => {
  await withTestServer(OPTIONS, async base => {
    const io = create();
    io.bundle.url = base + '/--io/bundle?scope=w-bundle';
    const [etagged, delayed] = await Promise.all([
      io.get(base + '/--io/etag?scope=w-bundle', null, {bundle: true}),
      io.get(base + '/--io/delay?scope=w-bundle&ms=1', null, {bundle: true})
    ]);
    t.equal(etagged.version, 1, 'etag part decoded');
    t.deepEqual(delayed, {delayed: 1}, 'delay part decoded');
    const counters = await io.get(base + '/--io/counters?scope=w-bundle', null, {cache: false});
    t.equal(counters.bundle, 1, 'one bundle request hit the server');
    t.equal(counters.etag, 1, 'the etag route served through the bundler');
    t.equal(counters.delay, 1, 'the delay route served through the bundler');
    const again = await io.get(base + '/--io/etag?scope=w-bundle');
    t.equal(again.version, 1, 'the part was cached per URL');
    const after = await io.get(base + '/--io/counters?scope=w-bundle', null, {cache: false});
    t.equal(after.etag, 1, 'no extra wire hit for the cached part');
  });
});

test('wire: a bundler that refuses QUERY parts gets them sent on their own', async t => {
  await withTestServer(OPTIONS, async base => {
    const io = create();
    io.bundle.url = base + '/--io/bundle?scope=w-bundle-query';
    const [echoed, etagged] = await Promise.all([
      io.query(base + '/--io/echo?scope=w-bundle-query', {q: 'wire'}, {bundle: true}),
      io.get(base + '/--io/etag?scope=w-bundle-query', null, {bundle: true})
    ]);
    t.equal(echoed.method, 'QUERY', 'the refused QUERY reached the server on its own');
    t.deepEqual(JSON.parse(echoed.body), {q: 'wire'}, 'with its body');
    t.equal(etagged.version, 1, 'the GET part answered through the bundle');
    const counters = await io.get(base + '/--io/counters?scope=w-bundle-query', null, {
      cache: false
    });
    t.deepEqual(
      [counters.bundle, counters.echo, counters.etag],
      [1, 1, 1],
      'one bundle, then one direct QUERY'
    );
  });
});

test('wire: a streamed bundle resolves each waiter as its part crosses the wire', async t => {
  await withTestServer(OPTIONS, async base => {
    const io = create();
    io.bundle.url = base + '/--io/bundle?scope=w-stream';
    io.bundle.streaming = true;
    const order = [];
    const slow = io
      .get(base + '/--io/delay?scope=w-stream&ms=250', null, {bundle: true})
      .then(data => (order.push('slow'), data));
    const fast = io
      .get(base + '/--io/etag?scope=w-stream', null, {bundle: true})
      .then(data => (order.push('fast'), data));
    // buffered framing would settle both together, in request order
    const etagged = await fast;
    t.deepEqual(order, ['fast'], 'the fast part resolved while the slow one was still upstream');
    t.equal(etagged.version, 1, 'and decoded');
    t.deepEqual(await slow, {delayed: 250}, 'the slow part followed');
    t.deepEqual(order, ['fast', 'slow'], 'completion order, not request order');
    const counters = await io.get(base + '/--io/counters?scope=w-stream', null, {cache: false});
    t.equal(counters.bundle, 1, 'one bundle request hit the server');
    const again = await io.get(base + '/--io/etag?scope=w-stream');
    t.equal(again.version, 1, 'streamed parts land in the per-URL cache like buffered ones');
    const settled = await io.get(base + '/--io/counters?scope=w-stream', null, {cache: false});
    t.equal(settled.etag, 1, 'served from cache, no extra wire hit');
  });
});
