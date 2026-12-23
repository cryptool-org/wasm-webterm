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
plus two false positives instead of all 19 dependencies. The worker then
crashed on its first `__webpack_require__` (`e[r] is not a function`).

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

## The fix (v0.0.15): manifest first, scan second, handshake third

1. **Build-time manifest (primary)**: `WasmRunnerManifestPlugin.js` walks the
   webpack module graph at build time, starting at `WasmRunner`, and injects
   the exact module-ID list into the emitted bundle (replacing the
   `"__WASM_RUNNER_MODULE_IDS__"` marker literal in `src/WasmWebTerm.js`).
   At runtime the main thread simply copies those factories from its module
   registry — no source parsing at all. Minifiers never touch object keys, so
   the IDs (and the marker replacement) survive any downstream re-minification.
   The plugin runs at the `PROCESS_ASSETS_STAGE_OPTIMIZE_SIZE` stage, before
   the source-map dev tool, so the emitted `.map` stays correct.
2. **Runtime scan (fallback)**: if the manifest does not match the module
   registry (e.g. a consumer transformed the bundle internals), the collection
   falls back to a registry walk that derives the webpack-require parameter
   name *from each factory's signature* instead of hardcoding `r`, so renamed
   parameters (`c`, `Zqq`, …) are matched correctly. This also fixed two
   long-standing false positives of the old regex (modules `46`/`435` were
   forwarded although they are not part of the subtree).
3. **Boot handshake (safety net)**: any collection error now degrades
   gracefully. The worker is considered booted once comlink's constructor call
   resolves; a crash (`Worker.onerror`) or a 10 s timeout falls back to
   PromptsFallback with a loud `console.error`. A future silent breakage can
   no longer leave a dead terminal — at worst it logs and runs commands on the
   main thread.

## Bundle-size measurements (2026-12, webpack 5.107 / swc, v0.0.15 tree)

Measured on the same tree/toolchain; "transfer" = what a browser downloads with
typical server compression. The runner subtree (19 modules) is 222 KiB raw /
66.5 KiB gzipped as a runtime prelude.

| Variant                                            | raw     | gzip   | brotli |
| -------------------------------------------------- | ------- | ------ | ------ |
| **A. Forwarding hack (current)**                   | 317 KiB | 98 KiB | 76 KiB |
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

**Conclusion**: the build-time manifest (fix step 1) keeps the full ~88 KiB
raw / ~68 KiB gzipped saving, adds ~300 bytes of code, and is robust against
consumer re-minification — it is the sweet spot. The boot handshake converts
any future collection bug from "empty terminal in production" into a logged,
degraded-but-working terminal.
