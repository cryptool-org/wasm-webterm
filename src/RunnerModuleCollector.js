// Collects the `WasmRunner` module and its dependency subtree from this
// bundle's webpack module registry, to forward them to the worker (see the
// HACK notes in WasmWebTerm.js and docs/worker-module-forwarding.md).

// module IDs of the `WasmRunner` dependency subtree, injected at build time:
// the `WasmRunnerManifestPlugin` (see webpack.config.js) replaces the
// placeholder entry below with the actual IDs when emitting the final bundle.
// note: the marker has to be a string literal - comments would already be
// stripped by the per-module minification before the plugin runs. and if the
// placeholder is ever left in place (e.g. building the sources with a config
// that lacks the plugin), its ID simply fails the registry lookup below and
// the runtime dependency scan takes over
const buildTimeRunnerModuleIds = ["__WASM_RUNNER_MODULE_IDS__"]

// get the name of the webpack-require parameter of a module factory. webpack
// calls factories as `factory(module, exports, __webpack_require__)`, but
// consuming bundlers may re-minify this package and rename the parameter, so
// the (former) hardcoded name `r` must not be relied upon anymore
function factoryRequireParameter(factory) {
  const parameterList = factory
    .toString()
    .match(/^(?:async\s+)?(?:function\s*[\w$]*\s*)?[\w$]*\s*\(([^)]*)\)/)
  if (parameterList == null) return undefined
  const names = parameterList[1].split(",").map((name) => name.trim())
  return names.length > 2 ? names[2] : undefined
}

// collect the `WasmRunner` module and its dependency subtree from this
// bundle's webpack module registry (`runnerModuleId` = webpack module ID of
// the `WasmRunner` module, used as the seed of the runtime scan)
export function collectRunnerModules(runnerModuleId) {
  // preferred: the build-time manifest of module IDs. exact and immune to
  // minifier changes, as long as this bundle's internals stay intact
  if (Array.isArray(buildTimeRunnerModuleIds)) {
    const collected = {}
    let complete = buildTimeRunnerModuleIds.length > 0
    for (const id of buildTimeRunnerModuleIds) {
      if (__webpack_modules__[id] == undefined) complete = false
      else collected[id] = __webpack_modules__[id]
    }
    if (complete) return collected
    console.warn(
      "Build-time manifest of the `WasmRunner` subtree does not match this " +
        "bundle's module registry -> trying a runtime dependency scan"
    )
  }

  // fallback: walk the module registry by scanning each factory for calls of
  // its webpack-require parameter (deriving the parameter name dynamically,
  // see `factoryRequireParameter`)
  const scanned = {}
  const queue = [runnerModuleId] // start with the `WasmRunner` module
  while (queue.length > 0) {
    const id = queue.shift()
    if (scanned[id] != undefined) continue

    const moduleFactory = __webpack_modules__[id]
    if (moduleFactory == undefined) continue
    scanned[id] = moduleFactory

    const requireParameter = factoryRequireParameter(moduleFactory)
    if (requireParameter == undefined) continue
    const requirePattern = new RegExp(
      "\\b" + requireParameter + "\\s*\\(\\s*(\\d+)\\s*\\)",
      "g"
    )
    for (const match of moduleFactory.toString().matchAll(requirePattern))
      queue.push(match[1])
  }

  console.warn(
    "Runtime dependency scan collected " +
      Object.keys(scanned).length +
      " modules for the worker" +
      (Array.isArray(buildTimeRunnerModuleIds)
        ? " (build-time manifest expected " +
          buildTimeRunnerModuleIds.length +
          ")"
        : "")
  )
  return scanned
}
