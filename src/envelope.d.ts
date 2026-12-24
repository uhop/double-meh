/** Statuses the `Response` constructor refuses to pair with a body, even an empty one. */
export declare const nullBodyStatus: Record<number, true>;

import type {Envelope, Options} from './types.js';

export declare function defineEnvelope<T extends object>(
  target: T,
  response: Response,
  data: unknown,
  baseUrl?: string
): T & Envelope;

/** A copy of a response with another body, which keeps its `url`, `redirected`, and `type`. */
export declare function withBody(response: Response, body: ReadableStream | null): Response;

export declare function makeEnvelope(response: Response, data: unknown, baseUrl?: string): Envelope;

export declare function isAbort(error: unknown): boolean;

export declare class IOError extends Error {
  options?: Options;
  /** Set by `io.job` on a failed or cancelled job: the last status envelope. */
  envelope?: Envelope;
  constructor(message?: string, options?: Options, errorOptions?: ErrorOptions);
}

export declare class FailedIO extends IOError {
  response: Response | undefined;
  constructor(
    message?: string,
    response?: Response,
    options?: Options,
    errorOptions?: ErrorOptions
  );
}

export declare class TimedOut extends FailedIO {
  constructor(response?: Response, options?: Options, errorOptions?: ErrorOptions);
}

export declare class CacheFull extends IOError {
  /** Always `'QuotaExceededError'` — the platform's name for this condition. */
  name: string;
  /** The cache key whose entry was refused. */
  key: string;
  /** Why the write was refused: the store was out of room, or the body exceeded `maxEntryBytes`. */
  reason: 'quota' | 'too-large';
  constructor(
    key: string,
    reason: 'quota' | 'too-large',
    options?: Options,
    errorOptions?: ErrorOptions
  );
}

export declare interface BadStatus<T = unknown> extends Envelope<T> {}
export declare class BadStatus<T = unknown> extends IOError {
  constructor(
    response: Response,
    data: T,
    baseUrl?: string,
    options?: Options,
    errorOptions?: ErrorOptions
  );
  /**
   * The parsed error envelope, best-effort: `data` itself when the body decoded to a structured
   * value (`problem+json` and other JSON types, or a MIME processor's output), else a JSON sniff
   * of a string body (legacy services mislabel their envelopes); `undefined` when nothing
   * parseable arrived. No schema is imposed — RFC 9457 fields are a convention, not a contract.
   */
  readonly problem: unknown;
}
