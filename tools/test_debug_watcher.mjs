// Run with node tools/test_debug_watcher.mjs. No desktop or user profile.
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { resolve } from "node:path";
import { createServer, normalizePath } from "vite";

const server = await createServer({
  server: { middlewareMode: true, hmr: false, warmup: { clientFiles: [] } },
  optimizeDeps: { noDiscovery: true, include: [] },
});
try {
  // Chokidar can emit "ready" before createServer returns. Wait for real
  // source entries so a missed event or an empty watch list cannot pass.
  const sources = ["src/main.tsx", "src/atsumi-ink.css", "mobile-library/pc/shot-groups.mjs"];
  const snapshot = () => Object.entries(server.watcher.getWatched())
    .flatMap(([directory, files]) => files.map(file => normalizePath(resolve(directory, file))));
  let watched = snapshot();
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline && !sources.every(file => watched.includes(normalizePath(resolve(file))))) {
    await delay(75);
    watched = snapshot();
  }
  for (const folder of ["docs", "src-tauri", ".runtime", "mobile-library/android"]) {
    const prefix = normalizePath(resolve(folder)) + "/";
    assert.equal(watched.some(file => file.startsWith(prefix)), false, "Unexpected watch on " + folder);
  }
  for (const file of sources) {
    assert.ok(watched.includes(normalizePath(resolve(file))), "Missing watch on " + file);
  }
  assert.ok(!watched.includes(normalizePath(resolve("HANDOFF.md"))));
  console.log("PASS: Vite watches frontend and shared modules, skips docs and generated files.");
} finally {
  await server.close();
}
