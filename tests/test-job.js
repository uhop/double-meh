import test from 'tape-six';
import {io, isolated, json, serve, reset} from './helper.js';

const fast = {pacing: () => 1};

// a scripted job: the submit answers `submitted`, each poll answers the next status in turn (the
// last one repeats), and every request lands in `log` as "METHOD path"
const scripted = ({submitted, statuses = [], results}) => {
  const log = [];
  let polls = 0;
  serve(request => {
    const url = new URL(request.url);
    log.push(request.method + ' ' + url.pathname + url.search);
    if (request.method === 'POST') return submitted(request);
    if (url.pathname.endsWith('/results')) return json(results);
    const next = statuses[Math.min(polls++, statuses.length - 1)];
    return typeof next === 'function' ? next(request) : next;
  });
  return log;
};

const accepted = (id, extra = {}) =>
  json(
    {status: 'queued', status_url: `/jobs/${id}`, results_url: `/jobs/${id}/results`, ...extra},
    {status: 202, statusText: 'Accepted', headers: {location: `/jobs/${id}`}}
  );

const rejection = async promise => {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return null;
};

test('job: follows the monitor to the results, polling past the cache', async t => {
  const seen = [];
  const log = scripted({
    submitted: () => accepted(7),
    statuses: [
      json({job: {status: 'running', done: 1, total: 3}}),
      json({job: {status: 'running', done: 2, total: 3}}),
      json({job: {status: 'done', done: 3, total: 3}, results_url: '/jobs/7/results'})
    ],
    results: {answers: [1, 2, 3]}
  });
  // the deadline turns a cached "running", which would repeat forever, into a failure
  const data = await io
    .job(
      'https://example.com/jobs',
      {requests: [1, 2, 3]},
      {job: fast, deadline: 2000, onStatus: env => seen.push(env.data.job.done)}
    )
    .catch(error => error);
  t.deepEqual(data, {answers: [1, 2, 3]}, 'the results read is the answer');
  t.deepEqual(
    log,
    ['POST /jobs', 'GET /jobs/7', 'GET /jobs/7', 'GET /jobs/7', 'GET /jobs/7/results'],
    'one submit, every poll reaches the server, then one results read'
  );
  t.deepEqual(seen, [1, 2, 3], 'onStatus sees each status, the last one included');
  await reset();
});

test('job: the results read skips a partial result cached before the job finished', async t => {
  let finished = false;
  const log = [];
  serve(request => {
    const url = new URL(request.url);
    log.push(request.method + ' ' + url.pathname);
    if (request.method === 'POST') return accepted(11);
    if (url.pathname.endsWith('/results')) return json({answers: finished ? [1, 2] : [1, null]});
    return json(
      finished
        ? {job: {status: 'done'}, results_url: '/jobs/11/results'}
        : {job: {status: 'running'}}
    );
  });
  // a page that shows partial results reads the results URL while the job runs
  const partial = await io.get('https://example.com/jobs/11/results');
  t.deepEqual(partial, {answers: [1, null]}, 'the early read is partial');
  const pending = io.job('https://example.com/jobs', {}, {job: fast, deadline: 2000});
  finished = true;
  t.deepEqual(await pending, {answers: [1, 2]}, 'the job resolves with the final results');
  t.equal(log.filter(line => line === 'GET /jobs/11/results').length, 2, 'read twice');
  await reset();
});

test('job: a server that finishes at once answers without a poll', async t => {
  const log = scripted({submitted: () => json({answers: [42]})});
  t.deepEqual(await io.job('https://example.com/now', {}), {answers: [42]}, 'the data');
  t.deepEqual(log, ['POST /now'], 'nothing polled');
  await reset();
});

test('job: the body names the monitor, and an inline result is the answer', async t => {
  const log = scripted({
    submitted: () => json({status_url: '/ops/9'}, {status: 202}),
    statuses: [
      json({status: 'NotStarted'}),
      json({status: 'Running'}),
      json({status: 'Succeeded', result: {total: 5}})
    ]
  });
  const data = await io.job('https://example.com/ops', {}, {job: fast});
  t.deepEqual(data, {total: 5}, 'the result field, with status values in any case');
  t.deepEqual(log.slice(1), ['GET /ops/9', 'GET /ops/9', 'GET /ops/9'], 'status_url polled');
  await reset();
});

test('job: a resource that answers 202 until it is done resolves with its body', async t => {
  scripted({
    submitted: () => json(null, {status: 202, headers: {location: '/things/3'}}),
    statuses: [json(null, {status: 202}), json({id: 3, name: 'built'})]
  });
  const data = await io.job('https://example.com/things', {}, {job: fast});
  t.deepEqual(data, {id: 3, name: 'built'}, 'no status field and not a 202: done');
  await reset();
});

test('job: a 202 that names no monitor rejects before any poll', async t => {
  const log = scripted({submitted: () => json({status: 'queued'}, {status: 202})});
  const error = await rejection(io.job('https://example.com/lost', {}));
  t.ok(error instanceof io.FailedIO, 'FailedIO');
  t.ok(/names no status monitor/.test(error?.message), 'the message says why');
  t.deepEqual(log, ['POST /lost'], 'nothing polled');
  await reset();
});

test('job: a failed or cancelled job rejects with its last status on the error', async t => {
  for (const [status, message] of [
    ['failed', /the job failed/],
    ['cancelled', /the job was cancelled/],
    ['canceled', /the job was cancelled/]
  ]) {
    const log = scripted({
      submitted: () => accepted(1),
      statuses: [json({job: {status: 'running'}}), json({job: {status, done: 1, total: 2}})]
    });
    const error = await rejection(io.job('https://example.com/jobs', {}, {job: fast}));
    t.ok(error instanceof io.IOError, 'an IOError for ' + status);
    t.ok(message.test(error?.message), 'the message names the outcome for ' + status);
    t.equal(error?.envelope?.data?.job?.done, 1, 'the last status rides the error');
    t.notOk(
      log.some(line => line.endsWith('/results')),
      'no results read for ' + status
    );
    await reset();
  }
});

test('job: an unknown status value keeps it polling', async t => {
  const log = scripted({
    submitted: () => accepted(2),
    statuses: [
      json({job: {status: 'provisioning'}}),
      json({job: {status: 'warming-up'}}),
      json({job: {status: 'completed'}, results_url: '/jobs/2/results'})
    ],
    results: 'ok'
  });
  t.equal(await io.job('https://example.com/jobs', {}, {job: fast}), 'ok', 'the results');
  t.equal(log.filter(line => line === 'GET /jobs/2').length, 3, 'three polls');
  await reset();
});

test('job: polls and the results read carry the transport, never the submit shape', async t => {
  const polls = [];
  scripted({
    submitted: () => accepted(5),
    statuses: [
      request => {
        polls.push(request);
        return json({job: {status: 'done'}, results_url: '/jobs/5/results'});
      }
    ],
    results: [1]
  });
  await io.job(
    'https://example.com/jobs',
    {requests: []},
    {
      job: fast,
      query: {priority: 'high'},
      ifMatch: '"v1"',
      idempotencyKey: 'k-1',
      headers: {'x-token': 'secret'}
    }
  );
  const [poll] = polls;
  t.equal(new URL(poll.url).search, '', 'the submit query stays off the poll');
  t.equal(poll.headers.get('if-match'), null, 'no If-Match on a poll');
  t.equal(poll.headers.get('idempotency-key'), null, 'no Idempotency-Key on a poll');
  t.equal(poll.headers.get('x-token'), 'secret', 'the caller headers ride along');
  await reset();
});

test('job: pacing takes Retry-After first, then the schedule, capped at its max', t => {
  const {pacing} = io.job.adapter;
  const env = (retryAfter, data = null) => ({retryAfter, data});
  t.equal(pacing(env(2), 0, undefined), 2000, 'Retry-After in seconds');
  t.equal(pacing(env(0), 3, undefined), 0, 'a zero Retry-After polls at once');
  t.equal(pacing(env(120), 0, undefined), io.job.schedule.max, 'Retry-After is capped at max');
  const date = pacing(env(new Date(Date.now() + 1500)), 0, undefined);
  t.ok(date > 1000 && date <= 1500, 'a Retry-After date is the time left to it');
  const poll = {poll: {initial_ms: 100, factor: 2, max_ms: 1000, jitter_ms: 0}};
  const submitted = env(undefined, poll);
  t.deepEqual(
    [0, 1, 2, 3, 4].map(attempt => pacing(env(undefined), attempt, submitted)),
    [100, 200, 400, 800, 1000],
    'the submit body schedule grows by its factor up to its max'
  );
  const draws = Array.from({length: 50}, () => pacing(env(undefined), 0, undefined));
  const {initial, jitter} = io.job.schedule;
  t.ok(
    draws.every(delay => delay >= initial - jitter && delay <= initial + jitter),
    'the default schedule moves each wait by at most its jitter'
  );
  t.ok(new Set(draws).size > 1, 'and the waits differ');
});

test('job: each wait counts its attempt from zero', async t => {
  const attempts = [];
  scripted({
    submitted: () => accepted(4),
    statuses: [
      json({job: {status: 'queued'}}),
      json({job: {status: 'running'}}),
      json({job: {status: 'done'}, results_url: '/jobs/4/results'})
    ],
    results: 1
  });
  await io.job(
    'https://example.com/jobs',
    {},
    {
      job: {
        pacing: (env, attempt) => {
          attempts.push([attempt, env.status]);
          return 1;
        }
      }
    }
  );
  t.deepEqual(
    attempts,
    [
      [0, 202],
      [1, 200],
      [2, 200]
    ],
    'the first wait paces off the submit, each later one off the last poll'
  );
  await reset();
});

test('job: the deadline aborts a poll that never answers', async t => {
  scripted({submitted: () => accepted(6), statuses: [() => new Promise(() => {})]});
  const started = Date.now();
  const error = await rejection(
    io.job('https://example.com/jobs', {}, {job: fast, deadline: 50, retry: false})
  );
  t.ok(error instanceof io.TimedOut, 'TimedOut');
  t.equal(error?.cause?.name, 'TimeoutError', 'the deadline is the cause');
  t.ok(Date.now() - started < 1000, 'ended at the deadline, not by any other limit');
  await reset();
});

test('job: the deadline ends a wait', async t => {
  const log = scripted({
    submitted: () => accepted(8),
    statuses: [json({job: {status: 'running'}})]
  });
  const error = await rejection(
    io.job('https://example.com/jobs', {}, {job: {pacing: () => 10000}, deadline: 50})
  );
  t.ok(error instanceof io.TimedOut, 'TimedOut');
  t.deepEqual(log, ['POST /jobs'], 'the first wait outlasts the deadline, so nothing polled');
  await reset();
});

test('job: a deadline past the timer range is no limit', async t => {
  for (const deadline of [Infinity, 2 ** 31]) {
    scripted({
      submitted: () => accepted(3),
      statuses: [
        json({job: {status: 'running'}}),
        json({job: {status: 'done'}, results_url: '/jobs/3/results'})
      ],
      results: 'fine'
    });
    t.equal(
      await io.job('https://example.com/jobs', {}, {job: {pacing: () => 5}, deadline}),
      'fine',
      'finished with deadline ' + deadline
    );
    await reset();
  }
});

test('job: a bad deadline throws before anything is sent', async t => {
  const log = scripted({submitted: () => accepted(1)});
  for (const deadline of [0, -1, NaN, '100']) {
    const error = await rejection(io.job('https://example.com/jobs', {}, {deadline}));
    t.ok(error instanceof RangeError, 'RangeError for ' + String(deadline));
  }
  t.deepEqual(log, [], 'no job submitted');
  await reset();
});

test('job: an abort ends the wait with its own reason and sends nothing more', async t => {
  const log = scripted({
    submitted: () => accepted(9),
    statuses: [json({job: {status: 'running'}})]
  });
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 20);
  const error = await rejection(
    io.job(
      'https://example.com/jobs',
      {},
      {job: {pacing: () => 10000}, signal: controller.signal, deadline: 60000}
    )
  );
  t.equal(error?.name, 'AbortError', 'the caller abort, not TimedOut');
  t.deepEqual(log, ['POST /jobs'], 'no poll and no cancel request');
  await reset();
});

test('job.wait polls at once and follows the job to its results', async t => {
  const log = scripted({
    submitted: () => json(null, {status: 500}),
    statuses: [
      json({job: {status: 'running'}}),
      json({job: {status: 'done'}, results_url: '/jobs/12/results'})
    ],
    results: {answers: []}
  });
  const data = await io.job.wait(new URL('https://example.com/jobs/12'), {job: fast});
  t.deepEqual(data, {answers: []}, 'the results');
  t.deepEqual(log, ['GET /jobs/12', 'GET /jobs/12', 'GET /jobs/12/results'], 'no submit');
  await reset();
});

test('job: a failed poll is retried, since a poll is a GET', async t => {
  let failures = 1;
  scripted({
    submitted: () => accepted(10),
    statuses: [
      () =>
        failures-- > 0
          ? json({error: 'busy'}, {status: 503})
          : json({job: {status: 'done'}, results_url: '/jobs/10/results'})
    ],
    results: 'retried'
  });
  t.equal(
    await io.job('https://example.com/jobs', {}, {job: fast}),
    'retried',
    'the 503 poll was retried'
  );
  await reset();
});

test('job: adapter functions given per call replace the defaults', async t => {
  scripted({
    submitted: () => json({watch: '/w/1'}, {status: 202}),
    statuses: [json({phase: 'cooking'}), json({phase: 'ready', output: [7]})]
  });
  const data = await io.job(
    'https://example.com/w',
    {},
    {
      job: {
        monitor: env => env.data.watch,
        pacing: () => 1,
        state: env => (env.data.phase === 'ready' ? 'done' : 'pending'),
        result: env => ({data: env.data.output})
      }
    }
  );
  t.deepEqual(data, [7], 'the vendor shape, read by the caller functions');
  await reset();
});

// the recipe in the wiki's "Cookbook: adapting endpoints" § Adapt a job API: its inspectors and
// options as written, plus a deadline so a regression fails instead of polling forever
test('job: inspectors adapt a server that takes a PUT and has a shape of its own', async t => {
  const dm = isolated();
  const log = [];
  let submits = 0;
  let polls = 0;
  dm.mock(
    () => true,
    request => {
      const url = new URL(request.url);
      log.push(request.method + ' ' + url.pathname + (request.body ? ' ' + request.body : ''));
      if (url.pathname === '/tasks') {
        if (request.headers.get('idempotency-key') == null) return json(null, {status: 400});
        // the first submit fails: retry sees a POST, so it takes retry and the key together
        if (++submits === 1) return json({error: 'busy'}, {status: 503});
        const poll = {initial_ms: 1, factor: 1, max_ms: 1, jitter_ms: 0};
        return json({ticket: 't1', poll}, {status: 202, headers: {location: '/tasks/t1'}});
      }
      if (url.pathname === '/tasks/t1') {
        const state = ++polls < 3 ? 'RUNNING' : 'FINISHED';
        return json({state, output_href: '/tasks/t1/output'}, {headers: {'retry-after': '0'}});
      }
      return json({items: [7, 8]});
    }
  );
  dm.inspect.request(request => {
    const {requests} = JSON.parse(String(request.body));
    return {...request, method: 'PUT', body: JSON.stringify({tasks: requests})};
  }, /^https:\/\/vendor\.example\.com\/tasks(\?|$)/);
  dm.inspect.response(envelope => {
    const body = envelope.data;
    if (body?.state) {
      const status = {RUNNING: 'running', FINISHED: 'done', FAILED: 'failed'}[body.state];
      envelope.data = {status: status ?? body.state, results_url: body.output_href};
    } else if (Array.isArray(body?.items)) {
      envelope.data = {answers: body.items};
    }
  }, 'https://vendor.example.com/');

  const results = await dm.job(
    'https://vendor.example.com/tasks',
    {requests: [1, 2]},
    {retry: true, idempotencyKey: true, deadline: 5000}
  );
  t.deepEqual(results, {answers: [7, 8]}, 'the results, mapped into the house shape');
  t.deepEqual(
    log,
    [
      'PUT /tasks {"tasks":[1,2]}',
      'PUT /tasks {"tasks":[1,2]}',
      'GET /tasks/t1',
      'GET /tasks/t1',
      'GET /tasks/t1',
      'GET /tasks/t1/output'
    ],
    'the submit went out as a PUT in its own shape, retried once; the reads stayed GETs'
  );
});
