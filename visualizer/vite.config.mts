import { resolve } from "path"
import { defineConfig } from "vite"
import react from "@vitejs/plugin-react"

// Builds the webview into out/webview with fixed file names, which the panel
// HTML references directly.
export default defineConfig({
    plugins: [react()],
    base: "./",
    build: {
        outDir: resolve(import.meta.dirname, "out/webview"),
        emptyOutDir: true,
        chunkSizeWarningLimit: 4000,
        rollupOptions: {
            input: resolve(import.meta.dirname, "index.html"),
            output: {
                entryFileNames: "index.js",
                chunkFileNames: "[name].js",
                assetFileNames: (info) => (info.name?.endsWith(".css") ? "index.css" : "[name].[ext]"),
            },
        },
    },
})
