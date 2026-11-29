// @ts-self-types="./index.d.ts"
import io, {createIO} from './io.js';
import {fetchTransport} from './transports/fetch.js';
import {installTrack} from './services/track.js';
import {installCache} from './services/cache.js';
import {installRetry} from './services/retry.js';
import {installMock} from './services/mock.js';
import {installBundle} from './services/bundle.js';
import {installEncoders} from './encoders.js';
import {installHelpers} from './helpers.js';
import {installRecords} from './records.js';
import {installSse} from './sse.js';
import {installCodeForward} from './code-forward.js';

const assemble = instance => {
  instance.registerTransport('fetch', fetchTransport);
  instance.defaultTransport = fetchTransport;
  installTrack(instance);
  instance.track.attach();
  installCache(instance);
  instance.cache.attach();
  installRetry(instance);
  instance.retry.attach();
  installMock(instance);
  installBundle(instance);
  instance.bundle.attach(); // inert until io.bundle.url / a registered bundler + opt-in
  installEncoders(instance);
  installHelpers(instance);
  installRecords(instance);
  installSse(instance);
  instance.create = () => assemble(createIO());
  return instance;
};

assemble(io);
installCodeForward(io);

export default io;
export {io};
export {createIO};
export const create = io.create;
export const get = io.get;
export const head = io.head;
export const post = io.post;
export const put = io.put;
export const patch = io.patch;
export const del = io.del;
export const remove = io.remove;
export const options = io.options;
export const full = io.full;
export const adopt = io.adopt;
export const track = io.track;
export const cache = io.cache;
export const retry = io.retry;
export const mock = io.mock;
export const bundle = io.bundle;
export const update = io.update;
export const paginate = io.paginate;
export const getByIds = io.getByIds;
export const job = io.job;
export const encoders = io.encoders;
export const stream = io.stream;
export const records = io.records;
export const sse = io.sse;
export {installCodeForward} from './code-forward.js';
export {IOError, FailedIO, BadStatus, TimedOut, CacheFull, isAbort} from './envelope.js';
