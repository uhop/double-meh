// @ts-self-types="./retry.d.ts"
import {isAbort, TimedOut} from '../envelope.js';

const isReadableStream = body =>
  body != null && typeof body === 'object' && typeof body.getReader === 'function';

const retryableStatus = status => status >= 500 || status === 429;

const retryAfterMs = response => {
  const value = response.headers.get('retry-after');
  if (!value) return null;
  const seconds = Number(value);
  if (!Number.isNaN(seconds)) return Math.max(0, seconds * 1000);
  const at = new Date(value).getTime();
  return Number.isNaN(at) ? null : Math.max(0, at - Date.now());
};

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// setTimeout fires at once past this delay, so a longer limit is no limit
const MAX_TIMER = 0x7fffffff;

// the race ends an attempt whose downstream ignores the signal; disarmed once the attempt
// answers, the timer never cuts the response body that still rides the attempt's signal
const withinLimit = async (request, options, next, limit) => {
  const outer = request.signal;
  const outerOption = options.signal;
  const controller = new AbortController();
  const signal = outer ? AbortSignal.any([outer, controller.signal]) : controller.signal;
  let timer;
  let stall = null;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const reason = new DOMException('io.retry: the attempt timed out', 'TimeoutError');
      stall = new TimedOut(undefined, options, {cause: reason});
      reject(stall);
      controller.abort(reason);
    }, limit);
  });
  request.signal = options.signal = signal;
  try {
    return await Promise.race([next(), expired]);
  } catch (error) {
    throw stall && !(outer && outer.aborted) ? stall : error;
  } finally {
    clearTimeout(timer);
    request.signal = outer;
    options.signal = outerOption;
  }
};

const safeToRetry = options => {
  switch ((options.method || 'GET').toUpperCase()) {
    case 'GET':
    case 'HEAD':
    case 'OPTIONS':
    case 'PUT':
    case 'DELETE':
      return true;
    case 'PATCH':
      return options.ifMatch != null || options.as === 'merge-patch';
    case 'POST':
      return options.idempotencyKey != null || options.ifNoneMatch === '*';
    default:
      return false;
  }
};

export const installRetry = io => {
  // retries: 0 + continueRetries → polling driven solely by the predicate
  const normalize = options => {
    const r = options.retry;
    if (r === undefined || r === false) return null;
    const defaults = io.retry;
    const cfg =
      r === true ? {} : typeof r === 'number' ? {retries: r} : typeof r === 'object' ? r : null;
    if (!cfg) return null;
    const retries = typeof cfg.retries === 'number' ? cfg.retries : defaults.retries;
    const continueRetries = typeof cfg.continueRetries === 'function' ? cfg.continueRetries : null;
    if (retries < 1 && !continueRetries) return null;
    if (!cfg.force && !safeToRetry(options)) return null;
    const attemptTimeout =
      typeof cfg.attemptTimeout === 'number' ? cfg.attemptTimeout : defaults.attemptTimeout;
    return {
      retries,
      continueRetries,
      initDelay: typeof cfg.initDelay === 'number' ? cfg.initDelay : defaults.initDelay,
      nextDelay: typeof cfg.nextDelay === 'function' ? cfg.nextDelay : defaults.nextDelay,
      attemptTimeout: attemptTimeout > 0 && attemptTimeout <= MAX_TIMER ? attemptTimeout : 0
    };
  };

  const handle = async (request, ctx, next) => {
    const options = ctx.options;
    const cfg = normalize(options);
    if (!cfg || isReadableStream(request.body)) return null;
    const method = (options.method || 'GET').toUpperCase();
    let delay = cfg.initDelay;
    const earlier = [];
    for (let attempt = 0; ; ++attempt) {
      let response = null;
      let error = null;
      try {
        response = await (cfg.attemptTimeout
          ? withinLimit(request, options, next, cfg.attemptTimeout)
          : next());
      } catch (e) {
        if (isAbort(e) || (request.signal && request.signal.aborted)) throw e;
        error = e;
      }
      if (response && method === 'DELETE' && attempt > 0 && response.status === 404) {
        return new Response(null, {status: 204, statusText: 'No Content'});
      }
      const bounded = cfg.retries < 1 || attempt < cfg.retries;
      const wantMore =
        error != null
          ? attempt < cfg.retries
          : cfg.continueRetries
            ? bounded && cfg.continueRetries(response, attempt + 1, options)
            : attempt < cfg.retries && retryableStatus(response.status);
      if (!wantMore) {
        if (response != null) return response;
        // the type stays the caller's to branch on; the attempts it hides ride underneath
        if (earlier.length && error && typeof error === 'object') {
          const causes = error.cause == null ? earlier : [...earlier, error.cause];
          error.cause = new AggregateError(
            causes,
            'io.retry: ' + (attempt + 1) + ' attempts failed'
          );
        }
        throw error;
      }
      io.emit('retry', {attempt: attempt + 1, response, error}, ctx);
      if (error != null) earlier.push(error);
      const after = response != null ? retryAfterMs(response) : null;
      await sleep(Math.min(after != null ? after : delay, io.retry.maxDelay));
      if (request.signal && request.signal.aborted) {
        const reason = request.signal.reason;
        throw reason != null
          ? reason
          : new DOMException('This operation was aborted', 'AbortError');
      }
      delay = cfg.nextDelay(delay, attempt + 1, options);
    }
  };

  const service = {name: 'retry', priority: 30, handle};

  io.retry = {
    retries: 2,
    initDelay: 100,
    maxDelay: 30000,
    nextDelay: delay => Math.min(delay * 2, 5000),
    attemptTimeout: 0,
    isActive: false,
    attach: () => {
      io.attach(service);
      io.retry.isActive = true;
      return io;
    },
    detach: () => {
      io.detach('retry');
      io.retry.isActive = false;
      return io;
    }
  };

  return io.retry;
};
