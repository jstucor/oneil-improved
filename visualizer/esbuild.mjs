/** Bundles the extension host code into out/extension.js. */
import * as esbuild from "esbuild"

const production = process.argv.includes("--production")

await esbuild.build({
    entryPoints: ["src/extension/extension.ts"],
    bundle: true,
    outfile: "out/extension.js",
    external: ["vscode"],
    format: "cjs",
    platform: "node",
    sourcemap: !production,
    minify: production,
    logLevel: "info",
})
