import type {Options, PreparedRequest} from './types.js';

/** The longest delay `setTimeout` keeps, in milliseconds: 2^31 - 1. */
export declare const MAX_TIMER: number;

/** A limit a timer can keep, in milliseconds, or `0` for none: past 2^31 - 1 there is no limit. */
export declare function timerLimit(ms: number | undefined): number;

/**
 * Runs one attempt on a signal of its own, the request's and the limit's combined. Past the limit
 * with no response, the attempt is aborted and rejects with `TimedOut`; a response ends the limit.
 */
export declare function withinLimit(
  request: PreparedRequest,
  options: Options,
  next: () => Promise<Response>,
  limit: number
): Promise<Response>;
