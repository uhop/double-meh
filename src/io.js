// @ts-self-types="./io.d.ts"
import {acceptOf, bodyKeyOf, buildUrl, isBundle, isWrite, requestKey} from './key.js';
import {readRefusal, timerLimit, withinSilence} from './limits.js';
import {
  makeEnvelope,
  IOError,
  FailedIO,
  BadStatus,
  TimedOut,
  CacheFull,
  isAbort,
  withBody
} from './envelope.js';

const readVerbs = {GET: 1, HEAD: 1, OPTIONS: 1, DELETE: 1};
const bodylessVerbs = {GET: 1, HEAD: 1, OPTIONS: 1};
// the cache's priority: a hand-over stands in for it and every service under it
const HAND_OVER_PRIORITY = 50;
// right under retry, so each attempt has its own limit and the waits between them have none
const READ_TIMEOUT_PRIORITY = 29;
const RUN_WITH_HAND_OVER = Symbol.for('double-meh.runWithHandOver');
const noResponseBody = {HEAD: 1, OPTIONS: 1};
const metaVerbs = {HEAD: 1, OPTIONS: 1};
const verbNames = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'QUERY'];
const streamVerbNames = ['PUT', 'POST', 'PATCH'];
const jsonRe = /^application\/(?:[\w.+-]+\+)?json\b/;

const defaultMimeTypes = {
  'merge-patch': 'application/merge-patch+json',
  'json-patch': 'application/json-patch+json',
  json: 'application/json',
  ndjson: 'application/x-ndjson',
  jsonl: 'application/x-ndjson',
  text: 'text/plain',
  csv: 'text/csv',
  html: 'text/html',
  xml: 'application/xml',
  form: 'application/x-www-form-urlencoded',
  octet: 'application/octet-stream'
};

const isMergeable = value =>
  value != null &&
  typeof value === 'object' &&
  (value.constructor === Object || value.constructor === undefined);

const deepMerge = (...sources) => {
  const target = {};
  for (const source of sources) {
    if (!source) continue;
    for (const key of Object.keys(source)) {
      if (key === '__proto__') continue;
      const value = source[key];
      target[key] =
        isMergeable(value) && isMergeable(target[key]) ? deepMerge(target[key], value) : value;
    }
  }
  return target;
};

const buildOptions = (url, data, opts, method) => {
  const isUrl = typeof url === 'string' || url instanceof URL;
  const options = deepMerge(isUrl ? null : url, opts, {
    url: isUrl ? String(url) : url.url == null ? undefined : String(url.url)
  });
  if (method !== undefined) options.method = method;
  const verb = (options.method || 'GET').toUpperCase();
  if (readVerbs[verb]) {
    if (data != null && options.query == null) options.query = data;
  } else if (data !== undefined) {
    options.data = data;
  }
  return options;
};

const applyHeaders = (headers, init) => {
  if (!init) return;
  if (typeof Headers !== 'undefined' && init instanceof Headers) {
    init.forEach((value, key) => headers.append(key, value));
    return;
  }
  for (const [key, value] of Object.entries(init)) {
    if (Array.isArray(value)) for (const item of value) headers.append(key, item);
    else headers.set(key, value);
  }
};

const uuid = () => {
  const c = globalThis.crypto;
  if (c && c.randomUUID) return c.randomUUID();
  const bytes =
    c && c.getRandomValues
      ? c.getRandomValues(new Uint8Array(16))
      : Uint8Array.from({length: 16}, () => (Math.random() * 256) | 0);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  return (
    hex.slice(0, 8) +
    '-' +
    hex.slice(8, 12) +
    '-' +
    hex.slice(12, 16) +
    '-' +
    hex.slice(16, 20) +
    '-' +
    hex.slice(20)
  );
};

const isWellKnownBody = data =>
  (typeof FormData !== 'undefined' && data instanceof FormData) ||
  (typeof Blob !== 'undefined' && data instanceof Blob) ||
  (typeof URLSearchParams !== 'undefined' && data instanceof URLSearchParams) ||
  (typeof ArrayBuffer !== 'undefined' &&
    (data instanceof ArrayBuffer || ArrayBuffer.isView(data))) ||
  (typeof ReadableStream !== 'undefined' && data instanceof ReadableStream);

const isReadableStream = data =>
  data != null && typeof data === 'object' && typeof data.getReader === 'function';

const urlMatches = (match, url) =>
  match == null ||
  (typeof match === 'string'
    ? url.startsWith(match)
    : match instanceof RegExp
      ? match.test(url)
      : !!match(url));

const abortError = signal =>
  signal.reason != null
    ? signal.reason
    : new DOMException('This operation was aborted', 'AbortError');

// a key that another route or a later call answers; our own request in flight claims nothing
const isClaim = entry =>
  !!entry && (!entry.flying || !!entry.settled || entry.reservedUntil !== undefined);

const timedOutNotAborted = ctx =>
  !!(ctx.timeoutSignal && ctx.timeoutSignal.aborted) && !(ctx.userSignal && ctx.userSignal.aborted);

// upper bound (nano-binary-search `insert`): an equal priority attaches after its peers
const insertByPriority = (services, service) => {
  let l = 0,
    r = services.length;
  while (l < r) {
    const m = l + Math.floor((r - l) / 2);
    if (services[m].priority <= service.priority) l = m + 1;
    else r = m;
  }
  services.splice(l, 0, service);
};

export const createIO = () => {
  const io = /** @type {any} */ (
    (url, data, opts) => run(assemble(url, data, opts)).then(envelope => envelope.data)
  );

  const applyDefaults = options => {
    if (!io.optionDefaults.length) return options;
    const url = options.url == null ? '' : String(options.url);
    let bag = null;
    for (const entry of io.optionDefaults) {
      if (urlMatches(entry.match, url)) bag = bag ? deepMerge(bag, entry.bag) : entry.bag;
    }
    if (!bag) return options;
    const merged = deepMerge(bag, options);
    merged.url = options.url;
    return merged;
  };

  const assemble = (url, data, opts, method) =>
    applyDefaults(buildOptions(url, data, opts, method));

  io.transports = {};
  io.defaultTransport = null;
  io.requestInspectors = [];
  io.responseInspectors = [];
  io.optionDefaults = [];
  io.dataProcessors = [];
  io.mimeProcessors = [];
  io.services = [];
  io.mimeTypes = {...defaultMimeTypes};
  io.inFlight = 0;
  io.readTimeout = 0;

  const listeners = {};
  io.on = (event, fn) => {
    (listeners[event] = listeners[event] || []).push(fn);
    return io;
  };
  io.off = (event, fn) => {
    const fns = listeners[event];
    if (fns) {
      const index = fns.indexOf(fn);
      if (index >= 0) fns.splice(index, 1);
    }
    return io;
  };
  io.emit = (event, ...args) => {
    const fns = listeners[event];
    if (fns) for (const fn of fns.slice()) fn(...args);
    return io;
  };

  io.full = (url, data, opts) => run(assemble(url, data, opts));

  io.defaults = (match, bag) => {
    if (bag === undefined) {
      bag = /** @type {any} */ (match);
      match = undefined;
    }
    if (bag && typeof bag === 'object') {
      if ('url' in bag) {
        bag = {...bag};
        delete bag.url;
      }
      io.optionDefaults.push({match, bag});
    }
    return io;
  };

  io.registerTransport = (name, transport) => {
    io.transports[name] = transport;
    return io;
  };

  io.inspect = {
    request: (fn, match) => {
      io.requestInspectors.push({fn, match});
      return io;
    },
    response: (fn, match) => {
      io.responseInspectors.push({fn, match});
      return io;
    }
  };

  io.registerData = processor => {
    io.dataProcessors.push(processor);
    return io;
  };

  io.registerMime = processor => {
    io.mimeProcessors.push(processor);
    return io;
  };

  io.attach = service => {
    io.detach(service.name);
    insertByPriority(io.services, service);
    return io;
  };

  io.detach = name => {
    const index = io.services.findIndex(service => service.name === name);
    if (index >= 0) io.services.splice(index, 1);
    return io;
  };

  const contentTypeFor = as => {
    if (typeof as !== 'string' || !as) return undefined;
    // registry alias wins; otherwise a media-type string (has '/') passes through verbatim
    return io.mimeTypes[as] || (as.indexOf('/') >= 0 ? as : undefined);
  };

  const applyHeaderOptions = (options, headers) => {
    if (options.accept) headers.set('Accept', options.accept);
    else if (!headers.has('Accept')) headers.set('Accept', 'application/json');
    if (options.ifMatch) headers.set('If-Match', options.ifMatch);
    if (options.ifNoneMatch) headers.set('If-None-Match', options.ifNoneMatch);
    if (options.idempotencyKey && !headers.has('Idempotency-Key')) {
      headers.set(
        'Idempotency-Key',
        options.idempotencyKey === true ? uuid() : options.idempotencyKey
      );
    }
  };

  const encodeBody = (options, headers) => {
    const method = (options.method || 'GET').toUpperCase();
    if (bodylessVerbs[method] || options.data === undefined) return undefined;
    const contentType = contentTypeFor(options.as);
    if (contentType && !headers.has('Content-Type')) headers.set('Content-Type', contentType);
    const data = options.data;
    for (const processor of io.dataProcessors) {
      if (processor.match(data, options)) return processor.encode(data, headers, options);
    }
    if (typeof data === 'string' || isWellKnownBody(data)) return data;
    // a chain/duplex ({readable, writable}) streams its readable side as the body
    if (data && isReadableStream(data.readable)) return data.readable;
    if (typeof data === 'object') {
      if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
      return JSON.stringify(data);
    }
    return String(data);
  };

  const prepare = options => {
    const method = (options.method || 'GET').toUpperCase();
    const headers = new Headers();
    applyHeaders(headers, options.headers);
    applyHeaderOptions(options, headers);
    const body = encodeBody(options, headers);
    return {url: buildUrl(options), method, headers, body, signal: options.signal};
  };

  const byteSize = body => {
    if (typeof body === 'string') return new TextEncoder().encode(body).byteLength;
    if (
      typeof ArrayBuffer !== 'undefined' &&
      (body instanceof ArrayBuffer || ArrayBuffer.isView(body))
    )
      return body.byteLength;
    if (typeof Blob !== 'undefined' && body instanceof Blob) return body.size;
    return undefined; // FormData/URLSearchParams: the platform owns the final encoding
  };

  const meterUpload = (request, ctx, send) => {
    const fn = ctx.options.onUploadProgress;
    if (typeof fn !== 'function' || request.body == null) return send();
    if (isReadableStream(request.body)) {
      // a locked stream is a spent attempt: let the transport surface its own error
      if (!request.body.locked) {
        let loaded = 0;
        request.body = request.body.pipeThrough(
          new TransformStream({
            transform(chunk, controller) {
              loaded += chunk.byteLength || chunk.length || 0;
              controller.enqueue(chunk);
              fn({loaded, total: 0, lengthComputable: false});
            }
          })
        );
      }
      return send();
    }
    const total = byteSize(request.body);
    if (total === undefined) return send();
    // fetch has no upload events for buffered sends: one completion event once the response arrives
    return send().then(response => {
      fn({loaded: total, total, lengthComputable: true});
      return response;
    });
  };

  const readLimit = (request, options) => {
    if (options.readTimeout !== undefined) return timerLimit(options.readTimeout);
    // a stream can be quiet for good reason, but a streamed bundle carries ordinary reads
    if (options.stream && !isBundle(request)) return 0;
    if (typeof io.readTimeout === 'function') return timerLimit(io.readTimeout(request));
    return isWrite(request) ? 0 : timerLimit(io.readTimeout);
  };

  // the silence that ended a call's body, for mapError
  const stalls = new WeakMap();

  const withReadLimit = (request, ctx, limit, next) => {
    stalls.delete(ctx);
    return withinSilence(request, ctx.options, next, limit, stall => stalls.set(ctx, stall));
  };

  // a hand-over answers once in place of the cache and everything under it, as heya-io's track
  // did: a service above sees it as the answer, and a second attempt goes down the whole chain
  const handOverLayer = (source, limit) => {
    let pending = source;
    return {
      name: 'hand-over',
      priority: HAND_OVER_PRIORITY,
      handle: (request, ctx) => {
        const answer = pending;
        pending = undefined;
        if (!answer || !limit) return answer;
        return withReadLimit(request, ctx, limit, () => answer);
      }
    };
  };

  const layersFor = (request, ctx, handOver) => {
    const limit = readLimit(request, ctx.options);
    if (!limit && handOver === undefined) return io.services;
    const layers = io.services.slice();
    if (limit) {
      insertByPriority(layers, {
        name: 'read-timeout',
        priority: READ_TIMEOUT_PRIORITY,
        handle: (request, ctx, next) => withReadLimit(request, ctx, limit, next)
      });
    }
    if (handOver !== undefined) insertByPriority(layers, handOverLayer(handOver, limit));
    return layers;
  };

  const dispatch = (request, ctx, handOver) => {
    const transport = io.transports[ctx.options.transport] || io.defaultTransport;
    const missing = () =>
      Promise.reject(new FailedIO('No transport configured', undefined, ctx.options));
    if (!transport && handOver === undefined) return missing();
    // with a hand-over, a service above may still send again
    let next = () =>
      transport
        ? meterUpload(request, ctx, () => Promise.resolve(transport(request, ctx)))
        : missing();
    for (const service of layersFor(request, ctx, handOver)) {
      const downstream = next;
      next = () =>
        Promise.resolve(service.handle(request, ctx, downstream)).then(result =>
          result == null ? downstream() : result
        );
    }
    return next();
  };

  const meter = (response, options) => {
    const fn = options.onDownloadProgress;
    if (typeof fn !== 'function' || !response.body) return response;
    const total = Number(response.headers.get('content-length')) || 0;
    let loaded = 0;
    const counted = response.body.pipeThrough(
      new TransformStream({
        transform(chunk, controller) {
          loaded += chunk.byteLength || chunk.length || 0;
          controller.enqueue(chunk);
          fn({loaded, total, lengthComputable: total > 0});
        }
      })
    );
    return withBody(response, counted);
  };

  const parseJson = source => source.text().then(text => (text ? JSON.parse(text) : undefined));
  // a refusal that isn't the JSON it says, such as a gateway's page, is still worth its text
  const parseReason = source =>
    source.text().then(text => {
      try {
        return text ? JSON.parse(text) : undefined;
      } catch {
        return text;
      }
    });
  const forcedReads = new Map([
    ['json', parseJson],
    ['text', source => source.text()],
    ['blob', source => source.blob()],
    ['arrayBuffer', source => source.arrayBuffer()],
    ['formData', source => source.formData()]
  ]);

  const decodeByType = (source, response, options) => {
    const contentType = response.headers.get('content-type') || '';
    for (const processor of io.mimeProcessors) {
      if (processor.match(contentType, response)) return processor.decode(source, options);
    }
    if (!jsonRe.test(contentType)) return source.text();
    return response.ok ? parseJson(source) : parseReason(source);
  };

  const decodeRefusedStream = async (response, options) => {
    const {body} = meter(response, options);
    if (!body) return undefined;
    const {bytes, whole} = await readRefusal(body, options.signal);
    if (whole) return decodeByType(withBody(response, bytes), response, options);
    // stream: true leaves out a character the cut split
    return new TextDecoder().decode(bytes, {stream: true}) || undefined;
  };

  const decode = (response, options) => {
    if (options.stream) {
      if (!response.ok && !options.ignoreBadStatus) return decodeRefusedStream(response, options);
      return meter(response, options).body;
    }
    // ahead of the empty-body guard: a caller asking for the Response wants it at 204 too
    if (options.decode === 'response') return meter(response, options);
    const method = (options.method || 'GET').toUpperCase();
    if (noResponseBody[method] || response.status === 204 || response.body == null)
      return undefined;
    const source = meter(response, options);
    const forced = options.decode;
    if (typeof forced === 'function') return forced(source, options);
    if (forced) {
      const read = forcedReads.get(forced);
      if (!read) throw new TypeError('io: unknown decode mode: ' + forced);
      // a refusal's body is the server's reason, so it reads by its Content-Type below
      if (response.ok) return read(source);
    }
    return decodeByType(source, response, options);
  };

  const finalize = async (response, ctx, baseUrl) => {
    const options = ctx.options;
    const data = await decode(response, options);
    let envelope = makeEnvelope(response, data, baseUrl);
    for (const {fn, match} of io.responseInspectors) {
      if (!urlMatches(match, baseUrl)) continue;
      const result = await fn(envelope, ctx);
      if (result) envelope = result;
    }
    if (!envelope.ok && !options.ignoreBadStatus) {
      // an inspector refused a stream that came as a success: nobody is left to read it
      if (options.stream && data && typeof data.cancel === 'function') {
        try {
          await data.cancel();
        } catch {}
      }
      throw new BadStatus(envelope.response || response, envelope.data, baseUrl, options);
    }
    return envelope;
  };

  const mapError = (error, ctx, response) => {
    if (timedOutNotAborted(ctx)) return new TimedOut(response, ctx.options, {cause: error});
    if (error instanceof IOError) return error;
    // the read of a body we wrapped fails with the engine's own error, whatever ended it:
    // Chromium's is a TypeError, Firefox's an AbortError
    if (ctx.userSignal && ctx.userSignal.aborted) return abortError(ctx.userSignal);
    if (stalls.has(ctx)) return stalls.get(ctx);
    if (isAbort(error)) return error;
    return new FailedIO((error && error.message) || 'Failed I/O', response, ctx.options, {
      cause: error
    });
  };

  // guarantees abort/timeout surfaces even when a transport or service ignores the signal
  const abortable = (promise, signal) => {
    if (!signal) return promise;
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(abortError(signal));
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, {once: true});
      const settle = fn => value => {
        signal.removeEventListener('abort', onAbort);
        fn(value);
      };
      // after an abort too: the promise always needs its handlers
      promise.then(settle(resolve), settle(reject));
    });
  };

  const execute = async (request, ctx, handOver) => {
    ++io.inFlight;
    try {
      let envelope;
      try {
        io.emit('request', request, ctx);
        let response;
        // read before dispatch: the retry service swaps in a signal per attempt while it runs
        const signal = ctx.options.signal;
        try {
          response = await abortable(dispatch(request, ctx, handOver), signal);
        } catch (error) {
          throw mapError(error, ctx, undefined);
        }
        try {
          envelope = await finalize(response, ctx, request.url);
        } catch (error) {
          throw mapError(error, ctx, response);
        }
      } finally {
        // must precede success and failure: their listeners read the count
        --io.inFlight;
      }
      io.emit('success', envelope, ctx);
      return envelope;
    } catch (error) {
      io.emit('failure', error, ctx);
      throw error;
    }
  };

  const callerAbortError = ctx =>
    timedOutNotAborted(ctx)
      ? new TimedOut(undefined, ctx.options, {cause: ctx.options.signal.reason})
      : abortError(ctx.options.signal);

  const waitFor = (entry, ctx) => {
    const signal = ctx.options.signal;
    if (!signal) return entry.promise;
    return new Promise((resolve, reject) => {
      const fail = () => reject(callerAbortError(ctx));
      if (signal.aborted) return void fail();
      const onAbort = () => fail();
      signal.addEventListener('abort', onAbort, {once: true});
      entry.promise.then(
        value => {
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        error => {
          signal.removeEventListener('abort', onAbort);
          // an aborted caller always gets its own error, never the wire's raw shutdown reason
          if (signal.aborted && isAbort(error)) return void fail();
          reject(error);
        }
      );
    });
  };

  const run = async (rawOptions, handOver) => {
    const options = typeof rawOptions === 'string' ? {url: rawOptions} : {...rawOptions};
    const userSignal = options.signal;
    let timeoutSignal = null;
    if (typeof options.timeout === 'number' && options.timeout > 0) {
      timeoutSignal = AbortSignal.timeout(options.timeout);
      options.signal = userSignal ? AbortSignal.any([userSignal, timeoutSignal]) : timeoutSignal;
    }
    let request = prepare(options);
    for (const {fn, match} of io.requestInspectors) {
      if (!urlMatches(match, request.url)) continue;
      const result = await fn(request, options);
      if (result) request = result;
    }
    const ctx = {
      options,
      key: requestKey(
        request.method,
        request.url,
        request.headers.get('accept'),
        bodyKeyOf(options)
      ),
      userSignal,
      timeoutSignal
    };
    // the run that fulfills a hand-over never waits on the entry it fulfills
    if (handOver !== undefined) {
      return execute(request, ctx, handOver);
    }
    const track = io.track;
    const wait = options.track === 'wait';
    // a key reserved by fly() or already adopted is an explicit statement about this exact
    // request, so it is honored whatever the verb; optIn's GET rule guards inferred sharing
    const claimed =
      !!track &&
      track.active &&
      options.track !== false &&
      !options.stream &&
      options.decode === undefined &&
      isClaim(track.isFlyingByKey(ctx.key));
    const opted = claimed || (track && track.active && track.optIn(options));
    if (wait && !opted) {
      throw new TypeError("io: track 'wait' requires a trackable GET or a reserved key");
    }
    if (opted) {
      if (options.signal && options.signal.aborted) {
        return Promise.reject(callerAbortError(ctx));
      }
      const entry = track.flyByKey(ctx.key);
      // refcounted cancellation: the wire runs on the entry's own signal; a caller's abort
      // detaches only that caller, and the wire aborts when the last waiter leaves
      entry.takers = (entry.takers || 0) + 1;
      const callerSignal = options.signal;
      if (callerSignal) {
        const detach = () => {
          if (--entry.takers) return;
          const {controller} = entry;
          // an answer on its way from elsewhere outlives its waiters and their request
          if (entry.reservedUntil !== undefined) entry.controller = undefined;
          // must precede the abort: a call made from here on starts its own request
          else if (track.deferred[ctx.key] === entry) delete track.deferred[ctx.key];
          controller?.abort(callerSignal.reason);
        };
        callerSignal.addEventListener('abort', detach, {once: true});
        const unhook = () => callerSignal.removeEventListener('abort', detach);
        entry.promise.then(unhook, unhook);
      }
      // a held hand-over is one-shot: its taker gets it and the table lets it go
      if (entry.settled && entry.retainUntil !== undefined && track.deferred[ctx.key] === entry) {
        delete track.deferred[ctx.key];
      }
      // nobody adopted the reserved key in time, so this call sends the request for every waiter
      const lapsed = !entry.controller && entry.reservedUntil <= Date.now();
      if (!wait && (lapsed || !entry.flying)) {
        const controller = (entry.controller = new AbortController());
        entry.flying = true;
        entry.reservedUntil = undefined;
        request.signal = controller.signal;
        const runCtx = {options: {...options, signal: controller.signal}, key: ctx.key};
        execute(request, runCtx).then(entry.resolve, error => {
          // a request that its waiters gave up leaves the entry to the answer on its way
          if (entry.controller === controller) entry.reject(error);
        });
      }
      return waitFor(entry, ctx);
    }
    return execute(request, ctx);
  };

  const invoke = (method, url, data, opts) => run(assemble(url, data, opts, method));

  const makeVerb = method => (url, data, opts) => {
    const promise = invoke(method, url, data, opts);
    return metaVerbs[method] ? promise : promise.then(envelope => envelope.data);
  };

  const makeFullVerb = method => (url, data, opts) => invoke(method, url, data, opts);

  for (const name of verbNames) {
    const lower = name.toLowerCase();
    io[lower] = makeVerb(name);
    io.full[lower] = makeFullVerb(name);
  }
  io.del = io.remove = io.delete;
  io.full.del = io.full.remove = io.full.delete;

  // `.response` resolves at headers-time, before either side finishes
  const streamDuplex = options => {
    const reqSide = new TransformStream();
    const resSide = new TransformStream();
    options.data = reqSide.readable;
    options.stream = true;
    const response = run(options);
    response.then(
      envelope => {
        const body = envelope.data;
        (body ? body.pipeTo(resSide.writable) : resSide.writable.close()).catch(() => {});
      },
      error => resSide.writable.abort(error).catch(() => {})
    );
    return {writable: reqSide.writable, readable: resSide.readable, response};
  };

  io.stream = {
    get: (url, data, opts) => io.get(url, data, {...opts, stream: true})
  };
  for (const name of streamVerbNames) {
    io.stream[name.toLowerCase()] = (url, opts) =>
      streamDuplex(assemble(url, undefined, opts, name));
  }

  io.run = options => run(options);
  // io.adopt's route: a hand-over is not an argument a caller can pass
  io[RUN_WITH_HAND_OVER] = run;
  io.makeVerb = makeVerb;
  io.toEnvelope = (response, options) => {
    const normalized = typeof options === 'string' ? {url: options} : options;
    const ctx = {options: normalized, key: io.makeKey(normalized)};
    return finalize(response, ctx, normalized.url);
  };
  io.makeKey = options =>
    requestKey(
      (options.method || 'GET').toUpperCase(),
      buildUrl(options),
      acceptOf(options),
      bodyKeyOf(options)
    );
  io.buildUrl = buildUrl;
  io.IOError = IOError;
  io.FailedIO = FailedIO;
  io.BadStatus = BadStatus;
  io.TimedOut = TimedOut;
  io.CacheFull = CacheFull;

  return io;
};

const io = createIO();

export default io;
export {io};
