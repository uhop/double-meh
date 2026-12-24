import test from 'tape-six';
import {io, json, serve, reset} from './helper.js';

const feed = (writable, text) => {
  const w = writable.getWriter();
  return (async () => {
    await w.write(new TextEncoder().encode(text));
    await w.close();
  })();
};

test('io.stream.get yields the response body as a ReadableStream', async t => {
  serve(() => new Response('chunk-data', {status: 200}));
  const body = await io.stream.get('https://example.com/file');
  t.equal(typeof body.getReader, 'function', 'a ReadableStream comes back');
  t.equal(await new Response(body).text(), 'chunk-data', 'stream carries the payload');
  await reset();
});

test('io.stream.get still composes query', async t => {
  let seenUrl;
  serve(request => {
    seenUrl = request.url;
    return new Response('ok');
  });
  await io.stream.get('https://example.com/file', {page: 2});
  t.equal(seenUrl, 'https://example.com/file?page=2', 'query merged onto the streaming GET');
  await reset();
});

test('io.put accepts a {readable} chain/duplex as the body', async t => {
  let seen;
  serve(async request => {
    seen = await new Response(request.body).text();
    return json({ok: 1});
  });
  const {readable, writable} = new TransformStream();
  const done = feed(writable, 'piped-body');
  await io.put('https://example.com/x', {readable}, {as: 'text'});
  await done;
  t.equal(seen, 'piped-body', 'the .readable side was used as the request body');
  await reset();
});

test('io.stream.put streams the request up and the response back as a duplex', async t => {
  serve(async request => {
    const sent = await new Response(request.body).text();
    return new Response('echo:' + sent, {status: 200});
  });
  const up = io.stream.put('https://example.com/data', {as: 'text'});
  const done = feed(up.writable, 'hello');
  const out = await new Response(up.readable).text();
  await done;
  t.equal(out, 'echo:hello', 'request streamed up, response streamed back');
  const env = await up.response;
  t.equal(env.status, 200, '.response carries the metadata');
  await reset();
});

test('io.stream.put: a non-2xx errors the readable and rejects .response', async t => {
  serve(async request => {
    await new Response(request.body).arrayBuffer();
    return new Response('boom', {status: 500});
  });
  const up = io.stream.put('https://example.com/data', {as: 'text'});
  const done = feed(up.writable, 'x');
  try {
    await new Response(up.readable).text();
    t.fail('reading the response should reject on a 5xx');
  } catch {
    t.pass('the response stream errored on a 5xx');
  }
  await done;
  try {
    await up.response;
    t.fail('.response should reject on a 5xx');
  } catch (error) {
    t.ok(error instanceof io.BadStatus, '.response rejects with BadStatus');
  }
  await reset();
});

test('io.stream.post is the duplex form for POST', async t => {
  serve(async request => new Response('got:' + (await new Response(request.body).text())));
  const up = io.stream.post('https://example.com/data', {as: 'text'});
  const done = feed(up.writable, 'z');
  const out = await new Response(up.readable).text();
  await done;
  t.equal(out, 'got:z', 'POST duplex streams like the PUT form');
  await reset();
});

const REASON = {error: 'not yours', code: 'forbidden'};

const failure = promise =>
  promise.then(
    () => ({name: 'none'}),
    error => error
  );

/** Every way to make a streamed call, each answering with the call's failure. */
const streamedCalls = {
  'io.stream.get': (url, options) => failure(io.stream.get(url, null, options)),
  'stream: true': (url, options) => failure(io.get(url, null, {...options, stream: true})),
  'io.stream.put': (url, options) => {
    const up = io.stream.put(url, options);
    up.writable.close().catch(() => {});
    return failure(up.response);
  },
  'io.records': (url, options) => failure(io.records.get(url, null, options).next()),
  'io.sse': (url, options) => failure(io.sse(url, null, {...options, reconnect: 0}).next())
};

test('a refused stream carries the reason the server gave', async t => {
  serve(() => json(REASON, {status: 403}));
  for (const [name, call] of Object.entries(streamedCalls)) {
    const error = await call('https://example.com/refused');
    t.ok(error instanceof io.BadStatus, name + ': BadStatus');
    t.deepEqual([error.status, error.data, error.problem], [403, REASON, REASON], name);
  }
  const up = io.stream.put('https://example.com/refused');
  up.response.catch(() => {});
  up.writable.close().catch(() => {});
  const error = await failure(new Response(up.readable).text());
  t.ok(error instanceof Error, 'the readable side of a refused duplex fails');
  await reset();
});

/** A refusal whose body is made by `pull`, and whether it was cancelled. */
const refusing = pull => {
  const state = {cancelled: 0, sent: 0};
  const handler = () =>
    new Response(
      new ReadableStream({
        pull: controller => pull(controller, state),
        cancel: () => {
          ++state.cancelled;
        }
      }),
      {status: 500, headers: {'content-type': 'application/json'}}
    );
  return {state, handler};
};

test('a refusal that never ends is cut at 1 MiB, and the rest is cancelled', async t => {
  const chunk = new Uint8Array(100_000).fill(120);
  for (const [name, call] of Object.entries(streamedCalls)) {
    const {state, handler} = refusing((controller, state) => {
      // a test of the limit: without one, the body ends here
      if (state.sent > 5_000_000) return controller.close();
      state.sent += chunk.byteLength;
      controller.enqueue(chunk);
    });
    serve(handler);
    const error = await call('https://example.com/endless');
    t.ok(error instanceof io.BadStatus, name + ': BadStatus');
    t.equal(error.data?.length, 1024 * 1024, name + ': the start of it, as text');
    t.ok(state.cancelled === 1 && state.sent < 2 * 1024 * 1024, name + ': the rest is let go');
  }
  await reset();
});

test('a refusal that goes silent is given up after 10 seconds with what came', async t => {
  const real = globalThis.setTimeout;
  const asked = [];
  globalThis.setTimeout = (fn, ms, ...args) => {
    asked.push(ms);
    return real(fn, ms === 10_000 ? 20 : ms, ...args);
  };
  try {
    const {state, handler} = refusing((controller, state) => {
      if (state.sent++) return new Promise(() => {});
      controller.enqueue(new TextEncoder().encode('{"error":"half é').slice(0, -1));
    });
    serve(handler);
    const error = await failure(io.stream.get('https://example.com/silent'));
    t.ok(error instanceof io.BadStatus, 'BadStatus, not a timeout');
    t.equal(error.data, '{"error":"half ', 'whole characters, unparsed');
    t.ok(asked.includes(10_000));
    t.equal(state.cancelled, 1);
  } finally {
    globalThis.setTimeout = real;
  }
  await reset();
});

test('a refusal whose body breaks keeps its status and what came', async t => {
  const {handler} = refusing((controller, state) => {
    if (state.sent++) controller.error(new TypeError('connection lost'));
    else controller.enqueue(new TextEncoder().encode('no such'));
  });
  serve(handler);
  const error = await failure(io.stream.get('https://example.com/broken'));
  t.ok(error instanceof io.BadStatus, 'BadStatus');
  t.equal(error.data, 'no such');
  await reset();
});

test("a caller's abort and a timeout end the read of a refusal as they end any call", async t => {
  const {handler} = refusing(() => new Promise(() => {}));
  serve(handler);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 10);
  const aborted = await failure(
    io.stream.get('https://example.com/abort', null, {signal: controller.signal})
  );
  t.equal(aborted, controller.signal.reason, 'the abort');
  const timed = await failure(io.stream.get('https://example.com/timeout', null, {timeout: 10}));
  t.ok(timed instanceof io.TimedOut, 'the timeout');
  await reset();
});

test('a refused stream reaches the response inspectors and the events as any refusal does', async t => {
  serve(() => json(REASON, {status: 403}));
  const seen = [];
  const inspector = {fn: envelope => void seen.push(envelope.data), match: 'https://example.com/'};
  const onFailure = error => seen.push(error.status);
  const onSuccess = () => seen.push('success');
  io.responseInspectors.push(inspector);
  io.on('failure', onFailure).on('success', onSuccess);
  try {
    await failure(io.records.get('https://example.com/seen').next());
  } finally {
    io.responseInspectors.splice(io.responseInspectors.indexOf(inspector), 1);
    io.off('failure', onFailure).off('success', onSuccess);
  }
  t.deepEqual(seen, [REASON, 403]);
  await reset();
});

test('ignoreBadStatus hands over the stream of a refusal', async t => {
  serve(() => json(REASON, {status: 403}));
  const body = await io.stream.get('https://example.com/kept', null, {ignoreBadStatus: true});
  t.deepEqual(await new Response(body).json(), REASON);
  await reset();
});

test('a stream that an inspector refuses is cancelled', async t => {
  let cancelled = false;
  const body = () => new ReadableStream({cancel: () => void (cancelled = true)});
  serve(() => new Response(body(), {headers: {'x-refused': '1'}}));
  const refuse = {
    fn: envelope => (envelope.headers['x-refused'] ? {...envelope, ok: false} : undefined),
    match: 'https://example.com/'
  };
  io.responseInspectors.push(refuse);
  try {
    const error = await failure(io.stream.get('https://example.com/inspected'));
    t.ok(error instanceof io.BadStatus, 'BadStatus');
    t.ok(cancelled, 'nobody is left to read it');
  } finally {
    io.responseInspectors.splice(io.responseInspectors.indexOf(refuse), 1);
  }
  await reset();
});
