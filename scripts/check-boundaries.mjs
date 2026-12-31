// Checks that the decide ban in eslint.config.mjs really bites (ADR 0004 decision 3).
// Lints small probe files at paths inside each package, without writing them.
import { ESLint } from "eslint";

const eslint = new ESLint();
// Every way a client package could reach decide, finalize or the random-play driver.
const banned = [
  'import { decide } from "@game/engine"; export const x = decide;',
  'import { finalize } from "@game/engine"; export const x = finalize;',
  'import * as E from "@game/engine"; export const x = E;',
  'export { decide } from "@game/engine";',
  'export * from "@game/engine";',
  'import * as T from "@game/engine/testing"; export const x = T;',
  'import { runRandomGame } from "@game/engine/testing"; export const x = runRandomGame;',
  'export const x = () => import("@game/engine");',
  'export const x = () => import("@game/engine/testing");',
];
const allowedCode = 'import { legalActions } from "@game/engine"; export const x = legalActions;';
const clientFiles = ["apps/web/app/probe.tsx", "apps/web/app/debug/probe.ts", "packages/sync-client/src/probe.ts", "packages/testkit/src/probe.ts"];
const testingImport = banned[5];
const cases = [
  ...clientFiles.flatMap((file) => [...banned.map((code) => ({ file, code, fail: true })), { file, code: allowedCode, fail: false }]),
  // The one client-side allowance: LocalTransport may run decide (but not the testing driver).
  { file: "packages/sync-client/src/local.ts", code: banned[0], fail: false },
  { file: "packages/sync-client/src/local.ts", code: testingImport, fail: true },
  // Fake servers in tests may run decide.
  { file: "packages/sync-client/test/probe.ts", code: banned[0], fail: false },
  { file: "packages/testkit/test/probe.ts", code: banned[0], fail: false },
  // The web app reaches hot-seat play through LocalTransport.
  { file: "apps/web/app/debug/probe.tsx", code: 'import { LocalTransport } from "@game/sync-client"; export const x = LocalTransport;', fail: false },
  // The server runs decide but not the driver; tools/sim is the only package that imports the driver.
  { file: "apps/server/src/probe.ts", code: banned[0], fail: false },
  { file: "apps/server/src/probe.ts", code: testingImport, fail: true },
  { file: "apps/server/test/probe.ts", code: testingImport, fail: true },
  { file: "tools/sim/src/probe.ts", code: testingImport, fail: false },
  { file: "tools/sim/src/probe.ts", code: 'import * as X from "@game/engine/src/decide"; export const x = X;', fail: true },
  // Routes around the package name: a relative path into engine source, a computed import(),
  // and plain JS/JSX files (Next bundles them; tsc does not check them).
  { file: "apps/web/app/debug/probe.tsx", code: 'import { decide } from "../../../../packages/engine/src/decide"; export const x = decide;', fail: true },
  { file: "apps/web/app/debug/probe.ts", code: 'import { x as y } from "../../../../packages/engine/src/testing/driver"; export const x = y;', fail: true },
  { file: "apps/web/app/probe.tsx", code: "const p = \"@game/engine\"; export const x = () => import(p);", fail: true },
  { file: "apps/web/app/probe.tsx", code: "export const x = () => import(`@game/engine`);", fail: true },
  { file: "apps/web/app/probe.js", code: banned[0], fail: true },
  { file: "apps/web/app/probe.jsx", code: banned[0] + " export const Y = () => <div />;", fail: true },
  // Product decision D2: bots never play a seat. Only tools/sim and the bots' own tests use them.
  ...["apps/server/src/probe.ts", "apps/server/test/probe.ts", "apps/web/app/probe.tsx", "packages/sync-client/src/probe.ts", "packages/testkit/src/probe.ts", "packages/content/src/probe.ts"].map((file) => ({
    file,
    code: 'import { createBot } from "@game/bots"; export const x = createBot;',
    fail: true,
  })),
  { file: "tools/sim/src/probe.ts", code: 'import { createBot } from "@game/bots"; export const x = createBot;', fail: false },
  // The same rule for test folders, the web debug board, and dynamic routes around it.
  ...["apps/web/app/debug/probe.tsx", "packages/sync-client/test/probe.ts", "packages/testkit/test/probe.ts", "packages/protocol/src/probe.ts"].map((file) => ({
    file,
    code: 'import { createBot } from "@game/bots"; export const x = createBot;',
    fail: true,
  })),
  ...["apps/server/src/probe.ts", "apps/server/test/probe.ts", "apps/web/app/probe.tsx", "packages/sync-client/src/probe.ts", "packages/sync-client/test/probe.ts", "packages/testkit/test/probe.ts"].flatMap((file) => [
    { file, code: 'export const x = () => import("@game/bots");', fail: true },
    { file, code: 'export const x = require("@game/bots");', fail: true },
  ]),
  { file: "tools/sim/src/probe.ts", code: 'export const x = () => import("@game/bots");', fail: false },
  // @game/sim runs the bots (runGame), so it is banned wherever the bots are: static, dynamic, require.
  ...["apps/server/src/probe.ts", "apps/server/test/probe.ts", "apps/web/app/probe.tsx", "apps/web/app/debug/probe.tsx", "packages/sync-client/src/probe.ts", "packages/content/src/probe.ts", "packages/bots/src/probe.ts"].flatMap((file) => [
    { file, code: 'import { runGame } from "@game/sim"; export const x = runGame;', fail: true },
    { file, code: 'export const x = () => import("@game/sim");', fail: true },
    { file, code: 'export const x = require("@game/sim");', fail: true },
  ]),
  { file: "packages/bots/test/probe.ts", code: 'import { createBot } from "../src"; export const x = createBot;', fail: false },
  // Bot code decides from a view; it never runs decide, and has no clock or Math.random.
  { file: "packages/bots/src/probe.ts", code: banned[0], fail: true },
  { file: "packages/bots/src/probe.ts", code: 'import { legalActions } from "@game/engine"; export const x = legalActions;', fail: false },
  { file: "packages/bots/src/probe.ts", code: 'import { contentPort } from "@game/content"; export const x = contentPort;', fail: true },
  { file: "packages/bots/test/probe.ts", code: banned[0], fail: false },
  { file: "packages/bots/test/probe.ts", code: 'import { contentPort } from "@game/content"; export const x = contentPort;', fail: false },
];

let bad = 0;
for (const c of cases) {
  const [res] = await eslint.lintText(c.code, { filePath: c.file });
  const hit = res.messages.some((m) => m.ruleId === "no-restricted-imports" || m.ruleId === "no-restricted-syntax");
  const other = res.messages.filter((m) => m.fatal);
  if (other.length) {
    bad++;
    console.error(`${c.file}: parse error for: ${c.code}: ${other[0].message}`);
  } else if (hit !== c.fail) {
    bad++;
    console.error(`${c.file}: expected ${c.fail ? "an error" : "no error"} for: ${c.code}`);
  }
}
if (bad) process.exit(1);
console.log(`boundaries: ${cases.length} probes ok`);
