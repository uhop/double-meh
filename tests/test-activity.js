import test from 'tape-six';
import {isolated, json, until} from './helper.js';
import {installActivity} from '../src/services/activity.js';
import {installCodeForward} from '../src/code-forward.js';
import {BUNDLE_MIME} from '../src/services/bundle.js';

const URL_BASE = 'https://example.com/activity/';
const IDLE = [0, 0];
const READ = [1, 0];
const WRITE = [1, 1];

/** An instance of its own with the service installed, a mock server, and every count it tells. */
const watched = (handler, options) => {
  const io = isolated();
  io.mock(() => true, handler);
  installActivity(io, options);
  const seen = [];
  const stop = io.activity.watch(({pending, writes}) => seen.push([pending, writes]));
  return {io, seen, stop};
};

const answer = () => json({ok: true});
const never = () => new Promise(() => {});

test('activity: a read is in flight and no write, a write is both, and each settles to none', async t => {
  const cases = [
    ['get', READ],
    ['head', READ],
    ['options', READ],
    ['query', READ],
    ['post', WRITE],
    ['put', WRITE],
    ['patch', WRITE],
    ['delete', WRITE]
  ];
  for (const [verb, during] of cases) {
    const {io, seen} = watched(answer);
    await io[verb](URL_BASE + verb, verb === 'query' ? {q: 1} : undefined);
    t.deepEqual(seen, [IDLE, during, IDLE], verb);
  }
});

test('activity: a call that names no method, or one in lower case, is told by the method sent', async t => {
  const {io, seen} = watched(answer);
  await io({url: URL_BASE + 'bare'});
  await io({url: URL_BASE + 'lower', method: 'head'});
  t.deepEqual(seen, [IDLE, READ, IDLE, READ, IDLE]);
});

test('activity: calls that overlap add up', async t => {
  const answers = [];
  const {io, seen} = watched(() => new Promise(resolve => answers.push(resolve)));
  const calls = [io.get(URL_BASE + 'read'), io.post(URL_BASE + 'write', {})];
  await until(() => answers.length === 2);
  t.deepEqual(seen.at(-1), [2, 1], 'a read and a write');
  for (const resolve of answers) resolve(answer());
  await Promise.all(calls);
  t.deepEqual(seen.at(-1), IDLE);
});

test('activity: a failure of any kind settles as an answer does', async t => {
  const abort = new AbortController();
  const cases = [
    ['refused', () => json({}, {status: 500})],
    [
      'unreachable',
      () => {
        throw new TypeError('Failed to fetch');
      }
    ],
    ['aborted', never, {signal: abort.signal}],
    ['timed out', never, {timeout: 5}],
    ['aborted before it began', answer, {signal: AbortSignal.abort()}]
  ];
  for (const [name, handler, options] of cases) {
    const {io, seen} = watched(handler);
    const call = io.post(URL_BASE + 'fails', {}, options);
    if (name === 'aborted') setTimeout(() => abort.abort(), 0);
    await t.rejects(call, name);
    t.deepEqual(seen, [IDLE, WRITE, IDLE], name);
  }
});

test('activity: a call counts once, whatever its attempts, and shared GETs count as their one run', async t => {
  let attempts = 0;
  const {io, seen} = watched(() => (++attempts < 3 ? json({}, {status: 503}) : answer()));
  await io.get(URL_BASE + 'flaky', null, {retry: {retries: 3, initDelay: 0}});
  t.equal(attempts, 3, 'three attempts');
  t.deepEqual(seen, [IDLE, READ, IDLE], 'one call');
  await Promise.all([io.get(URL_BASE + 'shared'), io.get(URL_BASE + 'shared')]);
  t.deepEqual(seen.slice(3), [READ, IDLE], 'one run');
});

test('activity: a bundle carries reads, so the PUT it goes out as is no write', async t => {
  const {io, seen} = watched(request => {
    if (request.method !== 'PUT') return answer();
    const parts = JSON.parse(request.body).parts.map(({id, url}) => ({
      id,
      url,
      status: 200,
      headers: {'content-type': 'application/json'},
      body: {ok: true}
    }));
    return new Response(JSON.stringify({v: 1, parts}), {headers: {'content-type': BUNDLE_MIME}});
  });
  io.bundle.url = URL_BASE + 'bundle';
  await Promise.all(['a', 'b'].map(name => io.get(URL_BASE + name, null, {bundle: true})));
  t.equal(Math.max(...seen.map(([pending]) => pending)), 3, 'two GETs and the bundle');
  t.deepEqual(
    seen.filter(([, writes]) => writes > 0),
    [],
    'no write'
  );
  t.deepEqual(seen.at(-1), IDLE);
});

test('activity: isWrite decides what a write is', async t => {
  const isWrite = request => request.method !== 'GET' && !request.url.endsWith('/search');
  const {io, seen} = watched(answer, {isWrite});
  await io.post(URL_BASE + 'search', {});
  t.deepEqual(seen, [IDLE, READ, IDLE], 'a POST that reads');
  await io.post(URL_BASE + 'save', {});
  t.deepEqual(seen.slice(3), [WRITE, IDLE], 'a POST that writes');
});

test('activity: a watcher hears the counts at once, and nothing after it stops', async t => {
  let respond;
  const {io, seen, stop} = watched(() => new Promise(resolve => (respond = resolve)));
  const late = [];
  const hear = ({pending, writes}) => late.push([pending, writes]);
  const call = io.post(URL_BASE + 'first', {});
  await until(() => respond);
  const stopFirst = io.activity.watch(hear);
  const stopSecond = io.activity.watch(hear);
  t.deepEqual(late, [WRITE, WRITE], 'told on joining, in the middle of a call');
  stopFirst();
  stopFirst();
  respond(answer());
  await call;
  t.deepEqual(late, [WRITE, WRITE, IDLE], 'one registration left');
  stopSecond();
  stop();
  const before = seen.length;
  io.mock.clear();
  io.mock(() => true, answer);
  await io.get(URL_BASE + 'second');
  t.deepEqual([late.length, seen.length], [3, before], 'both stopped');
});

test('activity: a watcher that changes what it hears changes no count', async t => {
  const {io, seen} = watched(answer);
  io.activity.watch(counts => {
    counts.pending = counts.writes = 100;
  });
  await io.post(URL_BASE + 'mutated', {});
  t.deepEqual(seen, [IDLE, WRITE, IDLE]);
});

/** Sends again after a 429, holding the call while it waits, as a rate-limited page does. */
const resender = (io, wait) => ({
  name: 'resender',
  priority: 60,
  handle: async (_request, ctx, next) => {
    let response = await next();
    while (response.status === 429) {
      io.activity.hold(ctx);
      await wait();
      io.activity.resume(ctx);
      response = await next();
    }
    return response;
  }
});

test('activity: a held write is unfinished with nothing in flight; a held read is neither', async t => {
  let sent = 0;
  const {io, seen} = watched(() => (++sent % 2 ? json({}, {status: 429}) : answer()));
  io.attach(resender(io, async () => {}));
  await io.post(URL_BASE + 'held', {});
  t.deepEqual(seen, [IDLE, WRITE, [0, 1], WRITE, IDLE], 'a write');
  await io.get(URL_BASE + 'held');
  t.deepEqual(seen.slice(5), [READ, IDLE, READ, IDLE], 'a read');
});

test('activity: a call aborted while it is held ends there, and its resend counts for nothing', async t => {
  const {io, seen} = watched(() => json({}, {status: 429}));
  const abort = new AbortController();
  let resumed;
  const done = new Promise(resolve => (resumed = resolve));
  io.attach({
    name: 'resender',
    priority: 60,
    handle: async (_request, ctx, next) => {
      const response = await next();
      io.activity.hold(ctx);
      abort.abort();
      await new Promise(resolve => setTimeout(resolve, 0));
      io.activity.resume(ctx);
      resumed();
      return response;
    }
  });
  await t.rejects(io.post(URL_BASE + 'held-aborted', {}, {signal: abort.signal}));
  await done;
  t.deepEqual(seen, [IDLE, WRITE, [0, 1], IDLE]);
});

test('activity: end lets go of a call its page abandons, and its answer changes nothing', async t => {
  const {io, seen} = watched(answer);
  io.attach({
    name: 'leaver',
    priority: 60,
    handle: async (_request, ctx, next) => {
      const response = await next();
      io.activity.end(ctx);
      io.activity.end(ctx);
      io.activity.hold(ctx);
      return response;
    }
  });
  await io.post(URL_BASE + 'left', {});
  t.deepEqual(seen, [IDLE, WRITE, IDLE]);
});

test('activity: hold and resume repeated change nothing the second time', async t => {
  const {io, seen} = watched(answer);
  io.attach({
    name: 'stutter',
    priority: 60,
    handle: async (_request, ctx, next) => {
      io.activity.resume(ctx);
      io.activity.hold(ctx);
      io.activity.hold(ctx);
      io.activity.resume(ctx);
      io.activity.resume(ctx);
      return next();
    }
  });
  await io.post(URL_BASE + 'stutter', {});
  t.deepEqual(seen, [IDLE, WRITE, [0, 1], WRITE, IDLE]);
});

test('activity: a hand-over counts from its adoption to its answer', async t => {
  const {io, seen} = watched(() => t.fail('nothing goes to the network'));
  let arrive;
  const adopted = io.adopt(URL_BASE + 'handed', new Promise(resolve => (arrive = resolve)));
  await until(() => seen.length > 1);
  t.deepEqual(seen, [IDLE, READ], 'in flight before its response arrives');
  arrive(answer());
  await adopted;
  t.deepEqual(seen, [IDLE, READ, IDLE]);
});

test('activity: installed from a setup callback, it counts what the head script handed over', async t => {
  const io = isolated();
  const seen = [];
  const setup = io => {
    installActivity(io);
    io.activity.watch(({pending, writes}) => seen.push([pending, writes]));
  };
  const saved = globalThis.__doubleMeh;
  globalThis.__doubleMeh = {setup: [setup], arrived: [[URL_BASE + 'head', answer()]]};
  try {
    installCodeForward(io);
    await io.get(URL_BASE + 'head');
  } finally {
    if (saved === undefined) delete globalThis.__doubleMeh;
    else globalThis.__doubleMeh = saved;
  }
  t.deepEqual(seen, [IDLE, READ, IDLE]);
});

test('activity: a call under way when the service is installed is left out of the counts', async t => {
  const io = isolated();
  let respond;
  io.mock(
    () => true,
    () => new Promise(resolve => (respond = resolve))
  );
  const early = io.post(URL_BASE + 'early', {});
  await until(() => respond);
  installActivity(io);
  const seen = [];
  io.activity.watch(({pending, writes}) => seen.push([pending, writes]));
  respond(answer());
  await early;
  t.deepEqual(seen, [IDLE]);
});
