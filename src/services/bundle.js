// @ts-self-types="./bundle.d.ts"
import {lines, parsedBadStatus} from '../records.js';
import {nullBodyStatus} from '../envelope.js';

export const REQUEST_MIME = 'application/vnd.double-meh.bundle-request+json';
export const BUNDLE_MIME = 'application/vnd.double-meh.bundle+json';
export const BUNDLE_JSONL_MIME = 'application/vnd.double-meh.bundle+jsonl';

// BUNDLE_MIME is a string prefix of BUNDLE_JSONL_MIME, so a startsWith test would confuse the two
const essence = type => type.split(';')[0].trim();

// the whitelist that rides per part: identity + conditionals; auth/cookies stay on the outer request
const PART_HEADERS = [
  'accept',
  'accept-language',
  'if-none-match',
  'if-modified-since',
  'content-type'
];
const jsonRe = /^application\/(?:[\w.+-]+\+)?json\b/;

// a part's body has to be in hand when the parts are built; a Blob, a stream, or FormData is not
const encodable = body =>
  body == null ||
  typeof body === 'string' ||
  body instanceof ArrayBuffer ||
  ArrayBuffer.isView(body);

const toBase64 = bytes => {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
};

// encoded as a response part's body is: an inline value is JSON, a string is text, base64 is
// bytes. JSON goes inline only when it reserializes to the same text, so the bundler sends the
// bytes this request would have sent; a JSON string never does, since an inline string is text.
const encodePartBody = request => {
  const body = request.body;
  if (body == null) return {};
  if (typeof body === 'string') {
    if (jsonRe.test(essence(request.headers.get('content-type') || ''))) {
      try {
        const value = JSON.parse(body);
        if (typeof value !== 'string' && JSON.stringify(value) === body) return {body: value};
      } catch {}
    }
    return {body};
  }
  const bytes =
    body instanceof ArrayBuffer
      ? new Uint8Array(body)
      : new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  return {body: toBase64(bytes), encoding: 'base64'};
};

const matches = (match, url) =>
  match == null ||
  (typeof match === 'string'
    ? url.startsWith(match)
    : match instanceof RegExp
      ? match.test(url)
      : !!match(url));

const hostOf = url => {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return undefined;
  }
};

// a bundler fetches on the page's behalf, often from inside the network the APIs live on, so what
// it will be handed is a security boundary and not only routing. A string prefix is the wrong
// tool for it: 'https://api.example.com' also prefixes 'https://api.example.com.evil.test'.
// Compare the parsed host instead, and fail closed on a URL that will not parse.
const hostMatches = (host, url) => {
  if (host == null) return true;
  const actual = hostOf(url);
  if (actual === undefined) return false;
  if (typeof host === 'string') return host.toLowerCase() === actual;
  if (Array.isArray(host)) return host.some(one => String(one).toLowerCase() === actual);
  if (host instanceof RegExp) return host.test(actual);
  return !!host(actual);
};

const decodeBody = part => {
  if (part.body == null) return null;
  if (part.encoding === 'base64')
    return Uint8Array.from(atob(String(part.body)), c => c.charCodeAt(0));
  if (typeof part.body === 'string') return part.body;
  return JSON.stringify(part.body);
};

const toResponse = part => {
  const status = part.status || 200;
  const body = nullBodyStatus[status] ? null : decodeBody(part);
  return new Response(body, {
    status,
    statusText: part.statusText || '',
    headers: part.headers || {}
  });
};

export const installBundle = io => {
  let counter = 0;
  const byId = new Map();
  const pools = new Map();
  // the ids sent as QUERY parts, until their chunk ends: an answer whose waiter is gone (an
  // abort) carries only its URL, and must not be stored as that URL's GET
  const queryIds = new Set();
  // bundler URLs that answered a QUERY part with a synthetic 405; bounded by the bundlers
  const refusesQuery = new Set();

  const bundlers = [];

  const configFor = bundler => ({
    url: bundler.url,
    waitTime: bundler.waitTime ?? io.bundle.waitTime,
    maxSize: bundler.maxSize ?? io.bundle.maxSize,
    minSize: bundler.minSize ?? io.bundle.minSize,
    maxWait: bundler.maxWait ?? io.bundle.maxWait,
    streaming: bundler.streaming ?? io.bundle.streaming,
    retryIndividually: bundler.retryIndividually ?? io.bundle.retryIndividually,
    // per bundler, because what an endpoint and the hops in front of it accept is a property of
    // that deployment, not of the page
    method: bundler.method ?? io.bundle.method
  });

  const selectBundler = url => {
    // both narrow when both are given: host scopes, match refines by path
    for (const bundler of bundlers) {
      if (hostMatches(bundler.host, url) && matches(bundler.match, url)) return bundler;
    }
    return io.bundle.url ? io.bundle : null;
  };

  const poolOf = (bundler, name) => {
    let named = pools.get(bundler);
    if (!named) pools.set(bundler, (named = new Map()));
    let pool = named.get(name);
    if (!pool) {
      named.set(name, (pool = {bundler, name, waiters: [], timer: null}));
      const cfg = configFor(bundler);
      // a named bundle waits for an explicit flush; maxWait is the forgotten-flush safety net
      pool.timer = setTimeout(() => flushPool(pool), name ? cfg.maxWait : cfg.waitTime);
    }
    return pool;
  };

  const removePool = pool => {
    clearTimeout(pool.timer);
    const named = pools.get(pool.bundler);
    if (named) {
      named.delete(pool.name);
      if (!named.size) pools.delete(pool.bundler);
    }
  };

  const settle = (waiter, fn, value) => {
    if (waiter.settled) return;
    waiter.settled = true;
    byId.delete(waiter.id);
    if (waiter.cleanup) waiter.cleanup();
    fn(value);
  };

  const buildParts = waiters =>
    waiters.map(waiter => {
      const headers = {};
      for (const name of PART_HEADERS) {
        const value = waiter.request.headers.get(name);
        if (value != null) headers[name] = value;
      }
      const {method, url} = waiter.request;
      if (method === 'GET') return {id: waiter.id, url, method, headers};
      queryIds.add(waiter.id);
      return {id: waiter.id, url, method, headers, ...encodePartBody(waiter.request)};
    });

  const forget = waiters => {
    for (const waiter of waiters) queryIds.delete(waiter.id);
  };

  // already-settled waiters are left alone, so a mid-stream failure keeps the parts that landed
  // each request continues down its own chain, as though it had never been bundled
  const sendIndividually = waiters => {
    for (const waiter of waiters) {
      Promise.resolve()
        .then(waiter.next)
        .then(
          response => settle(waiter, waiter.resolve, response),
          error => settle(waiter, waiter.reject, error)
        );
    }
  };

  // a rejected envelope is a misconfiguration on one side or the other: the bundler does not
  // serve one of these URLs, or the endpoint is wrong. Off by default, because retrying hides
  // that and asks a bundler refusing on purpose to answer the same requests one at a time.
  const giveUp = (cfg, waiters, error) => {
    if (!cfg.retryIndividually) return failAll(waiters, error);
    sendIndividually(waiters.filter(waiter => !waiter.settled));
  };

  const failAll = (waiters, error) => {
    for (const waiter of waiters) {
      settle(
        waiter,
        waiter.reject,
        new io.FailedIO('io: bundle request failed', undefined, waiter.ctx.options, {cause: error})
      );
    }
  };

  const sweepUnclaimed = waiters => {
    for (const waiter of waiters) {
      if (!waiter.settled) {
        settle(
          waiter,
          waiter.reject,
          new io.FailedIO(
            'io: part missing from the bundle response',
            undefined,
            waiter.ctx.options
          )
        );
      }
    }
  };

  const sendBuffered = async (cfg, waiters) => {
    try {
      await io.full(
        cfg.url,
        {v: 1, parts: buildParts(waiters)},
        {
          method: cfg.method,
          bundle: false,
          cache: false,
          accept: BUNDLE_MIME,
          headers: {'Content-Type': REQUEST_MIME}
        }
      );
    } catch (error) {
      return void giveUp(cfg, waiters, error);
    }
    // matched ids were resolved by the unbundling inspector during the PUT's own finalize
    sweepUnclaimed(waiters);
  };

  const sendStreaming = async (cfg, waiters) => {
    let envelope;
    try {
      envelope = await io.full(
        cfg.url,
        {v: 1, parts: buildParts(waiters)},
        {
          method: cfg.method,
          bundle: false,
          cache: false,
          stream: true,
          ignoreBadStatus: true,
          accept: BUNDLE_JSONL_MIME + ', ' + BUNDLE_MIME,
          headers: {'Content-Type': REQUEST_MIME}
        }
      );
      if (!envelope.ok) throw await parsedBadStatus(envelope, cfg.url, undefined);
    } catch (error) {
      return void giveUp(cfg, waiters, error);
    }
    const body = envelope.data;
    const streamed = body && typeof body.getReader === 'function';
    try {
      if (streamed && essence(envelope.contentType || '') === BUNDLE_JSONL_MIME) {
        let header = false;
        for await (const raw of lines(body)) {
          const text = raw.trim();
          if (!text) continue;
          const record = JSON.parse(text);
          if (!header) {
            header = true;
            if (record && record.v !== 1) {
              throw new TypeError('io: unknown bundle version: ' + record.v);
            }
            continue;
          }
          // the payoff: each part resolves its waiter now, not after the last upstream lands
          applyPart(record);
        }
      } else {
        // the bundler declined the jsonl offer — read the buffered envelope off the stream
        const doc = streamed ? await new Response(body).json() : body;
        if (doc && Array.isArray(doc.parts)) for (const part of doc.parts) applyPart(part);
      }
    } catch (error) {
      // a torn or malformed stream, not a refusal: retrying one at a time would hide a protocol
      // fault, and the parts that already landed are settled either way
      return void failAll(waiters, error);
    }
    sweepUnclaimed(waiters);
  };

  const sendChunk = (cfg, waiters) =>
    (cfg.streaming ? sendStreaming(cfg, waiters) : sendBuffered(cfg, waiters)).finally(() =>
      forget(waiters)
    );

  const flushPool = pool => {
    removePool(pool);
    const waiters = pool.waiters.filter(waiter => !waiter.settled);
    if (!waiters.length) return Promise.resolve();
    const cfg = configFor(pool.bundler);
    if (waiters.length < Math.max(Math.min(cfg.minSize, cfg.maxSize), 1)) {
      // a degenerate bundle is not worth the round-trip
      sendIndividually(waiters);
      return Promise.resolve();
    }
    const sends = [];
    for (let i = 0; i < waiters.length; i += cfg.maxSize) {
      sends.push(sendChunk(cfg, waiters.slice(i, i + cfg.maxSize)));
    }
    return Promise.all(sends).then(() => undefined);
  };

  const flush = name => {
    const target = name == null ? '' : String(name);
    const list = [];
    for (const named of pools.values()) {
      const pool = named.get(target);
      if (pool) list.push(pool);
    }
    return Promise.all(list.map(flushPool)).then(() => undefined);
  };

  const optIn = options => {
    if (options.stream || options.transport || options.bust) return false;
    const method = (options.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'QUERY') return false;
    if (options.bundle !== undefined) return !!options.bundle;
    const d = io.bundle.theDefault;
    if (typeof d === 'function') return !!d(options);
    // a plain default predates QUERY parts, which a bundler serves only once its deployer opts in
    return method === 'GET' && !!d;
  };

  const handle = (request, ctx, next) => {
    const options = ctx.options;
    // a hand-over already answered this attempt, so there is nothing to bundle
    if (ctx.handOver || !optIn(options)) return null;
    const bundler = selectBundler(request.url);
    if (!bundler) {
      if (options.bundle) {
        throw new TypeError('io: bundling requires io.bundle.url or a matching registered bundler');
      }
      return null;
    }
    const bundlerUrl = configFor(bundler).url;
    if (request.method !== 'GET' && (refusesQuery.has(bundlerUrl) || !encodable(request.body))) {
      return null;
    }
    const name = typeof options.bundle === 'string' ? options.bundle : '';
    const pool = poolOf(bundler, name);
    return new Promise((resolve, reject) => {
      const id = 'b' + ++counter;
      const waiter = {id, request, ctx, next, resolve, reject, settled: false, bundlerUrl};
      const signal = options.signal;
      if (signal) {
        const drop = () =>
          settle(
            waiter,
            reject,
            signal.reason != null
              ? signal.reason
              : new DOMException('This operation was aborted', 'AbortError')
          );
        if (signal.aborted) return void drop();
        signal.addEventListener('abort', drop, {once: true});
        waiter.cleanup = () => signal.removeEventListener('abort', drop);
      }
      byId.set(waiter.id, waiter);
      pool.waiters.push(waiter);
      const cfg = configFor(bundler);
      if (pool.waiters.filter(w => !w.settled).length >= cfg.maxSize) flushPool(pool);
    });
  };

  const service = {name: 'bundle', priority: 25, handle};

  const applyPart = part => {
    const writeThrough = io.bundle.writeThrough;
    const waiter = part.id != null ? byId.get(part.id) : undefined;
    // parts are keyed by URL alone, which identifies a GET and never a QUERY
    const method = waiter ? waiter.request.method : queryIds.has(part.id) ? 'QUERY' : 'GET';
    if (waiter) {
      if (part.synthetic && part.status === 405 && method === 'QUERY') {
        // this bundler doesn't serve QUERY parts: the request goes on its own, and so do later ones
        refusesQuery.add(waiter.bundlerUrl);
        settle(waiter, waiter.resolve, Promise.resolve().then(waiter.next));
      } else if (part.synthetic) {
        settle(
          waiter,
          waiter.reject,
          new io.FailedIO(
            'io: the bundler failed the part: ' + (part.body || '(unspecified)'),
            undefined,
            waiter.ctx.options
          )
        );
      } else {
        settle(waiter, waiter.resolve, toResponse(part));
      }
    } else if (part.url && !part.synthetic && method === 'GET') {
      // an unclaimed part is a prefetch by definition: adopt-seed it for a future request
      const target = {url: part.url};
      if (part.accept) target.accept = part.accept;
      io.adopt(target, toResponse(part)).catch(() => {});
    }
    const status = part.status || 200;
    if (
      writeThrough &&
      typeof caches !== 'undefined' &&
      method === 'GET' &&
      part.url &&
      !part.synthetic &&
      status >= 200 &&
      status < 300
    ) {
      caches
        // 'io-shared' is lockstep with the double-meh-sw cache-tier default (src/sw.js SHARED_CACHE)
        .open(writeThrough === true ? 'io-shared' : String(writeThrough))
        .then(cache => cache.put(part.url, toResponse(part)))
        .catch(() => {});
    }
  };

  const unbundle = envelope => {
    const response = envelope.response;
    if (essence((response && response.headers.get('content-type')) || '') !== BUNDLE_MIME) return;
    const doc = envelope.data;
    if (!doc || !Array.isArray(doc.parts)) return;
    for (const part of doc.parts) applyPart(part);
  };

  const submit = (requests, opts) => {
    const name = (opts && opts.id) || '\tsubmit-' + ++counter;
    const promises = requests.map(target =>
      io(typeof target === 'string' ? {url: target, bundle: name} : {...target, bundle: name})
    );
    // parking happens a few microtasks in (inspectors are awaited): flush after a macrotask
    setTimeout(() => flush(name), 0);
    return promises;
  };

  io.inspect.response(unbundle);

  io.bundle = {
    url: '',
    // the envelope's verb, and the only part of bundling an intermediary ever sees. PUT is the
    // safe default: QUERY says what a bundle request is, a read of many resources, and would let
    // an edge cache one -- but shared caches key on method and URI and do not partition on a
    // body yet, so a deployment whose edge handles QUERY opts in instead of everyone paying
    method: 'PUT',
    waitTime: 20,
    maxSize: 20,
    minSize: 2,
    maxWait: 500,
    streaming: false,
    writeThrough: false,
    // on a rejected envelope, send each request on its own instead of failing every caller
    retryIndividually: false,
    theDefault: false,
    isActive: false,
    optIn,
    attach: () => {
      io.attach(service);
      io.bundle.isActive = true;
      return io;
    },
    detach: () => {
      io.detach('bundle');
      io.bundle.isActive = false;
      return io;
    },
    register: config => {
      bundlers.push(config);
      return io;
    },
    flush,
    submit,
    fly: targets =>
      targets.map(
        target => io.track.fly(typeof target === 'string' ? {url: target} : target).promise
      )
  };

  return io.bundle;
};
