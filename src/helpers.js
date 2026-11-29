// @ts-self-types="./helpers.d.ts"
const CONFLICT_RETRIES = 3;
const URL_LIMIT = 2000;
// setTimeout fires at once past this delay
const MAX_TIMER = 0x7fffffff;

// a status poll and the results read take the submit's transport and limits, never what shapes
// the submit's URL or body: a query, an If-Match, or an idempotency key would change the read
const CARRIED = [
  'headers',
  'signal',
  'timeout',
  'transport',
  'fetch',
  'retry',
  'mock',
  'track',
  'bundle',
  'meta'
];
const JOB_DONE = new Set(['done', 'succeeded', 'completed']);
const JOB_FAILED = new Set(['failed']);
const JOB_CANCELLED = new Set(['cancelled', 'canceled']);
const POLL_FIELDS = [
  ['initial', 'initial_ms'],
  ['factor', 'factor'],
  ['max', 'max_ms'],
  ['jitter', 'jitter_ms']
];

const normalizeTarget = target =>
  typeof target === 'string' || target instanceof URL ? {url: String(target)} : target;

const plainObject = value =>
  value &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  !(typeof URLSearchParams !== 'undefined' && value instanceof URLSearchParams)
    ? value
    : null;

const carry = options => {
  const carried = {};
  if (options) {
    for (const name of CARRIED) if (options[name] !== undefined) carried[name] = options[name];
  }
  return carried;
};

const resolveUrl = (url, base) => {
  if (typeof url !== 'string' || !url) return undefined;
  try {
    return new URL(url, base || undefined).href;
  } catch {
    return url;
  }
};

const bodyOf = env => (env.data && typeof env.data === 'object' ? env.data : null);

const statusOf = body => {
  const status = body?.status ?? body?.job?.status;
  return typeof status === 'string' ? status.toLowerCase() : undefined;
};

const scheduleOf = poll => {
  const schedule = {};
  if (poll && typeof poll === 'object') {
    for (const [name, field] of POLL_FIELDS) {
      if (typeof poll[field] === 'number' && poll[field] >= 0) schedule[name] = poll[field];
    }
  }
  return schedule;
};

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(
      () => {
        signal?.removeEventListener('abort', onAbort);
        resolve(undefined);
      },
      Math.min(ms, MAX_TIMER)
    );
    signal?.addEventListener('abort', onAbort, {once: true});
  });

export const installHelpers = io => {
  io.update = async (target, fn, options) => {
    for (let attempt = 0; ; ++attempt) {
      const env = await io.full.get(target, null, {...options, cache: false});
      if (env.etag == null && !(options && options.force)) {
        throw new io.IOError(
          'io.update: the GET returned no ETag; pass {force: true} to update unconditionally',
          options
        );
      }
      const next = await fn(env.data);
      if (next === undefined) return env.data;
      try {
        const overrides = {...options};
        if (env.etag != null) overrides.ifMatch = env.etag;
        const result = await io.put(target, next, overrides);
        if (io.cache && io.cache.isActive) {
          await io.cache.remove(io.buildUrl(normalizeTarget(target)));
        }
        return result;
      } catch (error) {
        if (error instanceof io.BadStatus && error.status === 412 && attempt < CONFLICT_RETRIES) {
          continue;
        }
        throw error;
      }
    }
  };

  io.paginate = (target, data, options) => {
    const base = normalizeTarget(target);
    return (async function* () {
      const follow = {...options};
      delete follow.query;
      delete follow.page;
      const originalQuery = plainObject(options && options.query) || plainObject(data) || {};
      const pageLimit = options && options.page && options.page.limit;
      const visited = new Set();
      let lastCursor;
      let lastOffset;
      let env = await io.full.get(base, data, options);
      if (env.response.url) visited.add(env.response.url);
      for (;;) {
        const body = env.data;
        const page = Array.isArray(body) ? null : body;
        const items = Array.isArray(body)
          ? body
          : page && Array.isArray(page.data)
            ? page.data
            : null;
        if (!items) {
          throw new io.FailedIO(
            'io.paginate: the response is not a list or a paged envelope',
            env.response,
            options
          );
        }
        yield* items;
        const followUrl = async next => {
          let url;
          try {
            url = new URL(next, env.response.url || io.buildUrl(base)).href;
          } catch {
            url = next;
          }
          if (visited.has(url)) {
            throw new io.FailedIO(
              'io.paginate: the next link repeats a page',
              env.response,
              options
            );
          }
          visited.add(url);
          return io.full.get(url, null, follow);
        };
        const followQuery = query => {
          const limit = (page && page.limit) ?? pageLimit ?? originalQuery.limit;
          if (limit != null) query.limit = limit;
          return io.full.get(base, null, {...follow, query});
        };
        if (page?.links && typeof page.links === 'object') {
          // links present in the body: their absence is the last-page signal
          if (page.links.next == null) return;
          env = await followUrl(page.links.next);
        } else if (page?.cursor !== undefined) {
          if (page.cursor == null) return; // a null cursor is the last page
          if (page.cursor === lastCursor) {
            throw new io.FailedIO('io.paginate: the cursor repeats a page', env.response, options);
          }
          lastCursor = page.cursor;
          env = await followQuery({...originalQuery, cursor: page.cursor});
        } else if (typeof page?.offset === 'number') {
          if (!items.length) return; // no total, no links: an empty page is the end
          const offset = page.offset + items.length;
          if (typeof page.total === 'number' && offset >= page.total) return;
          if (typeof page.limit === 'number' && items.length < page.limit) return; // a short page is the last
          // the next offset comes from the server's echo, so only a monotonicity check locally
          // guarantees progress — the links and cursor arms guard the same way
          if (lastOffset != null && offset <= lastOffset) {
            throw new io.FailedIO('io.paginate: the offset repeats a page', env.response, options);
          }
          lastOffset = offset;
          env = await followQuery({...originalQuery, offset});
        } else {
          // a bare array (or an envelope without paging fields): header links only
          const next = env.links && env.links.next;
          if (!next) return;
          env = await followUrl(next);
        }
      }
    })();
  };

  io.getByIds = (target, ids, options) => {
    const base = normalizeTarget(target);
    const query = {...(plainObject(options && options.query) || {}), ids: ids.join(',')};
    const url = io.buildUrl({...base, ...options, query, method: 'GET'});
    if (url.length <= io.getByIds.urlLimit) return io.get(base, null, {...options, query});
    // the id list overflows the URL, so the read has to carry its keys in a body. QUERY says that
    // is still a read and keeps the result cacheable and dedupable, where POST does neither; it
    // is opt-in because the server has to speak it.
    const method = io.getByIds.overflow === 'query' ? 'query' : 'post';
    return io[method](base, {keys: [...ids]}, options);
  };
  io.getByIds.urlLimit = URL_LIMIT;
  io.getByIds.overflow = 'post';

  // checked before the submit, so a bad deadline never starts a job
  const jobSettings = options => {
    const deadline = options?.deadline ?? io.job.deadline;
    if (typeof deadline !== 'number' || !(deadline > 0)) {
      throw new RangeError('io.job: deadline must be a positive number of ms, or Infinity');
    }
    return {deadline, onStatus: options?.onStatus, adapter: {...io.job.adapter, ...options?.job}};
  };

  // the deadline rides every request and every wait as a signal, so a stalled submit, poll, or
  // results read ends at it as surely as a wait does
  const withinDeadline = async (settings, options, work) => {
    const outer = options?.signal;
    if (!(settings.deadline <= MAX_TIMER)) return work(outer);
    const controller = new AbortController();
    let expired = false;
    const timer = setTimeout(() => {
      expired = true;
      controller.abort(new DOMException('io.job: the deadline passed', 'TimeoutError'));
    }, settings.deadline);
    try {
      return await work(outer ? AbortSignal.any([outer, controller.signal]) : controller.signal);
    } catch (error) {
      if (expired && !outer?.aborted) throw new io.TimedOut(undefined, options, {cause: error});
      throw error;
    } finally {
      clearTimeout(timer);
    }
  };

  const follow = async (monitor, options, settings, submitted, signal) => {
    const {adapter, onStatus} = settings;
    const carried = {...carry(options), signal};
    const poll = {...carried, cache: false, retry: options?.retry ?? true};
    let env = submitted;
    let waits = 0;
    for (;;) {
      if (env) await sleep(adapter.pacing(env, waits++, submitted), signal);
      env = await io.full.get(monitor, null, poll);
      if (onStatus) onStatus(env);
      const state = adapter.state(env);
      if (state === 'done') {
        const result = adapter.result(env);
        if (!('url' in result)) return result.data;
        // a read made while the job ran may have cached a partial result under the same URL
        const url = resolveUrl(result.url, env.response.url || monitor);
        return io.get(url, null, {...carried, cache: false});
      }
      if (state === 'failed' || state === 'cancelled') {
        const error = new io.IOError(
          state === 'failed' ? 'io.job: the job failed' : 'io.job: the job was cancelled',
          options
        );
        error.envelope = env;
        throw error;
      }
    }
  };

  io.job = async (target, data, options) => {
    const settings = jobSettings(options);
    const submit = {...options};
    delete submit.deadline;
    delete submit.onStatus;
    delete submit.job;
    return withinDeadline(settings, options, async signal => {
      const env = await io.full.post(target, data, {...submit, signal});
      // any other success is a server that finished at once
      if (env.status !== 202) return env.data;
      // a mocked or adopted response has no URL of its own, so the submit's URL is the base
      const base = env.response.url || io.buildUrl(normalizeTarget(target));
      const monitor = resolveUrl(settings.adapter.monitor(env), base);
      if (!monitor) {
        throw new io.FailedIO('io.job: the 202 names no status monitor', env.response, options);
      }
      return follow(monitor, options, settings, env, signal);
    });
  };

  io.job.wait = async (monitor, options) => {
    const settings = jobSettings(options);
    return withinDeadline(settings, options, signal =>
      follow(String(monitor), options, settings, undefined, signal)
    );
  };

  io.job.adapter = {
    monitor: env => env.location || bodyOf(env)?.status_url,
    pacing: (env, attempt, submitted) => {
      const schedule = {...io.job.schedule, ...scheduleOf(bodyOf(submitted ?? env)?.poll)};
      const after = env.retryAfter;
      const asked =
        typeof after === 'number'
          ? after * 1000
          : after instanceof Date
            ? after.getTime() - Date.now()
            : null;
      if (asked != null) return Math.min(Math.max(0, asked), schedule.max);
      const planned = Math.min(schedule.initial * schedule.factor ** attempt, schedule.max);
      return Math.max(0, planned + (Math.random() * 2 - 1) * schedule.jitter);
    },
    // only the terminal states are named: a value the client doesn't know keeps it polling
    state: env => {
      if (env.response.redirected) return 'done';
      const status = statusOf(bodyOf(env));
      if (status === undefined) return env.status === 202 ? 'pending' : 'done';
      if (JOB_DONE.has(status)) return 'done';
      if (JOB_FAILED.has(status)) return 'failed';
      if (JOB_CANCELLED.has(status)) return 'cancelled';
      return 'pending';
    },
    result: env => {
      const body = bodyOf(env);
      const url = body?.results_url;
      if (typeof url === 'string' && url) return {url};
      if (!env.response.redirected && body && 'result' in body) return {data: body.result};
      return {data: env.data};
    }
  };
  io.job.schedule = {initial: 500, factor: 1.5, max: 30000, jitter: 250};
  io.job.deadline = Infinity;

  return io;
};
