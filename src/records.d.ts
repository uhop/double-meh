import type {IO} from './types.js';

export declare function lines(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal
): AsyncIterableIterator<string>;

export declare function installRecords(io: IO): IO;
