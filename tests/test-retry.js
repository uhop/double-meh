import test from 'tape-six';
import {io, json, serve, reset} from './helper.js';
import {createIO} from '../src/io.js';
import {installRetry} from '../src/services/retry.js';

// a wire that never answers but honors its signal, as fetch does
const stallUntilAborted = request =>
  new Promise((_, reject) => {
    const signal = request.signal;
    signal.addEventListener('abort', () => reject(signal.reason), {once: true});
  });

const delayed = (ms, value) => new Promise(resolve => setTimeout(() => resolve(value), ms));

test('retries a 5xx then succeeds', async t => {
  let calls = 0;
  serve(() => (++calls < 2 ? json({}, {status: 503}) : json({ok: true})));
  const data = await io.get('https://example.com/r', null, {retry: {retries: 3, initDelay: 0}});
  t.equal(calls, 2, 'retried once, then 200');
  t.deepEqual(data, {ok: true}, 'final body returned');
  await reset();
});

test('exhausts retries then surfaces the failure', async t => {
  let calls = 0;
  serve(() => {
    ++calls;
    return json({}, {status: 500});
  });
  try {
    await io.get('https://example.com/r', null, {retry: {retries: 2, initDelay: 0}});
    t.fail('should have thrown');
  } catch (e) {
    t.equal(calls, 3, 'initial call + 2 retries');
    t.equal(e.status, 500, 'final 500 surfaced as BadStatus');
  }
  await reset();
});

test('retries a network error', async t => {
  let calls = 0;
  serve(() => (++calls < 2 ? Promise.reject(new Error('boom')) : json({ok: true})));
  const data = await io.get('https://example.com/r', null, {retry: {retries: 2, initDelay: 0}});
  t.equal(calls, 2, 'retried after the network error');
  t.deepEqual(data, {ok: true});
  await reset();
});

test('retry: true uses the default retry count', async t => {
  let calls = 0;
  serve(() => {
    ++calls;
    return json({}, {status: 503});
  });
  const saved = io.retry.initDelay;
  io.retry.initDelay = 0;
  await io.get('https://example.com/rd', null, {retry: true, ignoreBadStatus: true});
  io.retry.initDelay = saved;
  t.equal(calls, 1 + io.retry.retries, 'initial call + the default retries');
  await reset();
});

test('safety gate: bare POST not retried; an idempotency key or force enables it', async t => {
  let calls = 0;
  serve(() => {
    ++calls;
    return json({}, {status: 503});
  });
  await io.post(
    'https://example.com/p',
    {a: 1},
    {retry: {retries: 3, initDelay: 0}, ignoreBadStatus: true}
  );
  t.equal(calls, 1, 'bare POST is not retried (unsafe)');
  calls = 0;
  await io.post(
    'https://example.com/p',
    {a: 1},
    {retry: {retries: 1, initDelay: 0}, idempotencyKey: true, ignoreBadStatus: true}
  );
  t.equal(calls, 2, 'POST with an idempotency key is retried');
  calls = 0;
  await io.post(
    'https://example.com/p',
    {a: 1},
    {retry: {retries: 1, initDelay: 0, force: true}, ignoreBadStatus: true}
  );
  t.equal(calls, 2, 'force overrides the safety gate explicitly');
  await reset();
});

test('a retried DELETE that returns 404 is treated as success (204)', async t => {
  let calls = 0;
  serve(() => (++calls < 2 ? json({}, {status: 503}) : new Response(null, {status: 404})));
  const env = await io.full.delete('https://example.com/d', null, {
    retry: {retries: 3, initDelay: 0}
  });
  t.equal(calls, 2, 'retried, then got 404');
  t.equal(env.status, 204, '404-on-retry → 204 success');
  await reset();
});

test('idempotencyKey: true generates a key reused across retries', async t => {
  const keys = [];
  serve(request => {
    keys.push(request.headers.get('idempotency-key'));
    return json({ok: true}, {status: keys.length < 2 ? 503 : 200});
  });
  await io.post(
    'https://example.com/p',
    {a: 1},
    {retry: {retries: 1, initDelay: 0}, idempotencyKey: true}
  );
  t.equal(keys.length, 2, 'retried');
  t.ok(keys[0], 'a key was generated');
  t.equal(keys[0], keys[1], 'same key reused across the retry');
  await reset();
});

test('continueRetries with retries: 0 polls until the predicate stops', async t => {
  let calls = 0;
  serve(() => (++calls < 3 ? json({status: 'pending'}, {status: 202}) : json({status: 'done'})));
  const data = await io.get('https://example.com/poll', null, {
    retry: {retries: 0, initDelay: 0, continueRetries: response => response.status === 202}
  });
  t.equal(calls, 3, 'polled through two 202s');
  t.deepEqual(data, {status: 'done'}, 'resolved with the final body');
  await reset();
});

test('an abort is not retried and surfaces as-is', async t => {
  let calls = 0;
  serve(() => {
    ++calls;
    return Promise.reject(new DOMException('This operation was aborted', 'AbortError'));
  });
  try {
    await io.get('https://example.com/ab', null, {retry: {retries: 3, initDelay: 0}});
    t.fail('should have thrown');
  } catch (error) {
    t.equal(calls, 1, 'no retries after an abort');
    t.equal(error.name, 'AbortError', 'the abort surfaced untouched');
    t.notOk(error instanceof io.IOError, 'not wrapped into an IOError');
  }
  await reset();
});

test('retries are off by default (no retry option)', async t => {
  let calls = 0;
  serve(() => {
    ++calls;
    return json({}, {status: 503});
  });
  await io.get('https://example.com/r', null, {ignoreBadStatus: true});
  t.equal(calls, 1, 'no retry without the retry option');
  await reset();
});

// the aggregate rides on the cause chain: depth depends on whether the outer mapping re-wraps
const aggregateIn = error => {
  for (let cur = error; cur; cur = cur.cause) if (cur instanceof AggregateError) return cur;
  return undefined;
};

test('an exhausted retry keeps its type and carries the earlier attempts', async t => {
  let calls = 0;
  serve(() => Promise.reject(new Error('boom ' + ++calls)));
  try {
    await io.get('https://example.com/agg', null, {retry: {retries: 2, initDelay: 0}});
    t.fail('should have thrown');
  } catch (e) {
    t.equal(calls, 3, 'initial call + 2 retries');
    t.ok(e instanceof io.FailedIO, 'the surfaced type is unchanged');
    const all = aggregateIn(e);
    t.ok(all instanceof AggregateError, 'the earlier attempts are on the cause chain');
    t.equal(all.errors.length, 2, 'both earlier attempts kept');
    t.deepEqual(
      all.errors.map(x => x.message),
      ['boom 1', 'boom 2'],
      'in the order they happened'
    );
    t.ok(/3 attempts failed/.test(all.message), 'the message counts every attempt');
  }
  await reset();
});

test('a single failed attempt adds no aggregate', async t => {
  serve(() => Promise.reject(new Error('once')));
  try {
    await io.get('https://example.com/agg1', null, {retry: {retries: 0, initDelay: 0}});
    t.fail('should have thrown');
  } catch (e) {
    t.notOk(aggregateIn(e), 'nothing to combine, so nothing is allocated');
  }
  await reset();
});

test('attemptTimeout: a stalled attempt is aborted and retried', async t => {
  let calls = 0;
  const signals = [];
  serve(request => {
    signals.push(request.signal);
    return ++calls < 2 ? stallUntilAborted(request) : json({ok: true});
  });
  const data = await io.get('https://example.com/stall', null, {
    retry: {retries: 2, initDelay: 0, attemptTimeout: 10}
  });
  t.equal(calls, 2, 'the stalled attempt, then its retry');
  t.deepEqual(data, {ok: true}, 'the retry answered');
  t.ok(signals[0].aborted, "the stalled attempt's signal was aborted");
  t.equal(signals[0].reason.name, 'TimeoutError', 'with a timeout reason');
  t.notEqual(signals[0], signals[1], 'each attempt has a signal of its own');
  await reset();
});

test('attemptTimeout: a downstream that ignores the signal still ends the attempt', async t => {
  let calls = 0;
  serve(() => (++calls < 2 ? new Promise(() => {}) : json({ok: true})));
  const data = await io.get('https://example.com/stall-deaf', null, {
    retry: {retries: 2, initDelay: 0, attemptTimeout: 10}
  });
  t.equal(calls, 2, 'the attempt that never settled was abandoned and retried');
  t.deepEqual(data, {ok: true});
  await reset();
});

test('attemptTimeout: exhausted stalls throw TimedOut with the earlier attempts', async t => {
  let calls = 0;
  serve(request => {
    ++calls;
    return stallUntilAborted(request);
  });
  try {
    await io.get('https://example.com/stall-all', null, {
      retry: {retries: 2, initDelay: 0, attemptTimeout: 10}
    });
    t.fail('should have thrown');
  } catch (e) {
    t.equal(calls, 3, 'initial call + 2 retries');
    t.ok(e instanceof io.TimedOut, 'a stall surfaces as TimedOut');
    const all = aggregateIn(e);
    t.ok(all instanceof AggregateError, 'the earlier attempts are on the cause chain');
    t.deepEqual(
      all.errors.map(x => x.name),
      ['TimedOut', 'TimedOut', 'TimeoutError'],
      "the two earlier stalls, then the last one's own cause"
    );
  }
  await reset();
});

test('attemptTimeout: the whole-call timeout still caps the total', async t => {
  let calls = 0;
  serve(request => {
    ++calls;
    return stallUntilAborted(request);
  });
  try {
    await io.get('https://example.com/stall-cap', null, {
      timeout: 60,
      retry: {retries: 100, initDelay: 0, attemptTimeout: 10}
    });
    t.fail('should have thrown');
  } catch (e) {
    t.ok(e instanceof io.TimedOut, 'the call timed out');
    t.ok(calls >= 2, 'stalled attempts were retried inside the call');
    t.ok(calls < 101, 'the call ended before the retry budget did');
  }
  await reset();
});

test('attemptTimeout: a caller abort is not retried', async t => {
  let calls = 0;
  serve(request => {
    ++calls;
    return stallUntilAborted(request);
  });
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 10);
  try {
    await io.get('https://example.com/stall-abort', null, {
      signal: controller.signal,
      retry: {retries: 3, initDelay: 0, attemptTimeout: 1000}
    });
    t.fail('should have thrown');
  } catch (e) {
    t.equal(e.name, 'AbortError', 'the abort surfaced');
    t.equal(calls, 1, 'no retry after the abort');
  }
  await reset();
});

test('attemptTimeout: the limit ends when the attempt answers', async t => {
  let signal;
  serve(request => {
    signal = request.signal;
    return json({ok: true});
  });
  await io.get('https://example.com/answered', null, {retry: {retries: 1, attemptTimeout: 10}});
  await delayed(30);
  t.notOk(signal.aborted, 'the signal the body rides on is never aborted by the limit');
  await reset();
});

test('attemptTimeout: no limit where retry does not apply', async t => {
  serve(() => delayed(30, json({ok: true})));
  const data = await io.post(
    'https://example.com/slow-post',
    {a: 1},
    {retry: {retries: 2, attemptTimeout: 5}}
  );
  t.deepEqual(data, {ok: true}, 'a bare POST is not limited');
  await reset();
});

test('attemptTimeout: without it the downstream sees the caller signal itself', async t => {
  let seen;
  serve(request => {
    seen = request.signal;
    return json({ok: true});
  });
  const controller = new AbortController();
  await io.get('https://example.com/plain', null, {
    signal: controller.signal,
    track: false,
    cache: false,
    retry: 1
  });
  t.equal(seen, controller.signal, 'no signal of its own without the option');
  await reset();
});

test('attemptTimeout: a stall in polling mode ends the call', async t => {
  let calls = 0;
  serve(request => {
    ++calls;
    return stallUntilAborted(request);
  });
  try {
    await io.get('https://example.com/poll-stall', null, {
      retry: {retries: 0, attemptTimeout: 10, continueRetries: r => r.status === 202}
    });
    t.fail('should have thrown');
  } catch (e) {
    t.ok(e instanceof io.TimedOut, 'the stall surfaced as TimedOut');
    t.equal(calls, 1, 'a stall uses the retries budget, like a network error');
  }
  await reset();
});

test('attemptTimeout: io.retry.attemptTimeout is the instance default', async t => {
  let calls = 0;
  serve(request => (++calls < 2 ? stallUntilAborted(request) : json({ok: true})));
  const {attemptTimeout, initDelay} = io.retry;
  io.retry.attemptTimeout = 10;
  io.retry.initDelay = 0;
  try {
    const data = await io.get('https://example.com/stall-default', null, {retry: true});
    t.equal(calls, 2, 'retry: true picks up the default limit');
    t.deepEqual(data, {ok: true});
  } finally {
    Object.assign(io.retry, {attemptTimeout, initDelay});
  }
  await reset();
});

test('attemptTimeout: a bare pipeline retries a stall its transport honors', async t => {
  const bare = createIO();
  let calls = 0;
  bare.defaultTransport = request => (++calls < 2 ? stallUntilAborted(request) : json({ok: true}));
  installRetry(bare);
  bare.retry.attach();
  for (const timeout of [undefined, 5000]) {
    calls = 0;
    const data = await bare.get('https://example.com/bare', null, {
      timeout,
      retry: {retries: 2, initDelay: 0, attemptTimeout: 10}
    });
    t.equal(calls, 2, 'retried, timeout: ' + timeout);
    t.deepEqual(data, {ok: true}, 'the caller got the retry, timeout: ' + timeout);
  }
});

test('attemptTimeout: a limit past the timer range is no limit', async t => {
  let calls = 0;
  serve(() => {
    ++calls;
    return delayed(20, json({ok: true}));
  });
  for (const attemptTimeout of [Infinity, 2 ** 31]) {
    calls = 0;
    const data = await io.get('https://example.com/huge-' + attemptTimeout, null, {
      retry: {retries: 2, initDelay: 0, attemptTimeout}
    });
    t.deepEqual(data, {ok: true}, 'answered, attemptTimeout: ' + attemptTimeout);
    t.equal(calls, 1, 'one attempt, never cut by a timer that fires at once: ' + attemptTimeout);
  }
  await reset();
});
