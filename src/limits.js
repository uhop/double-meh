// @ts-self-types="./limits.d.ts"
import {TimedOut} from './envelope.js';

// setTimeout fires at once past this delay, so a longer limit is no limit
export const MAX_TIMER = 0x7fffffff;

export const timerLimit = ms => (ms > 0 && ms <= MAX_TIMER ? ms : 0);

// the race ends an attempt whose downstream ignores the signal; disarmed once the attempt
// answers, the timer never cuts the response body that still rides the attempt's signal
export const withinLimit = async (request, options, next, limit) => {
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
