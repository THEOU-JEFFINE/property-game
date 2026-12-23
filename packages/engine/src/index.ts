/**
 * Rules engine. Stage 1: a toy game with the real API (plan §5.1, docs/stage1-design.md §3).
 * Stage 2 replaces the rules, not the API.
 *
 * Hard rule for this package: no I/O, no clock, no Math.random, no DOM/Node
 * globals. ESLint enforces it.
 */
export * from "./types";
export * from "./engine";
export { canonicalJson, fnv1a64, stateHash } from "./hash";
export { createTestRng, rollDie, type Rng } from "./rng";
