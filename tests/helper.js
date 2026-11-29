import io from '../src/index.js';
import {memoryStorage} from '../src/storage/memory.js';

// The default is a persistent, origin-scoped store shared by every instance in the page, which is
// what makes it survive a navigation and what makes it useless for a test suite: entries outlive
// a reset, and a second instance writes into the same store. Pin the suite to memory; the default
// ladder is covered on its own in test-storage-auto.js.
io.cache.storage = memoryStorage();

// Import the singleton from here, never straight from ../src/index.js: the pin above is what
// keeps one test file's entries out of another's, and a file that bypasses it gets the default
// origin-scoped store instead. That bites only where the runner puts files in separate workers,
// so it can pass in one browser and fail in the next.
export {io};

/**
 * A second instance with a cache of its own. The default store is origin-scoped and shared by
 * every instance in the page, which is what lets it survive a navigation and what makes a bare
 * io.create() start warm in a test: entries another test left behind answer its requests before
 * any transport is reached. Use this wherever a test asserts that a request was made.
 */
export const isolated = () => {
  const dm = io.create();
  dm.cache.storage = memoryStorage();
  return dm;
};

export const json = (data, init = {}) =>
  new Response(data === undefined ? null : JSON.stringify(data), {
    status: init.status || 200,
    statusText: init.statusText || 'OK',
    headers: {'content-type': 'application/json', ...(init.headers || {})}
  });

const ANY = () => true;

// a catch-all mock, not a transport override: the full pipeline stays engaged
export const serve = handler => io.mock(ANY, handler);

// awaitable, and drains before clearing: unclaimed bundle parts are adopt-seeded fire-and-forget,
// so a clear that skips io.cache.idle() can be overtaken by an in-flight write and leak the entry
// into the next test — invisible on the synchronous memory default, real on the browser Cache API
export const reset = async () => {
  io.mock.clear();
  await io.cache.idle();
  await io.cache.clear();
};

/**
 * Polls `probe` until it returns something truthy, for at most `ms` of wall time, and returns
 * its last answer. For a side effect that waits on I/O (a Cache API write): a count of ticks is
 * no bound there, since load stretches the I/O and leaves the ticks as fast as ever.
 */
export const until = async (probe, ms = 2000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value || Date.now() >= end) return value;
    await new Promise(resolve => setTimeout(resolve, 1));
  }
};
