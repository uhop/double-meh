import test from 'tape-six';
import {isolated, json, until} from './helper.js';
import {BUNDLE_MIME} from '../src/services/bundle.js';

const U = 'https://example.com/read-timeout/';

const later = (ms, value) => new Promise(resolve => setTimeout(() => resolve(value), ms));

/** A server that never answers, and keeps the signals of the requests it got. */
const silent = signals => request => {
  signals?.push(request.signal);
  return new Promise(() => {});
};

/** An answer that sends its parts one each `every` ms, then ends, or stays open when it `stalls`. */
const sending = (parts, every, stalls = false) => {
  const bytes = new TextEncoder();
  return new Response(
    new ReadableStream({
      async start(controller) {
        for (const part of parts) {
          await later(every);
          controller.enqueue(bytes.encode(part));
        }
        if (!stalls) controller.close();
      }
    }),
    {headers: {'content-type': 'application/json'}}
  );
};

const served = (handler, readTimeout = 0) => {
  const dm = isolated();
  dm.mock(() => true, handler);
  dm.readTimeout = readTimeout;
  return dm;
};

const failureOf = promise =>
  promise.then(
    value => ({name: 'none', value}),
    error => error
  );

/** The failure of a call that must end by itself; one that does not is told as pending. */
const ends = promise => Promise.race([failureOf(promise), later(2000, {name: 'still pending'})]);

test('readTimeout: a read that is never answered ends, and lets its request go', async t => {
  const signals = [];
  const dm = served(silent(signals), 30);
  const error = await ends(dm.get(U + 'silent'));
  t.ok(error instanceof dm.TimedOut, 'TimedOut');
  t.equal(error.cause?.name, 'TimeoutError');
  t.matchString(String(error.cause?.message), /30 ms/, 'the cause names the limit');
  t.ok(signals[0]?.aborted, 'the request is aborted');
  t.equal(dm.inFlight, 0);
});

// Firefox fails the read of a body that the page made with an error like this one
const engineAbort = source =>
  source.text().catch(() => {
    throw new DOMException('The operation was aborted.', 'AbortError');
  });

test('readTimeout: an answer that stops halfway ends too, however it is read', async t => {
  for (const cache of [true, false]) {
    for (const decode of [undefined, 'json', 'text', 'blob', 'arrayBuffer', engineAbort]) {
      const signals = [];
      const dm = served(request => {
        signals.push(request.signal);
        return sending(['{"a":'], 1, true);
      }, 40);
      const error = await ends(dm.get(U + 'halfway', null, {cache, decode}));
      const read = decode?.name ?? decode ?? 'by type';
      t.ok(error instanceof dm.TimedOut, 'cache ' + cache + ', ' + read);
      t.ok(signals[0]?.aborted, 'the request is aborted');
    }
  }
});

test('readTimeout: an answer that keeps coming runs past the limit', async t => {
  const dm = served(() => sending(['{"a": ', ' ', ' ', ' ', ' ', ' ', ' ', '1}'], 25), 120);
  t.deepEqual(await dm.get(U + 'steady'), {a: 1});
});

test('readTimeout: every call that shares a stalled read ends, and the next one starts afresh', async t => {
  let calls = 0;
  const dm = served(() => (++calls === 1 ? new Promise(() => {}) : json({n: calls})), 30);
  const errors = await Promise.all([ends(dm.get(U + 'poll')), ends(dm.get(U + 'poll'))]);
  t.equal(calls, 1, 'one request');
  t.ok(
    errors.every(error => error instanceof dm.TimedOut),
    'both ended'
  );
  t.deepEqual(await dm.get(U + 'poll'), {n: 2});
});

test('readTimeout: the default leaves a write and a stream alone, and a call can name its own', async t => {
  const dm = served(() => later(60, json({ok: true})), 15);
  t.deepEqual(await dm.post(U + 'write', {}), {ok: true}, 'a POST');
  t.ok((await ends(dm.query(U + 'query', {q: 1}))) instanceof dm.TimedOut, 'a QUERY reads');
  const body = await dm.stream.get(U + 'stream');
  t.deepEqual(await new Response(body).json(), {ok: true}, 'a stream');
  t.deepEqual(await dm.get(U + 'off', null, {readTimeout: 0}), {ok: true}, '0 turns it off');
  t.deepEqual(await dm.get(U + 'long', null, {readTimeout: 1000}), {ok: true}, 'a longer one');
  t.ok(
    (await ends(dm.post(U + 'capped', {}, {readTimeout: 15}))) instanceof dm.TimedOut,
    'a POST that names one'
  );
});

test('readTimeout: it is off by default, and a limit past what a timer keeps is none', async t => {
  const dm = isolated();
  t.equal(dm.readTimeout, 0);
  const answer = json({ok: true});
  dm.mock(
    () => true,
    () => answer
  );
  const envelope = await dm.full.get(U + 'plain', null, {cache: false});
  t.equal(envelope.response, answer, 'the response is untouched');
  const slow = served(() => later(20, json({ok: true})), Infinity);
  t.deepEqual(await slow.get(U + 'infinity'), {ok: true});
});

test('readTimeout: a function decides per request', async t => {
  const seen = [];
  const dm = served(
    () => later(60, json({ok: true})),
    request => {
      seen.push(request.method);
      return request.url.endsWith('/search') ? 15 : undefined;
    }
  );
  t.ok((await ends(dm.post(U + 'search', {}))) instanceof dm.TimedOut, 'a POST that reads');
  t.deepEqual(await dm.post(U + 'save', {}), {ok: true}, 'a POST that writes');
  t.deepEqual(seen, ['POST', 'POST']);
});

test('readTimeout: retry sends a silent attempt again, and its waits are no silence', async t => {
  let calls = 0;
  const dm = served(() => {
    ++calls;
    if (calls === 1) return new Promise(() => {});
    return calls === 2 ? json({}, {status: 503}) : json({n: calls});
  }, 30);
  const retry = {retries: 3, initDelay: 80, nextDelay: () => 80};
  t.deepEqual(await dm.get(U + 'retried', null, {retry}), {n: 3});
});

test('readTimeout: a hand-over is held to it, before its answer and within it', async t => {
  for (const cache of [true, false]) {
    const dm = served(() => json({from: 'network'}), 30);
    if (!cache) dm.cache.detach();
    dm.adopt(U + 'never', new Promise(() => {})).catch(() => {});
    t.ok((await ends(dm.get(U + 'never'))) instanceof dm.TimedOut, 'never answered');
    let cancelled = false;
    const body = new ReadableStream({
      start: controller => controller.enqueue(new TextEncoder().encode('{"a":')),
      cancel: () => {
        cancelled = true;
      }
    });
    dm.adopt(U + 'cut', new Response(body)).catch(() => {});
    t.ok((await ends(dm.get(U + 'cut'))) instanceof dm.TimedOut, 'stops halfway');
    t.ok(await until(() => cancelled), 'its body is let go');
    t.equal(await Promise.race([dm.cache.idle().then(() => 'idle'), later(500, 'busy')]), 'idle');
    t.deepEqual(await dm.get(U + 'cut'), {from: 'network'}, 'the next call sends its own');
  }
});

test('readTimeout: a silent bundler ends the reads it carries and its own request', async t => {
  for (const streaming of [false, true]) {
    const signals = [];
    const dm = served(silent(signals), 40);
    dm.bundle.url = U + 'bundle';
    dm.bundle.streaming = streaming;
    const calls = ['a', 'b'].map(name => ends(dm.get(U + name, null, {bundle: true})));
    const errors = await Promise.all(calls);
    t.ok(
      errors.every(error => error instanceof dm.TimedOut),
      'the reads'
    );
    t.ok(await until(() => dm.inFlight === 0), 'nothing is left in flight');
    t.ok(signals.length === 1 && signals[0].aborted, 'one request, aborted');
  }
});

test('readTimeout: a bundle that answers in time serves its reads', async t => {
  const dm = served(request => {
    const parts = JSON.parse(request.body).parts.map(({id, url}) => ({id, url, body: {url}}));
    const headers = {'content-type': BUNDLE_MIME};
    return later(5, new Response(JSON.stringify({v: 1, parts}), {headers}));
  }, 1000);
  dm.bundle.url = U + 'bundle';
  const urls = [U + 'a', U + 'b'];
  const answers = await Promise.all(
    urls.map(url => dm.get(url, null, {bundle: true, decode: 'json'}))
  );
  t.deepEqual(
    answers,
    urls.map(url => ({url}))
  );
});

test('readTimeout: a stream that names one ends on silence, and waits for a slow reader', async t => {
  const dm = served(() => sending(['a', 'b', 'c'], 1));
  const slow = (await dm.stream.get(U + 'reader', null, {readTimeout: 40})).getReader();
  let text = '';
  for (let part = await slow.read(); !part.done; part = await slow.read()) {
    text += new TextDecoder().decode(part.value);
    await later(70);
  }
  t.equal(text, 'abc', 'the reader took its time');
  const stalled = served(() => sending(['a'], 1, true));
  const reader = (await stalled.stream.get(U + 'cut', null, {readTimeout: 30})).getReader();
  await reader.read();
  t.ok((await ends(reader.read())) instanceof stalled.TimedOut, 'the server went silent');
});

test('readTimeout: an SSE stream that names one reconnects after a silence', async t => {
  let calls = 0;
  const dm = served(() => {
    const answer = sending(['data: ' + ++calls + '\n\n'], 1, true);
    return new Response(answer.body, {headers: {'content-type': 'text/event-stream'}});
  });
  const seen = [];
  for await (const event of dm.sse(U + 'events', null, {readTimeout: 30, reconnect: 1})) {
    seen.push(event.data);
    if (seen.length === 2) break;
  }
  t.deepEqual(seen, ['1', '2']);
});

test('readTimeout: the envelope keeps what the response says of itself', async t => {
  const dm = served(() => {
    const answer = json({ok: true}, {status: 201, statusText: 'Made', headers: {etag: '"1"'}});
    Object.defineProperties(answer, {url: {value: U + 'final'}, redirected: {value: true}});
    return answer;
  }, 1000);
  const {response, status, etag, data} = await dm.full.get(U + 'first', null, {cache: false});
  t.deepEqual(
    [response.url, response.redirected, response.statusText, status, etag, data],
    [U + 'final', true, 'Made', 201, '"1"', {ok: true}]
  );
});

test("readTimeout: a caller's abort and a whole call's timeout keep their own errors", async t => {
  // as fetch does, the body fails when its request is aborted
  const dm = served(({signal}) => {
    const start = controller => {
      signal.addEventListener('abort', () => controller.error(signal.reason), {once: true});
      controller.enqueue(new TextEncoder().encode('{"a":'));
    };
    return new Response(new ReadableStream({start}));
  }, 1000);
  const caller = new AbortController();
  setTimeout(() => caller.abort(new Error('moved on')), 20);
  const options = {cache: false, track: false};
  const aborted = await ends(dm.get(U + 'x', null, {...options, signal: caller.signal}));
  t.equal(aborted.message, 'moved on', "the caller's own reason");
  const timed = await ends(dm.get(U + 'y', null, {...options, timeout: 20}));
  t.ok(timed instanceof dm.TimedOut, 'the timeout');
  t.doesNotMatchString(String(timed.cause?.message), /nothing received/);
});
