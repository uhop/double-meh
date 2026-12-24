// @ts-self-types="./limits.d.ts"
import {TimedOut, withBody} from './envelope.js';

// setTimeout fires at once past this delay, so a longer limit is no limit
export const MAX_TIMER = 0x7fffffff;

export const timerLimit = ms => (ms > 0 && ms <= MAX_TIMER ? ms : 0);

const timedOut = (options, message, response) =>
  new TimedOut(response, options, {cause: new DOMException(message, 'TimeoutError')});

// the race ends an attempt whose downstream ignores the signal; disarmed once the attempt
// answers, the timer never cuts the response body that still rides the attempt's signal
export const withinLimit = async (
  request,
  options,
  next,
  limit,
  message,
  controller = new AbortController()
) => {
  const outer = request.signal;
  const outerOption = options.signal;
  const signal = outer ? AbortSignal.any([outer, controller.signal]) : controller.signal;
  let timer;
  let stall = null;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => {
      stall = timedOut(options, message);
      reject(stall);
      controller.abort(stall.cause);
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

// the timer runs only while a read waits on the source, so a slow consumer is no silence
const untilSilent = (response, limit, onSilence) => {
  if (!response.body) return response;
  const reader = response.body.getReader();
  const pull = async controller => {
    let timer;
    let stall;
    const silence = new Promise((_, reject) => {
      timer = setTimeout(() => {
        stall = onSilence();
        reject(stall);
      }, limit);
    });
    try {
      const {done, value} = await Promise.race([reader.read(), silence]);
      if (done) controller.close();
      else controller.enqueue(value);
    } catch (error) {
      // the abort can fail the read before the silence does
      const failure = stall || error;
      reader.cancel(failure).catch(() => {});
      throw failure;
    } finally {
      clearTimeout(timer);
    }
  };
  const cancel = reason => reader.cancel(reason);
  return withBody(response, new ReadableStream({pull, cancel}, {highWaterMark: 0}));
};

export const withinSilence = async (request, options, next, limit, onStall) => {
  const message = 'io: nothing received for ' + limit + ' ms';
  const controller = new AbortController();
  const response = await withinLimit(request, options, next, limit, message, controller);
  return untilSilent(response, limit, () => {
    const stall = timedOut(options, message, response);
    onStall(stall);
    controller.abort(stall.cause);
    return stall;
  });
};
