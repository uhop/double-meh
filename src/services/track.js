// @ts-self-types="./track.d.ts"
const makeDeferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return {promise, resolve, reject};
};

import {bodyKeyOf, normalizeTarget, safeMethods} from '../key.js';

const RUN_WITH_HAND_OVER = Symbol.for('double-meh.runWithHandOver');

export const installTrack = io => {
  const deferred = {};
  // the hand-overs no call has taken: the ones on their way, and the rest by key to the end of
  // their window, soonest first
  const coming = new Set();
  const windows = new Map();
  const forget = key => coming.delete(key) || windows.delete(key);

  // an entry past its window is dropped here, at a lookup: there are no timers
  const live = key => {
    const entry = deferred[key];
    if (!entry || entry.takers || entry.retainUntil === undefined) return entry;
    if (Date.now() < entry.retainUntil) return entry;
    delete deferred[key];
    return undefined;
  };

  const sweep = () => {
    const now = Date.now();
    for (const [key, until] of windows) {
      if (now < until) break;
      windows.delete(key);
      live(key);
    }
  };

  const land = (key, entry) => {
    entry.settled = true;
    entry.reservedUntil = undefined;
    // the key may have passed to a newer entry
    if (deferred[key] !== entry) return;
    const until = Date.now() + io.track.retainMs;
    // no takers are left when every waiter aborted: nobody has the answer
    if (forget(key) || entry.takers === 0) windows.set(key, until);
    // a held hand-over outlives its own promise only while nobody has taken it: the
    // response can land before the application loads, and a non-GET has no cache behind
    // it to keep the value
    if (entry.retainUntil !== undefined && !entry.takers) entry.retainUntil = until;
    else delete deferred[key];
  };

  const entryOf = key => {
    let entry = live(key);
    if (!entry) {
      entry = deferred[key] = makeDeferred();
      const landed = () => land(key, entry);
      entry.promise.then(landed, landed);
    }
    return entry;
  };

  // a call joins an entry through here, which takes the hand-over
  const flyByKey = key => {
    forget(key);
    return entryOf(key);
  };

  const keyOf = options => io.makeKey(normalizeTarget(options));

  // the cache is the durable copy wherever it will take the entry, and a second store in front
  // of it would shadow its expiry; hold exactly what it will not keep — every non-GET, and a GET
  // whose cache is detached or declines it
  const cacheKeeps = target => !!io.cache && io.cache.isActive && io.cache.optIn(target);
  const handOver = (key, target, until) => {
    sweep();
    // a write of our own in flight answers its callers alone
    const method = (target.method || 'GET').toUpperCase();
    if (deferred[key]?.controller && !safeMethods[method]) delete deferred[key];
    const entry = entryOf(key);
    if (!entry.settled) {
      // an adopted answer never lapses; retainMs 0 turns off only the hold
      const lapse = io.track.retainMs > 0 ? until : Infinity;
      entry.reservedUntil = Math.max(entry.reservedUntil || 0, lapse);
    }
    entry.flying = true;
    if (!cacheKeeps(target)) entry.retainUntil = Math.max(entry.retainUntil || 0, until);
    if (entry.takers) return entry;
    forget(key);
    if (until === Infinity) coming.add(key);
    else windows.set(key, until);
    return entry;
  };

  // GET-only by design: sharing one decoded envelope is only sound for safe reads
  const optIn = options => {
    if (options.stream) return false;
    // the envelope is decoded once, with the leader's decode — a custom decode must not be shared
    if (options.decode !== undefined) return false;
    const method = (options.method || 'GET').toUpperCase();
    if (!safeMethods[method]) return false;
    // a safe method that carries its criteria in the body is identified by that body; with no
    // usable key it must not share a bodyless one, so it opts out instead
    if (method !== 'GET' && bodyKeyOf(options) === undefined) return false;
    if (options.track !== undefined) return !!options.track;
    const d = io.track.theDefault;
    return typeof d === 'function' ? !!d(options) : !!d;
  };

  io.track = {
    active: true,
    retainMs: 60000,
    theDefault: options => !options.transport,
    deferred,
    flyByKey,
    fly: options => {
      const target = normalizeTarget(options);
      const key = io.makeKey(target);
      if (coming.has(key)) return deferred[key];
      // the request is already under way elsewhere: adopt will fulfill it. Past retainMs with no
      // adopt it is taken for lost, and the next call sends it
      return handOver(key, target, Date.now() + io.track.retainMs);
    },
    isFlying: options => live(keyOf(options)),
    isFlyingByKey: live,
    untaken: () => {
      sweep();
      return [...coming, ...windows.keys()];
    },
    optIn,
    attach: () => {
      io.track.active = true;
      return io;
    },
    detach: () => {
      io.track.active = false;
      return io;
    }
  };

  io.adopt = (target, source) => {
    const options = normalizeTarget(target);
    const key = io.makeKey(options);
    // the newer hand-over answers in place of one still held
    if (deferred[key]?.settled) delete deferred[key];
    // adopt fulfills the deferred, so a real request must not also fire; its window opens when the
    // answer lands
    const entry = handOver(key, options, Infinity);
    // the hand-over stands in for the cache too, so its save is done here, off the answer's path
    const saving = new AbortController();
    const answer = Promise.resolve(source).then(response => {
      if (response.ok && io.cache && io.cache.isActive && io.cache.optIn(options)) {
        // Deno's clone() drops synthesized headers: rebuild the copy from the original's metadata
        const body = response.clone().body?.pipeThrough(new TransformStream(), saving);
        const copy = new Response(body, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers
        });
        io.cache.save(options, copy).catch(() => {});
      }
      return response;
    });
    // the pipeline from the cache's level up, with the hand-over as the answer there
    const work = io[RUN_WITH_HAND_OVER](options, answer).then(entry.resolve, error => {
      // the copy to save waits on the same silent answer
      if (error instanceof io.TimedOut) saving.abort(error);
      entry.reject(error);
    });
    // idle() tracks writes that have begun; the save above has not, so register the whole chain
    if (io.cache && typeof io.cache.watch === 'function') io.cache.watch(work);
    return entry.promise;
  };

  return io.track;
};
