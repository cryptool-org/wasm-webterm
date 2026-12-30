/**
 * Webpack plugin that injects the module IDs of the `WasmRunner` dependency
 * subtree into the final bundle, by replacing the
 * `["__WASM_RUNNER_MODULE_IDS__"]` placeholder array in
 * `src/RunnerModuleCollector.js` with the actual ID array.
 *
 * This lets the main thread forward the exact module set to the WebWorker
 * (see the notes in `src/WasmWebTerm.js` and `src/runners/ImportInjectedModules.js`)
 * without having to parse module factory sources at runtime. Runtime parsing
 * broke when consuming bundlers re-minified this package and renamed the
 * minified webpack-require parameter (see `docs/worker-module-forwarding.md`).
 */

const { Compilation, sources } = require("webpack")

const MARKER = '["__WASM_RUNNER_MODULE_IDS__"]'
const ASSET_NAME = "wasm-webterm.js"
const RUNNER_MODULE_PATH = "runners/WasmRunner.js"

class WasmRunnerManifestPlugin {
  apply(compiler) {
    compiler.hooks.compilation.tap(
      "WasmRunnerManifestPlugin",
      (compilation) => {
        compilation.hooks.processAssets.tap(
          {
            name: "WasmRunnerManifestPlugin",
            // run before the source-map dev tool (PROCESS_ASSETS_STAGE_DEV_TOOL),
            // so the map is generated from the already-replaced source
            stage: Compilation.PROCESS_ASSETS_STAGE_OPTIMIZE_SIZE,
          },
          (assets) => {
            // find the `WasmRunner` module of this compilation
            const runnerModule = [...compilation.modules].find(
              (module) =>
                module.resource && module.resource.endsWith(RUNNER_MODULE_PATH)
            )
            if (runnerModule == undefined)
              throw new Error(
                `WasmRunnerManifestPlugin: cannot find a module for "${RUNNER_MODULE_PATH}"`
              )

            // breadth-first walk over the module graph, starting at `WasmRunner`
            // (this is exactly the module set the worker will need at runtime)
            const moduleIds = []
            const visited = new Set()
            const queue = [runnerModule]
            while (queue.length > 0) {
              const module = queue.shift()
              if (visited.has(module)) continue
              visited.add(module)

              const moduleId = compilation.chunkGraph.getModuleId(module)
              if (moduleId != undefined) moduleIds.push(moduleId)

              for (const connection of compilation.moduleGraph.getOutgoingConnections(
                module
              )) {
                if (connection.module && !visited.has(connection.module))
                  queue.push(connection.module)
              }
            }
            moduleIds.sort((a, b) => a - b)

            // replace the marker literal in the emitted bundle
            const asset = assets[ASSET_NAME]
            if (asset == undefined)
              throw new Error(
                `WasmRunnerManifestPlugin: asset "${ASSET_NAME}" not found`
              )
            const source = asset.source()
            const markerPosition = source.indexOf(MARKER)
            if (markerPosition < 0)
              throw new Error(
                `WasmRunnerManifestPlugin: marker ${MARKER} not found in "${ASSET_NAME}"`
              )
            const replaced = new sources.ReplaceSource(asset)
            replaced.replace(
              markerPosition,
              markerPosition + MARKER.length - 1,
              // the plain ID array replaces the whole placeholder expression
              // (including its `JSON.parse` call)
              JSON.stringify(moduleIds)
            )
            assets[ASSET_NAME] = replaced

            console.log(
              `WasmRunnerManifestPlugin: injected runner subtree manifest ` +
                `of ${moduleIds.length} modules: ${moduleIds.join(", ")}`
            )
          }
        )
      }
    )
  }
}

module.exports = WasmRunnerManifestPlugin
