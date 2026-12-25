import type {IOError, FailedIO, BadStatus, TimedOut, CacheFull} from './envelope.js';

export type Method =
  'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS' | (string & {});

export type HeaderValue = string | string[];
export type HeaderDict = Record<string, HeaderValue>;

export type QueryInput = Record<string, unknown> | URLSearchParams | string | number | boolean;

export type DecodeMode = 'json' | 'text' | 'blob' | 'arrayBuffer' | 'formData' | 'response';

export interface RetryConfig {
  retries?: number;
  initDelay?: number;
  force?: boolean;
  nextDelay?(delay: number, attempt: number, options: Options): number;
  continueRetries?(response: Response, attempt: number, options: Options): boolean;
  /**
   * Milliseconds each attempt may wait for its response; past it the attempt is aborted and
   * counts as a retryable failure (`TimedOut`). Off at `0`, the default `io.retry.attemptTimeout`.
   * The response body is not limited, and the `timeout` option still caps the whole call.
   */
  attemptTimeout?: number;
}

export interface Progress {
  loaded: number;
  total: number;
  lengthComputable: boolean;
}

export interface Options {
  url: string | URL;
  method?: Method;
  query?: QueryInput;
  /**
   * How arrays serialize in the query. A string joins each list into one parameter (`','` →
   * `?tags=a,b`; note `URLSearchParams` percent-encodes the separator on the wire); `null` (or
   * unset) → repeated keys (`?tags=a&tags=b`), the ambiguity-free default. An explicit value also
   * governs `fields`/`sort`/`expand`, whose own unset default stays `','` (their protocol form).
   */
  listSeparator?: string | null;
  data?: unknown;
  headers?: HeaderDict | Headers;
  signal?: AbortSignal;
  timeout?: number;
  /**
   * Milliseconds each attempt may go on with nothing received: the response, then each part of its
   * body. Past it the attempt is aborted, and the call rejects with `TimedOut`. `0` is no limit.
   * Overrides `io.readTimeout`, for a write or a stream too.
   */
  readTimeout?: number;
  transport?: string;
  fetch?: Omit<RequestInit, 'method' | 'headers' | 'body' | 'signal'>;
  accept?: string;
  as?:
    | 'merge-patch'
    | 'json-patch'
    | 'json'
    | 'ndjson'
    | 'jsonl'
    | 'text'
    | 'csv'
    | 'html'
    | 'xml'
    | 'form'
    | 'octet'
    | (string & {});
  /**
   * Forces how the body decodes. A named mode other than `'response'` decodes a success only: an
   * error status's body decodes by its `Content-Type`, so a `BadStatus` carries the server's reason.
   * `'response'` and a function see every status as it is.
   */
  decode?: DecodeMode | ((response: Response, options: Options) => unknown);
  /**
   * States this request's identity where the body decides it and the bytes cannot: a streamed,
   * `Blob`, or `FormData` body, or a `POST` hand-over that must not collide with another payload
   * to the same URL. Two calls sharing a `variant` share a key.
   */
  variant?: string | number;
  ifMatch?: string;
  ifNoneMatch?: string;
  fields?: string[];
  sort?: string[];
  expand?: string[];
  page?: {offset?: number; limit?: number; cursor?: string};
  stream?: boolean;
  bust?: boolean | string;
  ignoreBadStatus?: boolean;
  cache?:
    | boolean
    | {
        ttl?: number;
        /**
         * Take the TTL from a positive `max-age` or `Expires`. An explicit `ttl` still wins, and
         * `no-cache` / `must-revalidate` / `max-age=0` are ignored: they state the absence of a
         * schedule, not one. Defaults to `io.cache.fromHeaders`.
         */
        fromHeaders?: boolean;
        /**
         * Let `Vary` decide. `false` stores one entry per URL and ignores `Vary: *`, for an
         * application that handles variance itself (clearing the cache when the language
         * changes, say). Defaults to `io.cache.vary`.
         */
        vary?: boolean;
      };
  track?: boolean | 'wait';
  mock?: boolean;
  retry?: boolean | number | RetryConfig;
  /**
   * Compress the request body: an encoder name from `io.encoders`, `true` for gzip, or an inline
   * encoder function (which owns its own `Content-Encoding` header — set it via `headers`).
   */
  compress?: boolean | ('gzip' | 'deflate' | 'br' | 'zstd' | (string & {})) | CompressionEncoder;
  /** Join a bundle: `true` = the default window; a string names a bundle for `io.bundle.flush(name)`. */
  bundle?: boolean | string;
  idempotencyKey?: boolean | string;
  force?: boolean;
  onDownloadProgress?(info: Progress): void;
  /**
   * Fires as request-body bytes are handed to the transport (post-compression). Stream bodies
   * meter per chunk (`lengthComputable: false`); a buffered body gets one completion event when
   * the response arrives — `fetch` exposes no granular upload progress for buffered sends.
   * Bodies whose final encoding the platform owns (`FormData`, `URLSearchParams`) report nothing.
   */
  onUploadProgress?(info: Progress): void;
  meta?: Record<string, unknown>;
}

export interface PreparedRequest {
  url: string;
  method: Method;
  headers: Headers;
  body?: BodyInit | null;
  signal?: AbortSignal;
  duplex?: 'half';
}

export interface RequestContext {
  options: Options;
  key: string;
  userSignal?: AbortSignal;
  timeoutSignal?: AbortSignal | null;
}

export interface ServerTimingMetric {
  name: string;
  dur?: number;
  desc?: string;
}

export interface Envelope<T = unknown> {
  data: T;
  status: number;
  ok: boolean;
  response: Response;
  headers: HeaderDict;
  readonly etag: string | undefined;
  readonly weak: boolean;
  readonly lastModified: Date | undefined;
  readonly location: string | undefined;
  readonly links: Record<string, string>;
  readonly contentType: string | undefined;
  readonly retryAfter: number | Date | undefined;
  readonly serverTiming: ServerTimingMetric[];
}

export type Transport = (request: PreparedRequest, ctx: RequestContext) => Promise<Response>;

export type InspectorMatch = string | RegExp | ((url: string) => boolean);

export type RequestInspector = (
  request: PreparedRequest,
  options: Options
) => void | PreparedRequest | Promise<void | PreparedRequest>;

export type ResponseInspector = (
  envelope: Envelope,
  ctx: RequestContext
) => void | Envelope | Promise<void | Envelope>;

export interface RequestInspectorEntry {
  fn: RequestInspector;
  match?: InspectorMatch;
}

export interface ResponseInspectorEntry {
  fn: ResponseInspector;
  match?: InspectorMatch;
}

export interface DataProcessor {
  match(data: unknown, options: Options): boolean;
  encode(data: unknown, headers: Headers, options: Options): BodyInit | null;
}

export interface MimeProcessor {
  match(contentType: string, response: Response): boolean;
  /**
   * Runs on success and error bodies alike (an error's output feeds `BadStatus.problem`). An
   * envelope-level fault inside a 2xx may throw `BadStatus(response, fault, undefined, options)`
   * directly — IOErrors pass through the error mapping unwrapped.
   */
  decode(response: Response, options: Options): unknown | Promise<unknown>;
}

export interface Service {
  name: string;
  priority: number;
  handle(
    request: PreparedRequest,
    ctx: RequestContext,
    next: () => Promise<Response>
  ): Response | null | Promise<Response | null>;
}

export type ServiceDefault = boolean | ((options: Options) => boolean);

export type Target = string | URL | Request | Options;
export type Overrides = Omit<Options, 'url'> & {url?: never};
export type Verb = <T = unknown>(url: Target, data?: unknown, options?: Overrides) => Promise<T>;
export type MetaVerb = (url: Target, data?: unknown, options?: Overrides) => Promise<Envelope>;
export type FullVerb = <T = unknown>(
  url: Target,
  data?: unknown,
  options?: Overrides
) => Promise<Envelope<T>>;

export interface Verbs {
  get: Verb;
  head: MetaVerb;
  post: Verb;
  put: Verb;
  patch: Verb;
  delete: Verb;
  del: Verb;
  remove: Verb;
  options: MetaVerb;
}

export interface FullVerbs {
  get: FullVerb;
  head: FullVerb;
  post: FullVerb;
  put: FullVerb;
  patch: FullVerb;
  delete: FullVerb;
  del: FullVerb;
  remove: FullVerb;
  options: FullVerb;
}

export interface FullNamespace extends FullVerbs {
  <T = unknown>(url: Target, data?: unknown, options?: Overrides): Promise<Envelope<T>>;
}

export interface StreamDuplex<T = unknown> {
  readable: ReadableStream;
  writable: WritableStream;
  response: Promise<Envelope<T>>;
}

export type StreamWriteVerb = (url: Target, options?: Overrides) => StreamDuplex;

export interface StreamNamespace {
  get(url: Target, data?: unknown, options?: Overrides): Promise<ReadableStream>;
  put: StreamWriteVerb;
  post: StreamWriteVerb;
  patch: StreamWriteVerb;
}

export type RecordsOverrides = Overrides & {framing?: 'jsonl' | 'json-seq'};

export interface RecordsNamespace {
  get<T = unknown>(
    url: Target,
    data?: unknown,
    options?: RecordsOverrides
  ): AsyncIterableIterator<T>;
  post<T = unknown>(
    url: Target,
    data?: unknown,
    options?: RecordsOverrides
  ): AsyncIterableIterator<T>;
}

export interface SseEvent {
  data: string;
  event: string;
  id: string | undefined;
}

export type SseOverrides = Overrides & {
  reconnect?: boolean | number;
  lastEventId?: string;
};

export interface Sse {
  (url: Target, data?: unknown, options?: SseOverrides): AsyncIterableIterator<SseEvent>;
  reconnectDelay: number;
}

export interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(reason?: unknown): void;
  flying?: boolean;
  /** Set once the promise has settled. */
  settled?: boolean;
  /** A hand-over the cache won't keep: held until a call takes it, or until this moment, which moves to `retainMs` after its answer lands. */
  retainUntil?: number;
  /** How many callers joined this entry and have not aborted. */
  takers?: number;
}

export interface Track {
  active: boolean;
  /** How long a hand-over the cache won't keep is held for a call that has not come yet, from the moment its answer lands. Default 60000; `0` holds nothing. */
  retainMs: number;
  theDefault: ServiceDefault;
  deferred: Record<string, Deferred<Envelope>>;
  flyByKey(key: string): Deferred<Envelope>;
  /** Reserves a key so no request fires for it: the response arrives by another route, through `adopt`. Any verb. With no `adopt` within `retainMs`, the next call of the key sends the request, and every waiter gets the answer. */
  fly(options: Target): Deferred<Envelope>;
  isFlying(options: Target): Deferred<Envelope> | undefined;
  isFlyingByKey(key: string): Deferred<Envelope> | undefined;
  /** The keys of the hand-overs, reserved by `fly` or given to `adopt`, that no call has taken. A key leaves the list when a call takes it, or `retainMs` after its answer lands. */
  untaken(): string[];
  optIn(options: Options): boolean;
  attach(): IO;
  detach(): IO;
}

export interface CacheEntry {
  status: number;
  statusText: string;
  headers: [string, string][];
  body: ArrayBuffer;
  etag?: string;
  lastModified?: string;
  expiresAt: number;
  /** Selecting request-header snapshot named by the response's `Vary`; a mismatch is a miss. */
  vary?: {[header: string]: string | null};
}

export interface CacheStorage {
  get(key: string): CacheEntry | undefined | Promise<CacheEntry | undefined>;
  set(key: string, entry: CacheEntry): void | Promise<void>;
  delete(key: string): void | Promise<void>;
  clear(): void | Promise<void>;
  keys(): string[] | Promise<string[]>;
}

export type CachePattern = string | RegExp | ((key: string) => boolean);

export interface Cache {
  /** Defaults to `autoStorage(defaultCandidates)`: IndexedDB, the Cache API, `sessionStorage`, memory. */
  storage: CacheStorage;
  /**
   * Take a TTL from a positive `max-age` or `Expires` where the response carries one. Default
   * `true`. An explicit `cache: {ttl}` still wins, and the negative forms are ignored.
   */
  fromHeaders: boolean;
  /**
   * Let `Vary` decide identity, and `Vary: *` decide cacheability. Default `true`. Set `false`
   * where the application handles variance itself.
   */
  vary: boolean;
  /**
   * Where a `no-store` response is kept: memory by default, whatever `storage` is set to, so it
   * is cached for the page and never written to disk. Swap it to cap the tier, e.g.
   * `memoryStorage({maxBytes})`. Reads, `remove`, `sweep` and `clear` span both tiers.
   */
  volatile: CacheStorage;
  /** The name of the ladder rung in use, set when the default ladder resolves. */
  backend?: string;
  defaultTtl: number;
  /** Bodies larger than this are refused before any write, and never trigger eviction. Default: `Infinity`. */
  maxEntryBytes: number;
  theDefault: ServiceDefault;
  isActive: boolean;
  optIn(options: Options): boolean;
  attach(): IO;
  detach(): IO;
  remove(pattern: CachePattern): Promise<IO>;
  clear(): Promise<IO>;
  sweep(): Promise<IO>;
  save(target: Target, response: Response, ttl?: number): Promise<IO>;
  /** Register a promise with `idle()`, for cache work that has not reached `save` yet. */
  watch<T>(promise: Promise<T>): Promise<T>;
  idle(): Promise<void>;
}

export interface Retry {
  retries: number;
  initDelay: number;
  maxDelay: number;
  nextDelay(delay: number, attempt: number, options?: Options): number;
  /** The default limit per attempt in milliseconds; `0` turns it off. */
  attemptTimeout: number;
  isActive: boolean;
  attach(): IO;
  detach(): IO;
}

export type MockMatcher =
  string | RegExp | ((request: PreparedRequest, ctx: RequestContext) => boolean);
export type MockCallback = (request: PreparedRequest, ctx: RequestContext) => unknown;

/** The requests in flight, and the writes that have not finished. */
export interface ActivityCounts {
  /** Requests in flight. */
  pending: number;
  /** Writes not finished, one held for a resend included. */
  writes: number;
}

export interface ActivityOptions {
  /**
   * Tells a write from a read, once per call. By default a write is any method but `GET`, `HEAD`,
   * `OPTIONS`, and `QUERY`, and a bundle's envelope is no write, because it carries only reads.
   */
  isWrite?(request: PreparedRequest): boolean;
}

export interface Activity {
  /** Hears the counts at once and at each change; returns the function that stops it. */
  watch(fn: (counts: ActivityCounts) => void): () => void;
  /** For a service that waits before it sends a request again: nothing in flight, and a write still unfinished. */
  hold(ctx: RequestContext): void;
  /** Ends a `hold`: the request is in flight again. */
  resume(ctx: RequestContext): void;
  /** Lets go of a request before it settles, as when the page leaves; what it does later counts for nothing. */
  end(ctx: RequestContext): void;
}

export interface Mock {
  (matcher: MockMatcher, callback?: MockCallback): IO;
  exact: Map<string, MockCallback>;
  isActive: boolean;
  attach(): IO;
  detach(): IO;
  clear(): IO;
}

export interface BundlerConfig {
  url: string;
  /** The envelope's verb for this bundler; defaults to `io.bundle.method`. */
  method?: string;
  /** On a rejected envelope, send each request on its own instead of failing every caller. */
  retryIndividually?: boolean;
  /**
   * Select by host, compared against the parsed and lower-cased `URL.host` (so the port counts).
   * Prefer this to a `match` prefix for choosing between APIs: a prefix is not a host boundary,
   * and a bundler fetches on your behalf. A URL that will not parse matches nothing.
   */
  host?: string | string[] | RegExp | ((host: string) => boolean);
  /** Select by URL. A string is a literal prefix, so scope it with `host` rather than relying on it. */
  match?: string | RegExp | ((url: string) => boolean);
  waitTime?: number;
  maxSize?: number;
  minSize?: number;
  maxWait?: number;
  streaming?: boolean;
}

export interface Bundle {
  /** The envelope's verb. Default `'PUT'`; `'QUERY'` where the edge understands it. */
  method: string;
  /**
   * On a rejected envelope, send each request on its own rather than failing every caller.
   * Default `false`: a rejection means a misconfiguration, and retrying hides it.
   */
  retryIndividually: boolean;
  /** The default bundler endpoint; bundling is inert until set (or a bundler is registered). */
  url: string;
  /** Auto-flush window of the default (anonymous) bundle, ms. */
  waitTime: number;
  /** A pool reaching this many parts flushes immediately; larger flushes send in chunks. */
  maxSize: number;
  /** A flush below this size sends its requests individually instead of a bundle. */
  minSize: number;
  /** Safety auto-flush for named bundles whose explicit flush never comes, ms. */
  maxWait: number;
  /**
   * Ask the bundler for `application/vnd.double-meh.bundle+jsonl` and resolve each waiter as its
   * part arrives instead of after the whole envelope. Falls back transparently when the bundler
   * answers with the buffered `+json`. Default: false.
   */
  streaming: boolean;
  /**
   * Also write unpacked GET parts into the Cache API: a cache name, or `true` for "io-shared" (the
   * SW shared tier). A `QUERY` part is never written, since the tier keys by URL alone.
   */
  writeThrough: boolean | string;
  /**
   * Bundle requests that set no `bundle` option. A boolean covers GETs only; a function decides
   * for a `QUERY` too.
   */
  theDefault: ServiceDefault;
  isActive: boolean;
  optIn(options: Options): boolean;
  attach(): IO;
  detach(): IO;
  register(config: BundlerConfig): IO;
  flush(name?: string): Promise<void>;
  submit(requests: ReadonlyArray<string | Options>, opts?: {id?: string}): Promise<unknown>[];
  fly(targets: ReadonlyArray<string | Target>): Promise<Envelope>[];
}

export interface SW {
  /** The library name announced in `io:hello`. */
  library: string;
  /** Whether the environment has Service Worker support at all. */
  supported: boolean;
  /** True while a Service Worker has answered the hello handshake. */
  connected: boolean;
  /** The contract version the SW answered with (0 = not connected). */
  contract: number;
  /** The SW's own version string. */
  version: string;
  /** Capabilities the SW advertised (e.g., 'cache', 'bundle', 'transport'). */
  capabilities: string[];
  /** Re-announces `io:hello`: resolves with the state on reply, `null` on timeout or no SW. */
  hello(): Promise<SW | null>;
}

export interface Channel {
  /** The BroadcastChannel name. */
  name: string;
  /** False when BroadcastChannel is unsupported, or after `close()`. */
  active: boolean;
  /** Detaches: restores `io.cache.remove`, stops listening, closes the channel. */
  close(): void;
}

export type UpdateFn<T> = (data: T) => T | undefined | Promise<T | undefined>;

export type CompressionEncoder = (
  source: ReadableStream<Uint8Array>,
  options: Options
) => ReadableStream<Uint8Array> | Promise<ReadableStream<Uint8Array>>;

export type CompressionEncoders = Record<string, CompressionEncoder>;

export interface GetByIds {
  /**
   * How an id list too long for the URL is carried. `'post'` (the default) sends `{keys}` as a
   * POST, which no cache or dedup can share; `'query'` sends the same body as a `QUERY`, which
   * is a safe read and keyed by its body. Opt in where the server speaks QUERY.
   */
  overflow: 'post' | 'query';
  <T = unknown>(url: Target, ids: readonly (string | number)[], options?: Overrides): Promise<T>;
  /** Built GETs longer than this carry their ids in a body instead; see `overflow`. Default: 2000. */
  urlLimit: number;
}

/** Where a job stands, as `JobAdapter.state` reads a status envelope. */
export type JobState = 'pending' | 'done' | 'failed' | 'cancelled';

/** The fallback poll schedule, in ms, for a server that sends no `Retry-After`. */
export interface JobSchedule {
  /** The first wait. Default: 500. */
  initial: number;
  /** Each later wait is the previous one times this. Default: 1.5. */
  factor: number;
  /** No wait is longer, `Retry-After` included. Default: 30000. */
  max: number;
  /** Each scheduled wait moves by a random amount up to this, either way. Default: 250. */
  jitter: number;
}

/**
 * How `io.job` reads a server's wire shape. The defaults speak the `status_url`, `results_url`,
 * and `poll` contract, a 303 to the result, and a resource that answers 202 until it is done.
 * Replace a function for another shape, for the instance or per call through `options.job`.
 */
export interface JobAdapter {
  /** The status monitor named by a 202: `Location`, else the body's `status_url`. */
  monitor(env: Envelope): string | undefined;
  /**
   * The ms to wait before the next poll: `Retry-After` when the last answer has one, else the
   * schedule, from the submit body's `poll` block over `io.job.schedule`. `attempt` counts from 0.
   */
  pacing(env: Envelope, attempt: number, submitted: Envelope | undefined): number;
  /**
   * A redirected answer is done. Else the body's `status` (or `job.status`) is read against the
   * terminal values, and any other value is pending. With no status field, a 202 is pending and
   * anything else is done.
   */
  state(env: Envelope): JobState;
  /** The result of a done job: a URL to read, or the data itself. */
  result(env: Envelope): {url: string} | {data: unknown};
}

export interface JobOptions extends Overrides {
  /**
   * The ms the whole job may take, counted from the submit (or from the `io.job.wait` call). At
   * the deadline the request in flight or the wait is aborted, and the call rejects with
   * `TimedOut`; the server's job keeps running. `Infinity`, or a value past the timer range
   * (2^31 - 1 ms), is no limit. Default: `io.job.deadline`.
   */
  deadline?: number;
  /** Called with each status envelope, the last one included. */
  onStatus?(env: Envelope): void;
  /** Replaces adapter functions for this call. */
  job?: Partial<JobAdapter>;
}

/**
 * The async request-reply pattern: POST a job, poll the status monitor its 202 names at the pace
 * the server asks for, and resolve with the job's results. A failed or cancelled job rejects with
 * an `IOError` whose `envelope` is the last status. An abort stops the polling and leaves the
 * server's job running.
 */
export interface Job {
  <T = unknown>(url: Target, data?: unknown, options?: JobOptions): Promise<T>;
  /** Follows a job submitted earlier, by its status monitor; the first poll goes out at once. */
  wait<T = unknown>(monitor: string | URL, options?: JobOptions): Promise<T>;
  adapter: JobAdapter;
  schedule: JobSchedule;
  /** The default `deadline`, in ms. Default: `Infinity`. */
  deadline: number;
}

export interface IO extends Verbs {
  <T = unknown>(url: Target, data?: unknown, options?: Overrides): Promise<T>;
  full: FullNamespace;
  stream: StreamNamespace;
  records: RecordsNamespace;
  sse: Sse;
  track: Track;
  cache: Cache;
  retry: Retry;
  mock: Mock;
  bundle: Bundle;
  /** Present after `installActivity(io)` (the opt-in `double-meh/services/activity.js` module). */
  activity?: Activity;
  /** Present after `installSW(io)` (the opt-in `double-meh/sw.js` module). */
  sw?: SW;
  /** Present after `installChannel(io)` (the opt-in `double-meh/sw.js` module). */
  channel?: Channel;
  create(): IO;
  update<T = unknown>(target: Target, fn: UpdateFn<T>, options?: Overrides): Promise<T>;
  paginate<T = unknown>(url: Target, data?: unknown, options?: Overrides): AsyncIterableIterator<T>;
  getByIds: GetByIds;
  job: Job;
  encoders: CompressionEncoders;
  /** Fulfills a key from a response obtained elsewhere. Honored for any verb, consumed once; only a successful GET is cached, saved in the background. The response answers in place of the cache and every service under it (priority 50 and below) and the transport: a service above sees it as an ordinary call's answer, and a second attempt goes down the whole chain. */
  adopt(options: Target, source: Promise<Response> | Response): Promise<Envelope>;
  toEnvelope(response: Response, options: Target): Promise<Envelope>;
  run<T = unknown>(options: Target): Promise<Envelope<T>>;
  makeKey(options: Options): string;
  buildUrl(options: Options): string;
  makeVerb(method: string): Verb;
  /**
   * The `readTimeout` of the calls that name none. A number covers reads: `GET`, `HEAD`, `OPTIONS`,
   * and `QUERY`. A function picks the limit for each request. Streams are left out. Default: `0`, off.
   */
  readTimeout: number | ((request: PreparedRequest) => number | undefined);
  /** The calls running now. A call has left the count when its `success` or `failure` fires. */
  inFlight: number;

  IOError: typeof IOError;
  FailedIO: typeof FailedIO;
  BadStatus: typeof BadStatus;
  TimedOut: typeof TimedOut;
  CacheFull: typeof CacheFull;

  transports: Record<string, Transport>;
  defaultTransport: Transport | null;
  requestInspectors: RequestInspectorEntry[];
  responseInspectors: ResponseInspectorEntry[];
  dataProcessors: DataProcessor[];
  mimeProcessors: MimeProcessor[];
  services: Service[];
  mimeTypes: Record<string, string>;

  registerTransport(name: string, transport: Transport): IO;
  inspect: {
    request(fn: RequestInspector, match?: InspectorMatch): IO;
    response(fn: ResponseInspector, match?: InspectorMatch): IO;
  };
  optionDefaults: {match?: InspectorMatch; bag: Overrides}[];
  /**
   * Registers scoped option defaults — the lowest merge layer, applied before the endpoint
   * descriptor and per-call options when the request's raw URL matches. Matching bags accumulate
   * in registration order (later wins); a bag never carries `url`. Omit `match` for
   * instance-global defaults. The seam for per-API config: `listSeparator`, `accept`, `timeout`…
   */
  defaults(bag: Overrides): IO;
  defaults(match: InspectorMatch, bag: Overrides): IO;
  registerData(processor: DataProcessor): IO;
  registerMime(processor: MimeProcessor): IO;
  attach(service: Service): IO;
  detach(name: string): IO;

  on(event: string, fn: (...args: unknown[]) => void): IO;
  off(event: string, fn: (...args: unknown[]) => void): IO;
  emit(event: string, ...args: unknown[]): IO;
}
