import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { readFile } from "node:fs/promises";
import { pixivReadingNotices, readingAssetName } from "./tools/pixiv-reading-assets.ts";

const runtimeProcess = (globalThis as typeof globalThis & {
  process?: { env?: Record<string, string | undefined> };
}).process;
const environment = runtimeProcess?.env ?? {};
const host = environment.TAURI_DEV_HOST;

export default defineConfig({
  plugins: [react(), pixivReadingNotices(), {
    name: "isolated-original-player-assets",
    configureServer(server) {
      // Only this directory's public assets are readable by the opaque player frame.
      server.middlewares.use((request, response, next) => {
        const path = request.url?.split("?")[0] ?? "";
        // Native /part/<index> URLs have no extension; serve only the two
        // generated UI fixtures as media instead of transforming them as JS.
        if (/^\/\.runtime\/progressive-preview\/part\/[01]$/.test(path)) {
          void readFile(new URL("./.runtime/chzzk-original-player/synthetic.mp4", import.meta.url)).then(bytes => {
            response.setHeader("Access-Control-Allow-Origin", "null");
            response.setHeader("Content-Type", "video/mp4"); response.setHeader("Cache-Control", "no-store"); response.setHeader("Accept-Ranges", "bytes");
            const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? "");
            if (range) {
              const start = Number(range[1]), end = Math.min(bytes.length - 1, range[2] ? Number(range[2]) : bytes.length - 1);
              if (start > end) { response.statusCode = 416; response.end(); return; }
              response.statusCode = 206; response.setHeader("Content-Range", `bytes ${start}-${end}/${bytes.length}`);
              response.setHeader("Content-Length", end - start + 1); response.end(bytes.subarray(start, end + 1));
            } else { response.setHeader("Content-Length", bytes.length); response.end(bytes); }
          }).catch(() => { response.statusCode = 404; response.end(); });
          return;
        }
        // One generated, non-user fixture for opaque-frame visual regression.
        // Leave real recordings, source files and all other routes unchanged.
        if (path === "/.runtime/chzzk-original-player/synthetic.mp4" && request.headers.origin === "null") {
          response.setHeader("Access-Control-Allow-Origin", "null");
          return next();
        }
        if (!/^\/original-player\/(?:assets\/)?[a-zA-Z0-9_.-]+\.(html|js|css|png|woff2)$/.test(path)) return next();
        void readFile(new URL(`./public${path}`, import.meta.url)).then(bytes => {
          response.setHeader("Access-Control-Allow-Origin", "*");
          response.setHeader("Content-Type", path.endsWith(".js") ? "text/javascript" : path.endsWith(".css") ? "text/css" : path.endsWith(".png") ? "image/png" : path.endsWith(".woff2") ? "font/woff2" : "text/html");
          response.setHeader("Cache-Control", "no-store"); response.end(bytes);
        }).catch(() => { response.statusCode = 404; response.end(); });
      });
    },
  }],
  clearScreen: false,
  // Native build artifacts contain tool documentation HTML, not app entries.
  // Include the isolated UI previews without scanning src-tauri/target.
  optimizeDeps: {
    entries: ["index.html", "tools/*-preview.html"],
  },
  server: {
    host: host || "127.0.0.1",
    port: Number(environment.ATSUMI_DEV_PORT || 1420),
    strictPort: true,
    // Transform the first screen while WebView2 starts, not after it requests it.
    warmup: { clientFiles: ["./index.html", "./src/main.tsx"] },
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: Number(environment.ATSUMI_DEV_PORT || 1420),
        }
      : undefined,
    watch: {
      // An exclusive Windows lock during a document save can crash fs.watch.
      // Keep frontend sources and shared mobile-library/pc modules live.
      ignored: ["**/src-tauri/**", "**/.runtime/**", "**/docs/**", "**/*.md", "**/mobile-library/android/**"],
    },
  },
  build: {
    assetsInlineLimit: file => file.endsWith(".dat.gz") ? false : undefined,
    rollupOptions: { input: ["index.html", "browser.html"], output: { assetFileNames: readingAssetName } },
    target: "es2021",
    minify: environment.TAURI_DEBUG ? false : "esbuild",
    sourcemap: Boolean(environment.TAURI_DEBUG),
  },
  worker: { format: "es", rollupOptions: { output: { assetFileNames: readingAssetName } } },
  test: {
    // Runtime audit snapshots are not another copy of the test suite.
    include: ["src/**/*.{test,spec}.{ts,tsx}"],
    environment: "jsdom",
    setupFiles: "./src/test/setup.ts",
    css: true,
    globals: true,
  },
});
