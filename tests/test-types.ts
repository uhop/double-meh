import test from 'tape-six';

import io, {
  createIO,
  create,
  get,
  head,
  post,
  put,
  patch,
  del,
  remove,
  options,
  full,
  stream,
  records,
  sse,
  track,
  cache,
  retry,
  mock,
  bundle,
  update,
  adopt,
  paginate,
  getByIds,
  job,
  encoders,
  IOError,
  FailedIO,
  BadStatus,
  TimedOut,
  isAbort
} from '../src/index.js';
import type {
  Envelope,
  Options,
  SseEvent,
  StreamDuplex,
  IO,
  JobAdapter,
  JobState,
  Service
} from '../src/index.js';
import {installActivity} from '../src/services/activity.js';

// The checkers below are declared, never invoked: `tsc` verifies the annotations, nothing
// runs (calling a verb would fire a real request). The tests record them as assertions.

const checkInstance = (instance: IO): IO => instance;
const checkFactories = (): IO[] => [io, createIO(), create(), io.create()];

// Every top-level named export mirrors the instance member of the same name — this is what
// catches a `.js` export the `.d.ts` never declared.
const checkGet: typeof io.get = get;
const checkHead: typeof io.head = head;
const checkPost: typeof io.post = post;
const checkPut: typeof io.put = put;
const checkPatch: typeof io.patch = patch;
const checkDel: typeof io.del = del;
const checkRemove: typeof io.remove = remove;
const checkOptions: typeof io.options = options;
const checkFull: typeof io.full = full;
const checkStream: typeof io.stream = stream;
const checkRecords: typeof io.records = records;
const checkSse: typeof io.sse = sse;
const checkTrack: typeof io.track = track;
const checkCache: typeof io.cache = cache;
const checkRetry: typeof io.retry = retry;
const checkActivity = (instance: IO): (() => void) => {
  const activity = installActivity(instance, {
    isWrite: ({method, url}) => method !== 'GET' && !url.endsWith('/search')
  });
  return activity.watch(({pending, writes}) => pending - writes);
};
const checkReadTimeout = (instance: IO): Promise<unknown> => {
  instance.readTimeout = 60000;
  instance.readTimeout = ({method, url}) => (method === 'POST' && !url ? undefined : 1000);
  return instance.get('/a', null, {readTimeout: 0});
};
const checkUntaken = (): string[] => track.untaken();
const checkHold: Service['handle'] = async (_request, ctx, next) => {
  io.activity?.hold(ctx);
  io.activity?.resume(ctx);
  io.activity?.end(ctx);
  return next();
};
const checkMock: typeof io.mock = mock;
const checkBundle: typeof io.bundle = bundle;
const checkUpdate: IO['update'] = update;
const checkAdopt: IO['adopt'] = adopt;
const checkPaginate: IO['paginate'] = paginate;
const checkGetByIds: IO['getByIds'] = getByIds;
const checkJob: IO['job'] = job;
const checkEncoders: IO['encoders'] = encoders;

// The method declares the return shape; options tune behavior, never shape.
const checkData = (url: string): Promise<unknown> => get(url);
const checkTypedData = (url: string): Promise<{id: number}> => get<{id: number}>(url);
const checkEnvelope = (url: string): Promise<Envelope<{id: number}>> => full.get<{id: number}>(url);
const checkMetaVerb = (url: string): Promise<Envelope> => head(url);
const checkReadable = (url: string): Promise<ReadableStream> => stream.get(url);
const checkDuplex = (url: string): StreamDuplex => stream.post(url);
const checkRecordIteration = (url: string): AsyncIterableIterator<unknown> => records.get(url);
const checkSseEvents = (url: string): AsyncIterableIterator<SseEvent> => sse(url);
const checkReconnectDelay = (): number => sse.reconnectDelay;

// Write verbs take data plus an overrides bag; an endpoint descriptor stands in for a URL.
const checkWrite = (url: string): Promise<unknown> =>
  post(url, {a: 1}, {headers: {'x-test': '1'}, query: {a: 1}, timeout: 100});
const checkAttemptLimit = (url: string): Promise<unknown> =>
  get(url, null, {timeout: 1000, retry: {retries: 2, attemptTimeout: 100}});
const checkAttemptDefault = (): number => retry.attemptTimeout;
const checkEndpoint = (endpoint: Options): Promise<unknown> => put(endpoint, {a: 1});
const checkDelete = (url: string): Promise<unknown> => del(url);
const checkPatchVerb = (url: string): Promise<unknown> => patch(url, {a: 1});
const checkRemoveVerb = (url: string): Promise<unknown> => remove(url, null);
const checkPaginated = (url: string): AsyncIterableIterator<{id: number}> =>
  paginate<{id: number}>(url);
const checkUpdated = (url: string): Promise<{v: number}> => update<{v: number}>(url, prev => prev);
const checkJobResult = (url: string): Promise<{answers: number[]}> =>
  job<{answers: number[]}>(url, {requests: []}, {idempotencyKey: true, deadline: 60000});
const checkJobWait = (monitor: URL): Promise<unknown> =>
  job.wait(monitor, {onStatus: env => void env.status, job: {pacing: () => 0}});
const checkJobState = (adapter: JobAdapter, env: Envelope): JobState => adapter.state(env);
const checkJobDefaults = (): number[] => [job.deadline, job.schedule.initial];
const checkJobFailure = (error: IOError): Envelope | undefined => error.envelope;

// The error taxonomy is a class hierarchy carrying the envelope contract.
const checkAbort = (error: unknown): boolean => isAbort(error);
const checkBadStatus = (error: BadStatus<{detail: string}>): [number, {detail: string}] => [
  error.status,
  error.data
];
const checkHierarchy = (): boolean[] => [
  FailedIO.prototype instanceof IOError,
  BadStatus.prototype instanceof IOError,
  TimedOut.prototype instanceof FailedIO
];

test('Types: the entry pairs its default export with a named mirror', t => {
  t.equal(checkInstance(io), io, 'the default export satisfies IO');
  t.equal(checkFactories().length, 4, 'every factory returns an IO');
});

test('Types: top-level exports mirror their instance members (compile-time check)', t => {
  t.pass();
});

test('Types: the method declares the return shape (compile-time check)', t => {
  t.pass();
});

test('Types: write verbs accept data and overrides (compile-time check)', t => {
  t.pass();
});

test('Types: the error taxonomy is a class hierarchy', t => {
  t.deepEqual(checkHierarchy(), [true, true, true], 'the taxonomy chains to IOError');
  t.notOk(checkAbort(new Error('x')), 'a plain Error is not an abort');
});
