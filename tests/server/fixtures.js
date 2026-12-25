// tape6-server plugin: wire fixtures for double-meh integration tests.
// Stateful routes key their state by `scope` (query param or X-Scope header) minted per test,
// so parallel workers sharing one server can't collide; scopes are swept lazily by TTL.

const SCOPE_TTL = 5 * 60 * 1000;

// spelled out rather than imported: the fixtures plugin is loaded by the test server, not by src
const BUNDLE_MIME = 'application/vnd.double-meh.bundle+json';
const BUNDLE_JSONL_MIME = 'application/vnd.double-meh.bundle+jsonl';

const json = (data, init = {}) =>
  new Response(JSON.stringify(data), {
    status: init.status || 200,
    headers: {'content-type': 'application/json', ...(init.headers || {})}
  });

export default async function fixtures() {
  const scopes = new Map();

  const scopeOf = (request, url) => {
    const id = url.searchParams.get('scope') || request.headers.get('x-scope') || 'default';
    const now = Date.now();
    for (const [key, value] of scopes) if (now - value.touched > SCOPE_TTL) scopes.delete(key);
    let state = scopes.get(id);
    if (!state) {
      state = {counters: {}, version: 1, data: {seed: 'initial'}, uploads: []};
      scopes.set(id, state);
    }
    state.touched = now;
    return state;
  };

  const routes = {
    echo: async request =>
      json({
        method: request.method,
        url: request.url,
        headers: Object.fromEntries(request.headers),
        body: request.body ? await request.text() : null
      }),

    status: (request, url) => {
      const code = Number(url.searchParams.get('code')) || 200;
      const headers = {};
      const retryAfter = url.searchParams.get('retryAfter');
      if (retryAfter) headers['retry-after'] = retryAfter;
      return json({code}, {status: code, headers});
    },

    delay: async (request, url) => {
      const ms = Number(url.searchParams.get('ms')) || 0;
      await new Promise(resolve => setTimeout(resolve, ms));
      return json({delayed: ms});
    },

    // the scope's first `times` hits hold their answer for `ms`, or until the client leaves
    stall: async (request, url, state) => {
      const times = Number(url.searchParams.get('times')) || 1;
      if (state.counters.stall > times) return json({stalled: false});
      const ms = Number(url.searchParams.get('ms')) || 2000;
      await new Promise(resolve => {
        const timer = setTimeout(resolve, ms);
        request.signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            resolve(undefined);
          },
          {once: true}
        );
      });
      return json({stalled: true});
    },

    // the scope's first `times` hits send half their answer and go silent until the client leaves
    cut: (request, url, state) => {
      const times = Number(url.searchParams.get('times')) || 1;
      if (state.counters.cut > times) return json({cut: false});
      const stream = new ReadableStream({
        start: controller => controller.enqueue(new TextEncoder().encode('{"cut":')),
        cancel: () => {
          state.counters.left = (state.counters.left || 0) + 1;
        }
      });
      return new Response(stream, {headers: {'content-type': 'application/json'}});
    },

    // a refusal that sends until the client leaves, at a pace: WebKit takes in all that a local
    // server can send, and its page gets no turn to stop it
    flood: (request, url, state) => {
      const chunk = new Uint8Array(65536).fill(120);
      const stream = new ReadableStream({
        pull: async controller => {
          await new Promise(resolve => setTimeout(resolve, 5));
          controller.enqueue(chunk);
        },
        cancel: () => {
          state.counters.left = (state.counters.left || 0) + 1;
        }
      });
      return new Response(stream, {status: 500, headers: {'content-type': 'text/plain'}});
    },

    // a job: the POST answers 202 with the monitor, which reads "running" for `polls` reads and
    // then sends the reader to the result with 303, the way the async request-reply pattern does
    job: (request, url, state) => {
      const scope = encodeURIComponent(url.searchParams.get('scope') || 'default');
      const polls = Number(url.searchParams.get('polls')) || 2;
      if (request.method === 'POST') {
        return json(
          {status: 'queued', poll: {initial_ms: 10, factor: 1, max_ms: 10, jitter_ms: 0}},
          {status: 202, headers: {location: `/--io/job?scope=${scope}&polls=${polls}`}}
        );
      }
      state.jobPolls = (state.jobPolls || 0) + 1;
      if (state.jobPolls <= polls)
        return json({status: 'running'}, {headers: {'retry-after': '0'}});
      return new Response(null, {
        status: 303,
        headers: {location: `/--io/job-result?scope=${scope}`}
      });
    },

    'job-result': () => json({answers: [42]}),

    etag: async (request, url, state) => {
      if (request.method === 'PUT') {
        const expected = request.headers.get('if-match');
        if (expected && expected !== `"v${state.version}"`) {
          return json({error: 'precondition failed'}, {status: 412});
        }
        state.data = request.body ? await request.json() : {};
        ++state.version;
        return json({version: state.version}, {headers: {etag: `"v${state.version}"`}});
      }
      const etag = `"v${state.version}"`;
      if (request.headers.get('if-none-match') === etag) {
        return new Response(null, {status: 304, headers: {etag}});
      }
      return json({version: state.version, data: state.data}, {headers: {etag}});
    },

    // returns an async iterable: the server streams it as JSONL (generator sugar)
    jsonl: (request, url) => {
      const n = Number(url.searchParams.get('n')) || 10;
      return (async function* () {
        for (let i = 0; i < n; ++i) yield {n: i};
      })();
    },

    sse: (request, url) => {
      const n = Number(url.searchParams.get('n')) || 5;
      const drop = Number(url.searchParams.get('drop')) || Infinity;
      const ms = Number(url.searchParams.get('ms')) || 2;
      const last = request.headers.get('last-event-id');
      let id = last === null ? 0 : Number(last) + 1;
      if (id >= n) return new Response(null, {status: 204}); // ends the subscription
      let sent = 0;
      let timer;
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          const push = () => {
            if (id >= n || sent >= drop) return void controller.close();
            controller.enqueue(encoder.encode(`id: ${id}\ndata: {"n":${id}}\n\n`));
            ++id;
            ++sent;
            timer = setTimeout(push, ms);
          };
          push();
        },
        cancel() {
          clearTimeout(timer);
        }
      });
      return new Response(stream, {headers: {'content-type': 'text/event-stream'}});
    },

    upload: async (request, url, state) => {
      if (request.method === 'GET') return json(state.uploads.at(-1) ?? null);
      let bytes = 0;
      let chunks = 0;
      if (request.body) {
        for await (const chunk of request.body) {
          bytes += chunk.byteLength;
          ++chunks;
        }
      }
      const record = {method: request.method, bytes, chunks};
      state.uploads.push(record);
      return json(record);
    },

    counters: (request, url, state) => json(state.counters),

    // reference bundler: unpacks a v1 bundle request, dispatches parts through the same routes
    bundle: async request => {
      const doc = request.body ? await request.json() : null;
      if (!doc || !Array.isArray(doc.parts)) return json({error: 'wrong payload'}, {status: 400});
      const runPart = async part => {
        // as the real bundler does by default: a part it doesn't run as asked is refused, never
        // silently run as a GET
        const method = String(part.method || 'GET').toUpperCase();
        if (method !== 'GET') {
          return {
            id: part.id,
            url: part.url,
            status: 405,
            synthetic: true,
            headers: {'content-type': 'text/plain'},
            body: 'method not allowed in a part: ' + method
          };
        }
        const sub = new Request(new URL(part.url, request.url), {headers: part.headers || {}});
        let response;
        try {
          response = (await dispatch(sub)) || new Response('not found', {status: 404});
          // generator-sugar routes (jsonl) stream — by design not bundlable
          if (!(response instanceof Response)) throw new Error('streaming route is not bundlable');
        } catch (error) {
          return {
            id: part.id,
            url: part.url,
            status: 502,
            synthetic: true,
            headers: {'content-type': 'text/plain'},
            body: String((error && error.message) || error)
          };
        }
        const headers = Object.fromEntries(response.headers);
        const out = {id: part.id, url: part.url, status: response.status, headers};
        if (response.status !== 204 && response.status !== 304) {
          out.body = /json/.test(headers['content-type'] || '')
            ? await response.json()
            : await response.text();
        }
        return out;
      };
      const wantsStream = (request.headers.get('accept') || '')
        .split(',')
        .some(entry => entry.split(';')[0].trim() === BUNDLE_JSONL_MIME);
      if (wantsStream) {
        const encoder = new TextEncoder();
        const body = new ReadableStream({
          async start(controller) {
            controller.enqueue(encoder.encode(JSON.stringify({v: 1}) + '\n'));
            // concurrent and written on completion — the whole point of the streamed framing
            await Promise.all(
              doc.parts.map(async part => {
                const out = await runPart(part);
                controller.enqueue(encoder.encode(JSON.stringify(out) + '\n'));
              })
            );
            controller.close();
          }
        });
        return new Response(body, {headers: {'content-type': BUNDLE_JSONL_MIME}});
      }
      const parts = [];
      for (const part of doc.parts) parts.push(await runPart(part));
      return new Response(JSON.stringify({v: 1, parts}), {
        headers: {'content-type': BUNDLE_MIME}
      });
    }
  };

  const dispatch = async request => {
    const url = new URL(request.url);
    const route = url.pathname.slice('/--io/'.length).replace(/\/+$/, '');
    const handler = routes[route];
    if (!handler) return undefined; // pass on
    const state = scopeOf(request, url);
    if (route !== 'counters') state.counters[route] = (state.counters[route] || 0) + 1;
    return handler(request, url, state);
  };

  return {name: 'double-meh-fixtures', prefix: '/--io/', fetch: dispatch};
}
