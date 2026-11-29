import type {IO, Bundle} from '../types.js';

export declare const REQUEST_MIME: string;
export declare const BUNDLE_MIME: string;
export declare const BUNDLE_JSONL_MIME: string;

/**
 * Installs the bundle service: batches eligible GETs, and QUERYs with their bodies, into one PUT to
 * a bundler endpoint (wire format v1, see the design record) and unbundles bundle-typed responses
 * from any endpoint. A QUERY part that a bundler refuses with a synthetic 405 is sent on its own.
 */
export declare function installBundle(io: IO): Bundle;
