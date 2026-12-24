import type {TimedOut} from './envelope.js';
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
  limit: number,
  message: string,
  controller?: AbortController
): Promise<Response>;

/**
 * Runs one attempt that ends once nothing is received for the limit: its response, then each part
 * of the body. A stall before the response rejects; one within the body fails the body's reader, and
 * `onStall` hears the error, since a browser can replace it with its own.
 */
export declare function withinSilence(
  request: PreparedRequest,
  options: Options,
  next: () => Promise<Response>,
  limit: number,
  onStall: (stall: TimedOut) => void
): Promise<Response>;
