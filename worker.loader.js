/**
 * Webpack loader to prebundle WasmWorker.
 * This eliminates the need of a separate webworker js file.
 */

const path = require("path")
const webpack = require("webpack")
const memfs = require("memfs")
const RuntimeGlobals = require("webpack/lib/runtime/RuntimeGlobals")

/**
 * The worker bundle's runtime only includes the helpers that its own module
 * graph requires. The factories forwarded from the main bundle (see
 * src/WasmWebTerm.js and docs/worker-module-forwarding.md) may use helpers
 * that the worker's own modules never trigger: `__webpack_require__.cw` for
 * concatenated modules (webpack >= 5.110) and the array form of
 * `__webpack_require__.d` for value export bindings (webpack >= 5.113).
 * This plugin forces those runtime requirements, so the worker runtime
 * provides them even when its own code would not.
 */
class ForwardedModulesRuntimeHelpersPlugin {
  apply(compiler) {
    compiler.hooks.compilation.tap(
      "ForwardedModulesRuntimeHelpersPlugin",
      (compilation) => {
        compilation.hooks.additionalTreeRuntimeRequirements.tap(
          "ForwardedModulesRuntimeHelpersPlugin",
          (_runtime, requirements) => {
            requirements.add(RuntimeGlobals.definePropertyGetters)
            requirements.add(RuntimeGlobals.definePropertyGettersFromArray)
            requirements.add(RuntimeGlobals.concatenationWrap)
          }
        )
      }
    )
  }
}

module.exports = function (source) {
  const inputFilename = "./src/runners/WasmWorker.js"
  const outputFilename = "worker.compiled.js"

  // create webpack compiler
  let compiler = webpack({
    entry: inputFilename,
    output: {
      path: "/",
      filename: outputFilename,
      library: { type: "umd", name: "[name]" },
    },
    target: ["web", "es2015"],
    optimization: {
      moduleIds: "deterministic", // share deterministic ids with the main bundle
    },
    externals: {
      // HACK: Do not bundle the `WasmRunner` module and its dependencies again.
      //       Instead let the main thread forward them from its bundle when
      //       instantiating the worker (see src/WasmWebTerm.js and
      //       docs/worker-module-forwarding.md).
      "./WasmRunner": "global WasmRunner",
    },
    plugins: [
      new webpack.ProvidePlugin({
        Buffer: ["buffer", "Buffer"],
        process: "process/browser",
      }),
      // provide the webpack runtime helpers that factories forwarded from the
      // main bundle may use (see the class comment above)
      new ForwardedModulesRuntimeHelpersPlugin(),
    ],
    module: {
      rules: [
        {
          test: /\.m?js$/,
          include: [__dirname + "/src"],
          exclude: /\bnode_modules\b/,
          use: [
            {
              loader: "swc-loader",
              options: { minify: true, jsc: { target: "es2015" } },
            },
          ],
        },
      ],
    },
  })

  // make compiler use memfs as *output* file system
  compiler.outputFileSystem = memfs.createFsFromVolume(new memfs.Volume())
  compiler.outputFileSystem.join = path.join.bind(path)

  return new Promise((resolve, reject) => {
    // compile webworker
    compiler.run((error, stats) => {
      // exit on errors
      if (error != null) reject(error)
      if (stats?.hasErrors()) reject(stats.compilation.errors)

      // read compiled bundle from file system and resolve
      try {
        const compiled = compiler.outputFileSystem.readFileSync(
          "/" + outputFilename,
          "utf-8"
        )
        console.log(
          "Worker size:",
          Math.ceil((compiled.length / 1024) * 10) / 10,
          "KiB (plain string include)"
        )
        // resolve the plain source; webpack's `asset/source` takes care of
        // escaping it into a JS string constant when inlining. note: this
        // transfers better than a gzip+base64 data URL, since the plain
        // source compresses inside the final bundle's gzip/brotli stream
        // while base64 is near-incompressible (see
        // docs/worker-module-forwarding.md)
        resolve(compiled)
      } catch (e) {
        console.error("Errors while compiling with worker.loader.js:", e)
      }
    })
  })
}
