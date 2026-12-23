// Import boundaries from docs/INFRASTRUCTURE_PLAN.md §4, enforced with ESLint's
// built-in no-restricted-imports (works across pnpm workspace links without a resolver).
import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

/** folder → workspace packages it may import. Anything else under @game/* is an error. */
const allowed = {
  "packages/engine": [],
  "packages/content": ["@game/engine"],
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
  "tools/sim": ["@game/engine", "@game/bots", "@game/content"],
  "tools/replay-check": ["@game/engine", "@game/content", "@game/db"],
  "tools/chaos-proxy": [],
};
const all = [...new Set([...Object.values(allowed).flat(), "@game/server", "@game/web", "@game/testkit", "@game/db", "@game/ui", "@game/bots"])];
const threeLibs = ["three", "three/*", "@react-three/*", "@dimforge/*"];

const boundaryConfigs = Object.entries(allowed).map(([dir, ok]) => ({
  files: [`${dir}/**/*.{ts,tsx,mts}`],
  rules: {
    "no-restricted-imports": [
      "error",
      {
        paths: all.filter((p) => !ok.includes(p)).map((name) => ({ name, message: `${dir} may not import ${name} (plan §4).` })),
        patterns: [
          { group: ["@game/*/*"], message: "Import a workspace package by its name, not a deep path." },
          ...(dir === "packages/board-3d" ? [] : [{ group: threeLibs, message: "three/R3F/Rapier are only allowed in packages/board-3d." }]),
          ...(dir === "apps/server" ? [{ group: ["react", "react-dom", "next", "next/*"], message: "The server never imports React or Next." }] : []),
        ],
      },
    ],
  },
}));

export default tseslint.config(
  { ignores: ["**/node_modules/**", "**/dist/**", "**/.next/**", "**/drizzle/**", "**/next-env.d.ts", "playwright-report/**", "test-results/**"] },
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
    // Server integration tests drive the real browser transport against the real server.
    files: ["apps/server/test/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        { patterns: [{ group: ["@game/*/*"], message: "Import a workspace package by its name, not a deep path." }] },
      ],
    },
  },
  {
    // The engine must be deterministic and environment-free (plan §4).
    files: ["packages/engine/src/**/*.ts"],
    languageOptions: { globals: {} },
    rules: {
      "no-restricted-globals": ["error", "Date", "performance", "crypto", "process", "window", "document", "setTimeout", "setInterval", "fetch"],
      "no-restricted-properties": ["error", { object: "Math", property: "random", message: "Use the injected RNG." }],
    },
  },
);
