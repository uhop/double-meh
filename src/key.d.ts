import type {Options, PreparedRequest, Target} from './types.js';

export declare function buildUrl(options: Options): string;
export declare function canonicalUrl(rawUrl: string): string;
/** Resolves against the page URL; unchanged when there is no base. No canonicalization. */
export declare function absoluteUrl(rawUrl: string): string;
export declare function requestKey(
  method: string,
  url: string,
  accept?: string | null,
  body?: string | null
): string;
/** Methods whose responses may be shared: safe and idempotent. */
export declare const safeMethods: Record<string, 1>;
/** The `Content-Type` of a bundle's envelope; `double-meh/services/bundle.js` exports it as `REQUEST_MIME`. */
export declare const BUNDLE_REQUEST_MIME: string;
/** Whether a request is a bundle's envelope. */
export declare function isBundle(request: PreparedRequest): boolean;
/** Whether a request writes: any method but `GET`, `HEAD`, `OPTIONS`, and `QUERY`, and no bundle's envelope, which carries only reads. */
export declare function isWrite(request: PreparedRequest): boolean;
/** The body's contribution to the key: `variant`, or a hash of a safe method's stable data and the `Content-Type` the caller names. */
export declare function bodyKeyOf(options: Options): string | undefined;
export declare function acceptOf(options: Options): string | undefined;
/** Reduces a target to keyable options. A `Request` contributes only method, URL and `Accept`. */
export declare function normalizeTarget(target: Target): Options;
