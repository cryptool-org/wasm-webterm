/**
 * Webpack loader to prebundle WasmWorker.
 * This eliminates the need of a separate webworker js file.
 */

const path = require("path")
const webpack = require("webpack")
const memfs = require("memfs")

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
