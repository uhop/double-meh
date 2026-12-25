# AGENTS.md — double-meh

> `double-meh` — a modern, fetch-native HTTP I/O library for browsers and CLIs: caching, request
> dedup, retry, streaming, SSE, and transparent request bundling on one `fetch()` pipeline. Zero
> runtime dependencies.

For project structure, module dependencies, and the architecture overview see [ARCHITECTURE.md](./ARCHITECTURE.md).
For detailed usage docs and API references see the [wiki](https://github.com/uhop/double-meh/wiki).

## Setup

This project uses a git submodule for the wiki:

```bash
git clone --recursive https://github.com/uhop/double-meh.git
cd double-meh
npm install
```

## Commands

- **Install:** `npm install`
- **Test:** `npm test` (runs `tape6 --flags FO`)
- **Test (Bun):** `npm run test:bun`
- **Test (Deno):** `npm run test:deno`
- **Test (sequential):** `npm run test:seq` (also `test:seq:bun`, `test:seq:deno`). These run every file in one process, so state a file leaves on the shared `io` reaches the files after it; a test removes only the entries it added (the suite-hygiene test refuses emptying a registry). One known failure, not ours: `test:seq:deno` fails `channel: a connected SW is the fan-out hub` with `TypeError: expected i32` from Deno's own `BroadcastChannel.postMessage` once any CommonJS file has loaded earlier in the process (`tests/cli/test-cjs.cjs`, or one that only requires `tape-six`; Deno 2.9.8, checked 2026-11-29). `test:deno` isolates files and passes. Leave it.
- **Test (single file):** `node tests/test-<name>.js`
- **Test (browser, Chromium via Playwright):** `npm run test:browser`; `npm run test:browser:h2` adds HTTP/2 (enables the duplex upload-streaming suite)
- **Test (Chromium, Firefox, and WebKit):** `npm run test:browser:all`. Run it before a work stop whenever `src/` changed: the engines fail a read in different ways, and Chromium alone hides it. It needs `npx playwright install firefox webkit` once per machine.
- **Install the browser it needs:** `npm run browser:install` (once per machine). Nothing downloads at install time: `.npmrc` sets `ignore-scripts=true`, which blocks `tape-six-playwright`'s postinstall on every npm version. Do not swap it for `package.json`'s `allowScripts` — that field needs npm 11.16+, so the npm 10.9 that Node 22 bundles ignores it silently and the postinstall runs anyway.
- **TypeScript check (`.d.ts` contracts):** `npm run ts-check`
- **JS implementation check (`checkJs` over `src/`):** `npm run js-check`
- **TypeScript tests:** `npm run ts-test` (also `ts-test:bun`, `ts-test:deno`)
- **Lint:** `npm run lint` (Prettier check)
- **Lint fix:** `npm run lint:fix` (Prettier write)
- **Wiki search index:** `npm run wiki:index` — regenerates `wiki/search-index.json` from the
  `wiki/` submodule. It is a generated artifact tracked beside the pages, so run it after any
  wiki edit and before the wiki commit, the same way lint runs before a source commit. Skip it
  and the index silently describes the previous version of every page you changed.

## Project structure

```
double-meh/
├── package.json          # Package config; "tape6" section configures test discovery
├── src/                  # Source code (plain ESM, no build step)
│   ├── index.js          # Main entry: assembles the default instance
│   ├── io.js             # Core pipeline + createIO() factory
│   ├── envelope.js       # Envelope + errors (IOError/FailedIO/TimedOut/BadStatus)
│   ├── key.js            # URL building + canonical request identity
│   ├── limits.js         # Time limits on one attempt
│   ├── helpers.js        # io.update(), io.paginate(), io.getByIds(), io.job()
│   ├── encoders.js       # compress option: gzip/deflate; encoders/ holds opt-in br/zstd (node:zlib)
│   ├── records.js        # io.records (JSONL / json-seq) + the shared lines() splitter
│   ├── sse.js            # Reconnecting SSE client (io.sse), built on records.js
│   ├── code-forward.js   # __doubleMeh prelude protocol
│   ├── sw.js             # Opt-in page half of the SW contract (io:hello, 'sw' transport, invalidation channel)
│   ├── services/         # track, cache, retry, mock, bundle; activity.js is opt-in
│   ├── storage/          # cache backends: memory, fs, sqlite, cache-api, indexed-db, web-storage, opfs; auto.js is the default ladder
│   └── transports/       # fetch
├── tests/                # Universal test files; cli/ = runtime-only, web/ = browser-only, server/ = wire fixtures
├── dev-docs/             # Internal developer documentation (design.md)
├── wiki/                 # GitHub wiki documentation (git submodule)
└── .github/              # CI workflows, Dependabot config
```

## Code style

- **ESM** throughout (`"type": "module"` in package.json). Use `import`/`export` in all files.
- **No transpilation** — code runs directly.
- **Prettier** for formatting (see `.prettierrc`): 100 char width, single quotes, no bracket spacing, no trailing commas, arrow parens "avoid".
- 2-space indentation.
- Semicolons are enforced by Prettier (default `semi: true`).
- **No JSDoc in `.js` files** — each module's `.d.ts` sidecar is the sole source of truth for types and docs, and every `src/*.js` carries `// @ts-self-types="./<file>.d.ts"` at the top. Inline `/** @type {...} */` casts needed by `js-check` are tooling, not docs, and are fine.
- **Comments are short _why_-markers only** — a non-trivial decision or constraint, an algorithm reference, or a footgun/ordering caveat backed by a real reason. Never narrate _what_ the code does; longer explanations go to `dev-docs/` or the wiki.
- **Nullish guards:** loose `x != null` when both nullish states mean "absent" (it is exactly `!== null && !== undefined`, and TypeScript narrows on it); strict `x !== null` **only** where `null` and `undefined` differ in meaning — the sole cases are `cache.js`'s three-state `vary`. When a `typeof x === 'object'` conjunct already excludes the falsy scalars, drop to truthiness and fold the parent guard into optional chaining (`page?.links && typeof page.links === 'object'`) — but not in a predicate's **return** position, where the truthy form returns `0`/`''`/`NaN` instead of `false`.
- The npm package name is `double-meh`.

## Critical rules

- **Zero runtime dependencies.** Never add packages to `dependencies`. Only `devDependencies` are allowed.
- **Do not modify or delete test expectations** without understanding why they changed.
- **Keep `.js` and `.d.ts` files in sync** for all modules under `src/`.
- **Match bundle content types by essence, never `startsWith`** — `…bundle+json` is a string prefix
  of `…bundle+jsonl`, so a prefix test accepts a streamed body as a buffered one. Both repos carry a
  regression test.
- **Bundle wire-format fidelity**: part shapes and framing are a two-repo contract with
  `double-meh-bundler` (`src/index.js` there) and `dev-docs/design.md`; the format is versioned
  (`v`), and a framing-only change keeps `v` and discriminates by content type.

<!-- TODO: Add project-specific critical rules as the codebase develops -->

## Architecture

One pipeline: `verb sugar → prepare → request inspectors → track (run-level GET dedup) → services
onion (cache → retry → mock) → transport → decode → envelope → response inspectors`. The method
declares the return shape (`io.get` → data, `io.full.get` → envelope, `io.stream.*` →
stream/duplex); options tune behavior, never shape. Cache and track are on by default for plain
GETs and QUERYs (opt out per request or via `theDefault`). The default export is one shared configured
instance; `io.create()` makes an isolated one. Details: [ARCHITECTURE.md](./ARCHITECTURE.md) and
[dev-docs/design.md](./dev-docs/design.md).

## Writing tests

```js
import test from 'tape-six';

test('example', async t => {
  // TODO: Replace with actual test pattern once modules are added
  t.ok(true, 'placeholder');
});
```

- Test files use `tape-six`. Extensions are plain — `.js` for runtime tests, `.ts` for TypeScript
  typing tests. Reach for a module-specific extension only when the file has to contradict the
  package: this is a `type: module` package, so the CJS consumption test is `tests/cli/test-cjs.cjs`.
- Test file naming convention: `test-*.*js` and `test-*.*ts`.
- Tests are configured in `package.json` under the `"tape6"` section.
- Test files should be directly executable: `node tests/test-foo.js`.

## Key conventions

- Do not add dependencies unless absolutely necessary — the library is intentionally zero-dependency.
- Wiki documentation lives in the `wiki/` submodule.
- The library supports both CommonJS (`require`) and ESM (`import`) consumers.
