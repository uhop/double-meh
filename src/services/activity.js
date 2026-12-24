// @ts-self-types="./activity.d.ts"
import {BUNDLE_REQUEST_MIME} from '../key.js';

const readMethods = {GET: 1, HEAD: 1, OPTIONS: 1, QUERY: 1};

const writesByMethod = request =>
  !readMethods[request.method] && request.headers.get('content-type') !== BUNDLE_REQUEST_MIME;

export const installActivity = (io, {isWrite = writesByMethod} = {}) => {
  const calls = new WeakMap();
  const watchers = new Set();
  let pending = 0;
  let writes = 0;

  const tell = () => {
    for (const watcher of watchers) watcher({pending, writes});
  };

  const begin = (request, ctx) => {
    const write = !!isWrite(request);
    calls.set(ctx, {write, held: false});
    ++pending;
    if (write) ++writes;
    tell();
  };

  const hold = ctx => {
    const call = calls.get(ctx);
    if (!call || call.held) return;
    call.held = true;
    --pending;
    tell();
  };

  const resume = ctx => {
    const call = calls.get(ctx);
    if (!call?.held) return;
    call.held = false;
    ++pending;
    tell();
  };

  const end = ctx => {
    const call = calls.get(ctx);
    if (!call) return;
    calls.delete(ctx);
    if (!call.held) --pending;
    if (call.write) --writes;
    // a held read has left both counts already
    if (!call.held || call.write) tell();
  };

  io.activity = {
    watch: fn => {
      // a wrapper per call, so one function watching twice stops one registration at a time
      const watcher = counts => fn(counts);
      watchers.add(watcher);
      watcher({pending, writes});
      return () => {
        watchers.delete(watcher);
      };
    },
    hold,
    resume,
    end
  };

  io.on('request', begin);
  io.on('success', (_, ctx) => end(ctx));
  io.on('failure', (_, ctx) => end(ctx));

  return io.activity;
};
