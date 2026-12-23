// Bundles the server and its workspace packages into dist/main.js.
// Native or instrumentation-heavy packages stay external and are installed in the Docker image.
import { build } from "esbuild";
import fs from "node:fs";

const external = ["better-sqlite3", "@sentry/node", "bufferutil", "utf-8-validate", "msgpackr-extract"];
await build({
  entryPoints: ["src/main.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node26",
  outfile: "dist/main.js",
  sourcemap: true,
  external,
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
});
fs.cpSync("../../packages/db/drizzle", "dist/drizzle", { recursive: true });
console.log("built dist/main.js");
