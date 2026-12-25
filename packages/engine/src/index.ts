/**
 * Rules engine (plan §5, docs/stage2-design.md). Pure: no I/O, no clock, no Math.random,
 * no DOM/Node globals. ESLint enforces it.
 */
export * from "./types";
export * from "./constants";
export { decide, finalize, type DecideCtx } from "./decide";
export { evolve, fold, shiftDeadlines } from "./evolve";
export { legalActions } from "./legal";
export { projectFor, redactFor, isHashCheckpoint } from "./project";
export { nextDeadlines, nextTimer } from "./deadlines";
export { PHASES, PHASE_TRANSITIONS, isPhaseTransition, phaseDiagram, type PhaseEdge, type PhaseEdgeKind } from "./phases";
export { initialState, initialSecret, rulesHashOf, type InitConfig } from "./init";
export { defaultAnimBudgetMs } from "./pacing";
export { canonicalJson, fnv1a64, stateHash } from "./hash";
export { createTestRng, rollDie, type Rng } from "./rng";
export * as boardSel from "./board";
export { deadlineBase } from "./flow";
// Selectors for UI, bots and tests.
export { rentFor } from "./economy/rent";
export { netWorth, netWorths, liquidationValue } from "./economy/networth";
export { mortgageValue, unmortgageCost, transferFee, mortgageError, unmortgageError } from "./economy/mortgage";
export { buildError, sellError } from "./economy/building";
export { minBid } from "./economy/auction";
export { invalidTradeReason, offerError } from "./deals/trade";
export { owedByPlayer } from "./deals/debt";
// The random-play driver and invariant checker are not exported here: they call decide.
// Engine tests import ../src/testing/driver; tools/sim imports "@game/engine/testing", the one
// package allowed to (eslint.config.mjs, scripts/check-boundaries.mjs).
