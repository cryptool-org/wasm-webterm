# Worker module forwarding: design, incident, and bundle-size trade-offs

This document explains why the `WasmWebTerm` WebWorker does not bundle the
`WasmRunner` module subtree itself, but instead receives it from the main
thread at runtime — how that mechanism is made robust, and what it costs/saves
compared to the alternatives.

## Background: what runs where?

`WasmWebTerm` executes WebAssembly commands in two places:

- **WebWorker** (preferred): commands run off the main thread. Requires
  `SharedArrayBuffer` (for pausing/resuming and stdin), which in turn requires
  a cross-origin-isolated page (`COOP`/`COEP` headers).
- **PromptsFallback** (main thread): the same `WasmRunner` class runs directly
  on the main thread when workers are unavailable. This freezes the terminal
  during command execution but always works.

Because both backends are built from the same `WasmRunner` class, the runner
and its dependency subtree (`@wasmer/wasi`, `buffer`/`process` polyfills,
`js-untar`, `randomfill`, both runnables, …) are **already part of the main
bundle** for the fallback. The worker bundle (compiled by `worker.loader.js`)
therefore marks `WasmRunner` as external: at worker startup, the main thread
collects the runner subtree from its own webpack module registry and prepends
it to the worker source as a blob prelude (`self._modules = {…}`), which
`src/runners/ImportInjectedModules.js` registers in the worker's own registry
before the worker requires the runner.

The result: the runner subtree is shipped to the browser exactly once (inside
the main bundle) instead of twice (main bundle + worker bundle).

## The 2026-12 incident: a hardcoded `r` broke the collection

Until v0.0.14, the runtime collection walked the module registry by parsing
each factory's source with a hardcoded regex (`/\br\((\d+)\)/g`), assuming the
minified webpack-require parameter inside factories is named `r`. That holds
for our own dist bundle, and for unminified dev builds.

It broke downstream: cryptool.org pins this package via `github:` and
re-minifies it inside its Next.js 16.5 chunks. With
`experimental.turbopackMinifyBeforeChunking` enabled (default in Next.js
16.5), factories were re-mangled to `377(a,b,c){…c(327),c(665)…}` — the regex
no longer matched, and the walk collected only the `WasmRunner` module itself
instead of all 19 dependencies. The worker then crashed on its first
`__webpack_require__` (`e[r] is not a function`). (Early blob captures that
seemed to show "3 of 21 modules" had also counted the two factories of the
worker bundle's own runtime — only the seed module actually made it into the
prelude.)

Two masking effects let this survive review:

1. **Isolation**: without `COOP`/`COEP` headers there is no
   `SharedArrayBuffer`, so the constructor already picks the PromptsFallback
   path — which works. Production sets the isolation headers, so only
   production takes the worker path.
2. **Dev builds**: `next dev` does not minify, so the regex matched and the
   worker booted fine in development.

Worst of all, a broken-but-collected module set shipped silently: the crash
happened *inside the worker*, which nothing caught — the terminal just stayed
empty.

## The fix: manifest first, scan second, handshake third

1. **Build-time manifest (primary)**: `WasmRunnerManifestPlugin.js` walks the
   webpack module graph at build time, starting at `WasmRunner`, and injects
   the exact module-ID list into the emitted bundle (replacing the
   `["__WASM_RUNNER_MODULE_IDS__"]` placeholder array in
   `src/RunnerModuleCollector.js` with the actual IDs).
   At runtime the main thread simply copies those factories from its module
   registry — no source parsing at all. Minifiers never touch object keys or
   string literals, so the IDs (and the placeholder replacement) survive any
   downstream re-minification. Should the placeholder ever be left in place,
   its ID simply fails the registry lookup and the runtime scan takes over.
   The plugin runs at the `PROCESS_ASSETS_STAGE_OPTIMIZE_SIZE` stage, before
   the source-map dev tool, so the emitted `.map` stays correct.
2. **Runtime scan (fallback)**: if the manifest does not match the module
   registry (e.g. a consumer transformed the bundle internals), the
   collection (in `src/RunnerModuleCollector.js`) falls back to a registry
   walk that derives the webpack-require parameter name *from each factory's
   signature* instead of hardcoding `r`, so renamed
   parameters (`c`, `Zqq`, …) are matched correctly. In our own un-re-minified
   dist the old hardcoded regex collected the same 19 modules as the manifest;
   the scan preserves that behaviour while being immune to renames.
3. **Boot handshake (safety net)**: any collection error now degrades
   gracefully. The worker is considered booted once comlink's constructor call
   resolves; a crash (`Worker.onerror`) or a 10 s timeout falls back to
   PromptsFallback with a loud `console.error`. A future silent breakage can
   no longer leave a dead terminal — at worst it logs and runs commands on the
   main thread.
4. **Plain-string worker include**: the prebuilt worker source is inlined as
   a plain JS string instead of a gzip + base64 data URL. The plain source
   compresses inside the final bundle's gzip/brotli stream, while base64 is
   near-incompressible — so this is smaller *after* transport compression
   and needs no runtime decompression step (see the measurements below).

## Webpack >= 5.110: runtime-helper coupling and its fix

Webpack 5.109 extended module concatenation to CommonJS modules, and 5.110
changed how concatenated modules that cannot be merged into their importer's
scope are emitted: wrapped in lazy `__webpack_require__.cw` accessors.
5.113 additionally emits value-type export bindings through a new array form
of `__webpack_require__.d`. A bundle's runtime includes such helpers only
when its own module graph needs them.

That broke the forwarding again, in a new way: the forwarded factories now
*call* helpers that the worker bundle's runtime never includes (its own small
module graph does not trigger them), crashing the worker on its first
require (`Getter must be a function: A`). Neither the manifest nor the
runtime scan can detect this — the collected module set is graph-consistent,
only the runtime helpers are missing. This is why the dependency update
temporarily pinned webpack below 5.110.

The fix uses webpack's own mechanism: `worker.loader.js` includes a small
plugin (`ForwardedModulesRuntimeHelpersPlugin`) that forces the runtime
requirements `definePropertyGetters` (including its array form) and
`concatenationWrap` for the worker build, so its runtime always provides the
helpers that forwarded factories may use — regardless of what the worker's
own modules would trigger. With this in place the main bundle keeps all of
webpack's optimizations (CommonJS concatenation folds the former 19-module
subtree into 8 forwarded modules), and the webpack version ceiling is lifted.

Re-measured under webpack 5.114.5 with full optimizations: dist 339 KiB
raw / 101 KiB gzipped / 78 KiB brotli, runtime prelude 245 KiB for the 8
concatenated modules. Size decomposition (all on identical sources):

- the two forced runtime helpers cost ~0.7 KiB of emitted code (~0.2 KiB
  raw / ~0.1 KiB gzipped in the dist) — the only size effect of this fix;
  the emission style itself (concatenation, array-form `.d`) is neutral,
  concatenation even saves ~0.7 KiB gzipped;
- the remaining growth vs the webpack 5.107 numbers above (~17 KiB raw /
  ~2.8 KiB gzipped) is *not* tree-shaking or emission: webpack emits
  byte-identical module code in both versions (verified with `minimize:
  false`, the raw outputs differ by ~2 KiB). it comes from the default
  minifier swap: webpack 5.107 minimized with terser (configured with
  `compress: { passes: 2 }`), whose multi-pass dead-code elimination
  removes ~19 KiB of unused internals from the `@wasmer/wasi` CommonJS
  wrapper; webpack 5.108+ ships its own minifier that keeps them. an
  explicit `terser-webpack-plugin` with `compress: { passes: 2 }` recovers
  the elimination (320.7 KiB raw / 96.5 KiB gzipped). switching the JS
  minimizer to swc via the built-in `MinimizerPlugin.swcMinify` (no extra
  dependency, `@swc/core` is already in use) beats both: 316.4 KiB raw /
  95.8 KiB gzipped / 74.7 KiB brotli, the same dead-code elimination, and
  roughly 60x faster full builds than the default minimizer (~1.1 s vs
  ~70 s; ~2.9 s for the explicit two-pass terser). it is what this package
  uses now. the deterministic
  module IDs also reshuffle between webpack versions (the forwarding is
  unaffected: the manifest is self-consistent per build).

## Bundle-size measurements (2026-12, webpack 5.107 / swc)

The first comparison was taken while the worker was still included via a
gzip + base64 data URL (the former include mechanism). For the numbers of
the now-adopted plain-string include, see the variants table in the
[baselines section](#baselines-without-the-forwarding-measured-2026-12-30)
below.

Measured on the same tree/toolchain; "transfer" = what a browser downloads with
typical server compression. The runner subtree (19 modules) is 222 KiB raw /
66.5 KiB gzipped as a runtime prelude.

| Variant                                            | raw     | gzip   | brotli |
| -------------------------------------------------- | ------- | ------ | ------ |
| **A. Forwarding (former gzip data-URL include)**   | 317 KiB | 98 KiB | 76 KiB |
| B. Self-contained worker, embedded                 | 405 KiB | 166 KiB| 142 KiB|
| C. Self-contained worker as separate file (main + worker, gzipped transfer total) | — | 163 KiB | — |
| D. Forwarding, worker as separate file (transfer total) | — | 97 KiB | — |

Notes:

- **A vs B** (the hack's saving, both embedded): the worker bundle grows from
  7.1 KiB to 228.9 KiB raw; embedded as a base64 data URL it grows from 3.9
  KiB to 91.4 KiB. Net saving of the hack: **~88 KiB raw / ~68 KiB gzipped /
  ~66 KiB brotli** per page load. The old code comment ("saves about 90 KiB")
  was accurate for raw bytes but overstated the transfer saving.
- **C**: splitting the self-contained worker into its own file does not help:
  the subtree is still shipped twice (main bundle needs it for the fallback),
  and the second request adds latency. Under cross-origin isolation the worker
  file would also need `Cross-Origin-Resource-Policy` headers.
- **D**: a separate worker file *while keeping the forwarding hack* is
  transfer-neutral (~97 vs 98 KiB) and would allow the worker file to be cached
  independently — but adds a request, a deploy-time dependency on serving the
  file, and `CORP`/COI header requirements, for a file that is only 2.9 KiB
  gzipped. Not worth the operational fragility.
- **Shared chunk + `importScripts`**: a chunk containing the runner subtree
  could be loaded by both the main bundle and the worker. Transfer would be
  roughly the same as A (the subtree ships once either way), but it requires a
  custom webpack runtime for the worker, an extra request, careful
  `importScripts`/COI handling, and gives up the "no separate file, no
  cross-origin problems" property of the current blob approach. The runtime
  prelude effectively *is* that shared chunk — built lazily from bytes that
  were already downloaded.

**Conclusion**: the build-time manifest (fix step 1) keeps the saving of
the forwarding intact (measured with the now-adopted plain-string include:
~220 KiB raw / ~65 KiB gzipped vs the self-contained baseline), adds ~300
bytes of code, and is robust against consumer re-minification — it is the
sweet spot. The boot handshake converts any future collection bug from
"empty terminal in production" into a logged, degraded-but-working terminal.

### Baselines without the forwarding (measured 2026-12-30)

To quantify what the forwarding facility actually saves, two baseline
variants were built temporarily with the facility removed entirely (the
worker bundles the full runner subtree; no manifest, no collector, no
prelude, no `ImportInjectedModules`), verified working in the isolated
worker path:

- **B1**: worker included via the gzip + base64 data URL (the former
  include mechanism)
- **B2**: worker included as a plain JS string (no compression)

| Variant                            | raw      | gzip   | brotli q11 | brotli q5 (CDN-like) |
| ---------------------------------- | -------- | ------ | ---------- | -------------------- |
| A. forwarding, gzip data URL       | 317 KiB  | 98 KiB | 76.4 KiB   | 85.9 KiB             |
| **A2. forwarding, plain string (current)** | 320 KiB | 97 KiB | 74.6 KiB | 84.0 KiB      |
| B1. self-contained, gzip data URL  | 403 KiB  | 164 KiB| 141.6 KiB  | 150.6 KiB            |
| B2. self-contained, plain string   | 541 KiB  | 162 KiB| 76.9 KiB   | 87.8 KiB             |

Three findings matter:

1. **The transfer saving depends on the transport compression.** Under gzip,
   the forwarding saves ~64–66 KiB (the 32 KiB gzip window cannot reference
   the first copy of the duplicated subtree ~230 KiB earlier). Under brotli
   — whose large window can — the plain-string baseline is only ~0.5–2 KiB
   larger than the forwarding build. On a brotli-enabled site the entire
   facility saves almost nothing over the naive inline-string approach.
2. **The gzip+base64 data URL include is dominated by the plain string in
   every variant.** The base64 payload barely compresses, so B1 pays the
   full duplication cost under every compressor. B2's plain string compresses
   as well as (gzip) or far better than (brotli) B1, at the price of +224 KiB
   raw (parse/memory, not transfer).
3. **Even with forwarding kept, the plain-string include beats the
   compressed one** (A2 vs A): +3.0 KiB raw, but −1.4 KiB gzipped and
   −1.8 KiB brotli. The 7.1 KiB worker source compresses to ~2.4 KiB inside
   the bundle's gzip stream, while the 3.9 KiB base64 data URL is
   near-incompressible. The `CompressionStream`/`DecompressionStream`
   machinery for the worker include is therefore a transfer *pessimization*
   in every measured scenario — it only reduces the raw file size, and
   costs a runtime decompression step (plus its pako fallback path). This
   is why the plain-string include (A2) is now used by this package.

So the forwarding keeps its value for raw size (memory, parse/compile
time, ~220 KiB) and for gzip-only hosting (~65 KiB transfer); the boot
handshake and the manifest-based collection remain worthwhile regardless. If downstream hosting ever moves to
brotli-only, the simple inline-string baseline (B2) becomes a serious
simplification candidate — it would delete the manifest plugin, the
collector module, the runtime scan and the worker-side injection entirely.

**Where cryptool.org stands today** (checked 2026-12-30): its nginx serves JS
assets with `Content-Encoding: gzip` — and falls back to *identity* (not
even gzip) when a client offers only `br`/`zstd`. Brotli is not enabled, so
the forwarding currently saves its full ~64–66 KiB gzipped transfer on the
production site.

## Cost of the robust collection (old vs new, same toolchain)

Measured by building the pre-fix sources (regex collection, commit
`a38a8aa`) and the fixed sources side by side with the identical webpack/swc
toolchain (while the worker was still included via the former gzip data
URL), and capturing the runtime worker blob of each in headless Chromium
(cross-origin isolated):

|                              | old (regex walk) | new (manifest) | delta   |
| ---------------------------- | ---------------- | -------------- | ------- |
| `dist/wasm-webterm.js` raw   | 315.78 KiB       | 317.06 KiB     | +1314 B |
| … gzipped                    | 97.74 KiB        | 98.27 KiB      | +548 B  |
| … brotli                     | 76.05 KiB        | 76.41 KiB      | +366 B  |
| worker blob at runtime       | 229.03 KiB       | 229.03 KiB     | +2 B    |
| … prelude (19 modules), gzip | 66.62 KiB        | 66.46 KiB      | −168 B  |

Both builds forward the identical set of 19 runner-subtree modules, so the
runtime blob is byte-comparable; the prelude gzips to the same size. The full
cost of the robust collection (manifest array, collector module, scan
fallback and boot handshake) is **~0.5 KiB gzipped** on the shipped bundle —
noise next to the ~65 KiB the forwarding saves, and roughly the price of a
single small module. (With the now-adopted plain-string include the fixed
build even comes out slightly *smaller* than the pre-fix one: 96.8 vs
97.7 KiB gzipped.)
