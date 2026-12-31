// Import boundaries from docs/INFRASTRUCTURE_PLAN.md §4, enforced with ESLint's
// built-in no-restricted-imports (works across pnpm workspace links without a resolver).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

/** folder → workspace packages it may import. Anything else under @game/* is an error. */
const allowed = {
  "packages/engine": [],
  "packages/content": ["@game/engine", "@game/protocol"],
  "packages/protocol": ["@game/engine"],
  "packages/bots": ["@game/engine"],
  "packages/presentation": ["@game/engine", "@game/board-contract"],
  "packages/board-contract": ["@game/engine", "@game/content"],
  "packages/board-2d": ["@game/board-contract", "@game/presentation", "@game/ui", "@game/engine"],
  "packages/board-3d": ["@game/board-contract", "@game/presentation", "@game/engine"],
  "packages/sync-client": ["@game/protocol", "@game/engine"],
  "packages/ui": [],
  "packages/db": [],
  "packages/testkit": ["@game/protocol", "@game/engine", "@game/sync-client"],
  "apps/server": ["@game/engine", "@game/protocol", "@game/content", "@game/db", "@game/testkit"],
  "apps/web": [
    "@game/protocol", "@game/sync-client", "@game/engine", "@game/content", "@game/ui",
    "@game/presentation", "@game/board-contract", "@game/board-2d", "@game/board-3d",
  ],
  "apps/storybook": ["@game/ui", "@game/board-2d", "@game/board-3d", "@game/presentation", "@game/board-contract", "@game/engine", "@game/content"],
  "tools/sim": ["@game/engine", "@game/bots", "@game/content", "@game/presentation"],
  "tools/replay-check": ["@game/engine", "@game/content", "@game/db"],
  "tools/chaos-proxy": [],
};
// Every workspace package name, read from apps/, packages/ and tools/, so a new package (or
// @game/sim, which runs the bots) is banned everywhere until a folder lists it.
const workspaceNames = ["apps", "packages", "tools"].flatMap((root) =>
  readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(`${root}/${d.name}/package.json`))
    .map((d) => JSON.parse(readFileSync(`${root}/${d.name}/package.json`, "utf8")).name)
    .filter((n) => typeof n === "string" && n.startsWith("@game/")),
);
const all = [...new Set([...Object.values(allowed).flat(), ...workspaceNames, "@game/server", "@game/web", "@game/testkit", "@game/db", "@game/ui", "@game/bots", "@game/sim"])];
const threeLibs = ["three", "three/*", "@react-three/*", "@dimforge/*"];

// Plan §5.1: decide runs only on the server, in the engine's own tests and tools, and in
// LocalTransport (hot-seat). The web app, the network client and testkit may not call it.
const noDecide = new Set(["apps/web", "packages/sync-client", "packages/testkit"]);
const decideMsg = (dir) => `${dir} may not run decide; hot-seat play uses LocalTransport (docs/stage2-design.md §10.4).`;
// The random-play driver and invariant checker call decide. They are not in the engine's main
// entry; they live at the subpath "@game/engine/testing", and only tools/sim may import it
// (the engine's own tests use a relative path).
const testingPath = "@game/engine/testing";
const mayImportTesting = new Set(["tools/sim"]);

function boundaryRule(dir, ok, allowDecide = !noDecide.has(dir)) {
  return [
    "error",
    {
      paths: [
        ...all.filter((p) => !ok.includes(p)).map((name) => ({ name, message: `${dir} may not import ${name} (plan §4).` })),
        ...(allowDecide ? [] : [{ name: "@game/engine", importNames: ["decide", "finalize"], message: decideMsg(dir) }]),
      ],
      patterns: [
        ...(mayImportTesting.has(dir)
          ? []
          : [{ group: [testingPath], message: `${testingPath} (random-play driver, calls decide) is only for tools/sim.` }]),
        { group: ["@game/*/*", `!${testingPath}`], message: "Import a workspace package by its name, not a deep path." },
        { group: ["**/packages/*/src", "**/packages/*/src/**", "**/apps/*/src/**", "**/tools/*/src/**"], message: "Import a workspace package by its name, not a relative path into its source." },
        ...(dir === "packages/board-3d" ? [] : [{ group: threeLibs, message: "three/R3F/Rapier are only allowed in packages/board-3d." }]),
        ...(dir === "apps/server" ? [{ group: ["react", "react-dom", "next", "next/*"], message: "The server never imports React or Next." }] : []),
      ],
    },
  ];
}

// no-restricted-imports does not see import("...") or require("..."), so those are banned too.
const noDynamicEngine = (dir) => [
  "error",
  { selector: "ImportExpression[source.value=/^@game.engine/]", message: decideMsg(dir) },
  { selector: "CallExpression[callee.name='require'][arguments.0.value=/^@game.engine/]", message: decideMsg(dir) },
  // A computed specifier could name the engine without the checks above seeing it.
  { selector: "ImportExpression[source.type!='Literal']", message: `${decideMsg(dir)} Dynamic import() needs a string literal here.` },
  { selector: "CallExpression[callee.name='require'][arguments.0.type!='Literal']", message: `${decideMsg(dir)} require() needs a string literal here.` },
  ...noDynamicBotsSel,
];

// D2: no dynamic route to the bots either, from any package but tools/sim and the bots' tests.
// @game/sim runs the bots (runGame, createBot), so it counts as the bots too.
const botsMsg = "Bots (and @game/sim, which runs them) are for tools/sim and the bots' own tests only (product decision D2).";
const noDynamicBotsSel = [
  { selector: "ImportExpression[source.value=/^@game.(bots|sim)/]", message: botsMsg },
  { selector: "CallExpression[callee.name='require'][arguments.0.value=/^@game.(bots|sim)/]", message: botsMsg },
];
const botsFree = new Set(Object.keys(allowed).filter((d) => d !== "tools/sim" && d !== "packages/bots"));
const syntaxRule = (dir) => (noDecide.has(dir) ? noDynamicEngine(dir) : botsFree.has(dir) ? ["error", ...noDynamicBotsSel] : null);

// The one explicit allowance on the client side: LocalTransport (hot-seat) runs decide in
// packages/sync-client/src/local.ts. The web app reaches it only through LocalTransport.
// Test files of sync-client and testkit run decide in their fake servers.
const decideAllowed = {
  "packages/sync-client": ["packages/sync-client/src/local.ts", "packages/sync-client/test/**/*.ts"],
  "packages/testkit": ["packages/testkit/test/**/*.ts"],
};

const boundaryConfigs = [
  ...Object.entries(allowed).map(([dir, ok]) => ({
    // Plain JS files are covered too: Next would bundle them, and tsc does not check them.
    files: [`${dir}/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}`],
    languageOptions: { parserOptions: { ecmaFeatures: { jsx: true } } },
    rules: {
      "no-restricted-imports": boundaryRule(dir, ok),
      ...(syntaxRule(dir) ? { "no-restricted-syntax": syntaxRule(dir) } : {}),
    },
  })),
  ...Object.entries(decideAllowed).map(([dir, files]) => ({
    files,
    rules: { "no-restricted-imports": boundaryRule(dir, allowed[dir], true), "no-restricted-syntax": ["error", ...noDynamicBotsSel] },
  })),
  // Bots decide from a view and legalActions; they never run decide themselves (stage3-design §2).
  // Their tests may run decide and use real boards from content.
  {
    files: ["packages/bots/src/**/*.ts"],
    rules: { "no-restricted-imports": boundaryRule("packages/bots", allowed["packages/bots"], false), "no-restricted-syntax": noDynamicEngine("packages/bots") },
  },
  {
    files: ["packages/bots/test/**/*.ts"],
    rules: { "no-restricted-imports": boundaryRule("packages/bots", [...allowed["packages/bots"], "@game/content"], true) },
  },
];

export default tseslint.config(
  { ignores: ["**/node_modules/**", "**/dist/**", "**/.next/**", "**/drizzle/**", "**/next-env.d.ts", "playwright-report/**", "test-results/**", "**/coverage/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
    },
  },
  ...boundaryConfigs,
  {
    // Engine group files must not import the dispatch modules (module cycle and TDZ at load,
    // docs/stage2-design.md §0 rule 6). Repeats the engine boundary, since this rule replaces it here.
    files: ["packages/engine/src/{turn,economy,deals,table}/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            ...all.map((name) => ({ name, message: `packages/engine may not import ${name} (plan §4).` })),
            { name: "..", message: "Group files may not import the engine index (stage2-design §0 rule 6)." },
          ],
          patterns: [
            { group: ["@game/*/*"], message: "Import a workspace package by its name, not a deep path." },
            { group: threeLibs, message: "three/R3F/Rapier are only allowed in packages/board-3d." },
            { group: ["../decide", "../legal", "../index"], message: "Group files may not import decide, legal or index (stage2-design §0 rule 6)." },
          ],
        },
      ],
    },
  },
  {
    // Server integration tests drive the real browser transport against the real server.
    // Bots never play a seat (product decision D2), so not even server tests use them.
    files: ["apps/server/test/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            { name: "@game/bots", message: botsMsg },
            { name: "@game/sim", message: botsMsg },
          ],
          patterns: [{ group: ["@game/*/*"], message: "Import a workspace package by its name, not a deep path." }],
        },
      ],
    },
  },
  {
    // The engine and the bots must be deterministic and environment-free (plan §4, stage3-design §2).
    files: ["packages/engine/src/**/*.ts", "packages/bots/src/**/*.ts"],
    languageOptions: { globals: {} },
    rules: {
      "no-restricted-globals": ["error", "Date", "performance", "crypto", "process", "window", "document", "setTimeout", "setInterval", "fetch"],
      "no-restricted-properties": ["error", { object: "Math", property: "random", message: "Use the injected RNG." }],
    },
  },
);
