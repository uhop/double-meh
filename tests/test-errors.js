import test from 'tape-six';
import {io, json, serve, reset} from './helper.js';

test('a user abort surfaces as AbortError, not FailedIO', async t => {
  serve(() => new Promise(() => {}));
  const controller = new AbortController();
  const promise = io.get('https://example.com/abort', null, {signal: controller.signal});
  controller.abort();
  try {
    await promise;
    t.fail('expected a throw');
  } catch (error) {
    t.equal(error.name, 'AbortError', 'abort passed through');
    t.notOk(error instanceof io.IOError, 'not wrapped');
  }
  await reset();
});

test('timeout produces TimedOut', async t => {
  serve(() => new Promise(() => {}));
  try {
    await io.get('https://example.com/slow', null, {timeout: 20});
    t.fail('expected a throw');
  } catch (error) {
    t.ok(error instanceof io.TimedOut, 'TimedOut thrown');
    t.ok(error instanceof io.FailedIO, 'TimedOut is a FailedIO');
    t.ok(error instanceof io.IOError, 'and an IOError');
  }
  await reset();
});

test('a network failure wraps into FailedIO with the cause preserved', async t => {
  serve(() => Promise.reject(new Error('boom')));
  try {
    await io.get('https://example.com/nf');
    t.fail('expected a throw');
  } catch (error) {
    t.ok(error instanceof io.FailedIO, 'FailedIO');
    t.equal(error.message, 'boom', 'message from the cause');
    t.equal(error.cause && error.cause.message, 'boom', 'original error on .cause');
  }
  await reset();
});

test('malformed JSON on a 200 fails loudly with the response attached', async t => {
  serve(() => new Response('{oops', {headers: {'content-type': 'application/json'}}));
  try {
    await io.get('https://example.com/badjson', null, {cache: false});
    t.fail('expected a throw');
  } catch (error) {
    t.ok(error instanceof io.FailedIO, 'FailedIO');
    t.ok(error.cause instanceof SyntaxError, 'SyntaxError on .cause');
    t.ok(error.response, 'the response is attached');
  }
  await reset();
});

test('an empty JSON body decodes as undefined', async t => {
  serve(() => new Response('', {status: 200, headers: {'content-type': 'application/json'}}));
  const data = await io.get('https://example.com/empty');
  t.equal(data, undefined, 'empty body → undefined');
  await reset();
});

test('BadStatus carries the inspected envelope data', async t => {
  serve(() => json({code: 'X_FAILED'}, {status: 500}));
  const normalize = envelope => {
    envelope.data = {normalized: true, original: envelope.data};
  };
  io.inspect.response(normalize);
  try {
    await io.get('https://example.com/norm');
    t.fail('expected a throw');
  } catch (error) {
    t.ok(error instanceof io.BadStatus, 'BadStatus');
    t.ok(error.data.normalized, 'inspector-normalized data on the error');
  } finally {
    // the instance is shared: the bundle service's own inspector sits in the same list
    const index = io.responseInspectors.findIndex(entry => entry.fn === normalize);
    if (index >= 0) io.responseInspectors.splice(index, 1);
  }
  await reset();
});

test('download progress reports received bytes', async t => {
  serve(
    () =>
      new Response('0123456789', {
        headers: {'content-type': 'text/plain', 'content-length': '10'}
      })
  );
  const seen = [];
  const data = await io.get('https://example.com/prog', null, {
    cache: false,
    onDownloadProgress: info => seen.push(info)
  });
  t.equal(data, '0123456789', 'body decoded');
  t.ok(seen.length > 0, 'progress reported');
  t.equal(seen[seen.length - 1].loaded, 10, 'final loaded matches the size');
  await reset();
});

test('an abort while a metered body arrives surfaces as the abort', async t => {
  serve(({signal}) => {
    const start = controller => {
      signal.addEventListener('abort', () => controller.error(signal.reason), {once: true});
      controller.enqueue(new TextEncoder().encode('{"a":'));
    };
    return new Response(new ReadableStream({start}));
  });
  for (const reason of [undefined, new Error('moved on')]) {
    const controller = new AbortController();
    setTimeout(() => controller.abort(reason), 10);
    const error = await io
      .get('https://example.com/metered-abort', null, {
        cache: false,
        track: false,
        signal: controller.signal,
        onDownloadProgress: () => {}
      })
      .catch(error => error);
    t.equal(error, controller.signal.reason, reason ? 'a reason of its own' : 'an AbortError');
  }
  await reset();
});

test("an engine's own AbortError does not hide the caller's reason", async t => {
  serve(({signal}) => {
    const start = controller => {
      signal.addEventListener('abort', () => controller.error(signal.reason), {once: true});
    };
    return new Response(new ReadableStream({start}));
  });
  // Firefox fails the read of a body that the page made with an error like this one
  const decode = source =>
    source.text().catch(() => {
      throw new DOMException('The operation was aborted.', 'AbortError');
    });
  const controller = new AbortController();
  setTimeout(() => controller.abort(new Error('moved on')), 10);
  const error = await io
    .get('https://example.com/engine-abort', null, {
      cache: false,
      signal: controller.signal,
      decode
    })
    .catch(error => error);
  t.equal(error, controller.signal.reason);
  await reset();
});

test('lifecycle events fire around a request', async t => {
  const events = [];
  const onRequest = () => events.push('request');
  const onSuccess = () => events.push('success');
  const onFailure = () => events.push('failure');
  io.on('request', onRequest).on('success', onSuccess).on('failure', onFailure);
  serve(() => json({ok: true}));
  await io.get('https://example.com/ev', null, {cache: false});
  serve(() => json({}, {status: 500}));
  try {
    await io.get('https://example.com/ev-fail', null, {cache: false});
  } catch {
    // expected
  }
  io.off('request', onRequest).off('success', onSuccess).off('failure', onFailure);
  t.deepEqual(events, ['request', 'success', 'request', 'failure'], 'events in order');
  await reset();
});

test('io.inFlight: the call an event ends is no longer counted when the event fires', async t => {
  const seen = [];
  const note = name => () => seen.push([name, io.inFlight]);
  const listeners = ['request', 'success', 'failure'].map(name => [name, note(name)]);
  for (const [name, fn] of listeners) io.on(name, fn);
  try {
    serve(() => json({ok: true}));
    await io.get('https://example.com/count', null, {cache: false});
    serve(() => json({}, {status: 500}));
    await t.rejects(io.get('https://example.com/count-fail', null, {cache: false}));
  } finally {
    for (const [name, fn] of listeners) io.off(name, fn);
  }
  t.deepEqual(
    seen,
    [
      ['request', 1],
      ['success', 0],
      ['request', 1],
      ['failure', 0]
    ],
    'a spinner that reads the count in each event goes away'
  );
  await reset();
});

test('io.inFlight: a request listener that throws leaves nothing counted', async t => {
  const failures = [];
  const broken = () => {
    throw new Error('broken listener');
  };
  const onFailure = error => failures.push(error.message);
  io.on('request', broken).on('failure', onFailure);
  serve(() => json({ok: true}));
  try {
    await t.rejects(io.get('https://example.com/broken-listener', null, {cache: false}));
  } finally {
    io.off('request', broken).off('failure', onFailure);
  }
  t.equal(io.inFlight, 0, 'the call that never went out is not in flight');
  t.deepEqual(failures, ['broken listener'], 'the run threw, so it reports a failure');
  await reset();
});

test('problem: a problem+json body is the parsed problem document', async t => {
  serve(
    () =>
      new Response(JSON.stringify({type: 'about:blank', title: 'Nope', detail: 'No such unit'}), {
        status: 422,
        headers: {'content-type': 'application/problem+json'}
      })
  );
  try {
    await io.get('https://example.com/p-json');
    t.fail('expected a throw');
  } catch (error) {
    t.ok(error instanceof io.BadStatus, 'BadStatus');
    t.equal(error.problem, error.data, 'problem IS the parsed data — no copy');
    t.equal(error.problem.title, 'Nope', 'RFC 9457 fields readable');
  }
  await reset();
});

test('problem: a mislabeled JSON envelope is sniffed and parsed', async t => {
  serve(
    () =>
      new Response(' {"errorCode": 17, "reason": "legacy"} ', {
        status: 500,
        headers: {'content-type': 'text/plain'}
      })
  );
  try {
    await io.get('https://example.com/p-legacy');
    t.fail('expected a throw');
  } catch (error) {
    t.equal(typeof error.data, 'string', 'data faithfully reflects the decode (text)');
    t.deepEqual(error.problem, {errorCode: 17, reason: 'legacy'}, 'problem is the parsed envelope');
    t.equal(error.problem, error.problem, 'parsed once — memoized');
  }
  await reset();
});

test('a refusal labeled JSON that does not parse keeps its status and its text', async t => {
  const page = '<h1>Bad gateway</h1>';
  const headers = {'content-type': 'application/json'};
  serve(() => new Response(page, {status: 502, headers}));
  const error = await io.get('https://example.com/gateway', null, {cache: false}).catch(e => e);
  t.ok(error instanceof io.BadStatus, 'BadStatus');
  t.deepEqual([error.status, error.data, error.problem], [502, page, undefined]);
  const kept = await io.full
    .get('https://example.com/gateway', null, {ignoreBadStatus: true})
    .catch(e => e);
  t.deepEqual([kept.status, kept.data], [502, page], 'an envelope kept on purpose');
  serve(() => new Response(page, {headers}));
  const broken = await io.get('https://example.com/ok', null, {cache: false}).catch(e => e);
  t.ok(broken instanceof io.FailedIO, 'a success that does not parse is still a failure');
  t.ok(broken.cause instanceof SyntaxError);
  await reset();
});

test('problem: a JSON array envelope parses too', async t => {
  serve(
    () =>
      new Response('[{"field": "name", "message": "required"}]', {
        status: 400,
        headers: {'content-type': 'text/plain'}
      })
  );
  try {
    await io.get('https://example.com/p-array');
    t.fail('expected a throw');
  } catch (error) {
    t.deepEqual(error.problem, [{field: 'name', message: 'required'}], 'array envelopes work');
  }
  await reset();
});

test('problem: unparseable bodies yield undefined', async t => {
  const cases = [
    ['<!doctype html><h1>502 Bad Gateway</h1>', 'text/html'],
    ['{oops, not json', 'text/plain'],
    ['plain refusal', 'text/plain'],
    ['', 'text/plain']
  ];
  for (const [body, type] of cases) {
    serve(() => new Response(body, {status: 502, headers: {'content-type': type}}));
    try {
      await io.get('https://example.com/p-una?b=' + encodeURIComponent(body.slice(0, 8)));
      t.fail('expected a throw');
    } catch (error) {
      t.equal(error.problem, undefined, `no parse for ${JSON.stringify(body.slice(0, 12))}`);
    }
    await reset();
  }
});

test("problem: a forced decode reads a refusal by its Content-Type, the server's reason", async t => {
  serve(request =>
    request.url.endsWith('/ok')
      ? new Response('zip bytes', {headers: {'content-type': 'application/zip'}})
      : new Response('{"error": "not yours", "code": "forbidden"}', {
          status: 403,
          headers: {'content-type': 'application/json'}
        })
  );
  const blob = await io.get('https://example.com/p-blob/ok', null, {decode: 'blob'});
  t.ok(blob instanceof Blob, 'a success decodes as the call asks');
  try {
    await io.get('https://example.com/p-blob/no', null, {decode: 'blob'});
    t.fail('expected a throw');
  } catch (error) {
    t.deepEqual(error.data, {error: 'not yours', code: 'forbidden'}, 'the refusal parsed');
    t.deepEqual(error.problem, {error: 'not yours', code: 'forbidden'}, 'and its problem');
  }
  const kept = await io.full.get('https://example.com/p-blob/no', null, {
    decode: 'text',
    ignoreBadStatus: true
  });
  t.deepEqual(kept.data, {error: 'not yours', code: 'forbidden'}, 'kept as data alike');
  const answered = await io.get('https://example.com/p-blob/no', null, {
    decode: res => (res.ok ? 'fine' : res.status),
    ignoreBadStatus: true
  });
  t.equal(answered, 403, 'a function decoder sees the refusal itself');
  await t.rejects(
    io.get('https://example.com/p-blob/no', null, {decode: 'nope'}),
    e => e instanceof io.FailedIO && e.cause instanceof TypeError,
    'an unknown mode is refused on a refusal too'
  );
  await reset();
});

test('problem: a MIME processor is the seam for XML and other legacy types', async t => {
  const dm = io.create();
  dm.registerMime({
    match: contentType => contentType.startsWith('application/vnd.legacy+xml'),
    decode: async source => {
      const text = await source.text();
      const match = /<error code="(\d+)">([^<]*)<\/error>/.exec(text);
      return match ? {code: Number(match[1]), message: match[2]} : {raw: text};
    }
  });
  dm.mock(
    () => true,
    () =>
      new Response('<error code="42">meaning not found</error>', {
        status: 500,
        headers: {'content-type': 'application/vnd.legacy+xml'}
      })
  );
  try {
    await dm.get('https://example.com/p-xml');
    t.fail('expected a throw');
  } catch (error) {
    t.deepEqual(
      error.problem,
      {code: 42, message: 'meaning not found'},
      'the processor-decoded envelope is the problem'
    );
    t.equal(error.problem, error.data, 'and it is data itself');
  }
});

/** The rejections that nobody handled while `act` ran. */
const strayRejections = async act => {
  const strays = [];
  const {process} = globalThis;
  const onStray = event => {
    event.preventDefault?.();
    strays.push(event.reason ?? event);
  };
  if (process?.on) process.on('unhandledRejection', onStray);
  else addEventListener('unhandledrejection', onStray);
  await act();
  await new Promise(resolve => setTimeout(resolve, 20));
  if (process?.off) process.off('unhandledRejection', onStray);
  else removeEventListener('unhandledrejection', onStray);
  return strays;
};

test('a call aborted before it is sent leaves no rejection behind', async t => {
  serve(async request => {
    request.signal.throwIfAborted();
    return json({});
  });
  const url = 'https://example.com/aborted-early';
  const calls = {
    post: options => io.post(url, {a: 1}, options),
    'post with retry': options => io.post(url, {a: 1}, {...options, retry: true}),
    'post with readTimeout': options => io.post(url, {a: 1}, {...options, readTimeout: 1000}),
    'untracked get': options => io.get(url, null, {...options, track: false}),
    'streamed get': options => io.stream.get(url, null, options)
  };
  const strays = await strayRejections(async () => {
    for (const [name, call] of Object.entries(calls)) {
      const before = await call({signal: AbortSignal.abort()}).catch(error => error);
      t.equal(before.name, 'AbortError', name + ', aborted before the call');
      const controller = new AbortController();
      const pending = call({signal: controller.signal});
      controller.abort();
      const during = await pending.catch(error => error);
      t.equal(during.name, 'AbortError', name + ', aborted in the same turn');
    }
  });
  t.deepEqual(strays, [], 'the caller had them all');
  await reset();
});
