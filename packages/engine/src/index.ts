/**
 * Rules engine. Stage 0 holds only version constants; the toy engine arrives in
 * Stage 1 and the full rules in Stage 2 (docs/INFRASTRUCTURE_PLAN.md §5).
 *
 * Hard rule for this package: no I/O, no clock, no Math.random, no DOM/Node
 * globals. ESLint enforces it.
 */
export const ENGINE_VERSION = 0;
