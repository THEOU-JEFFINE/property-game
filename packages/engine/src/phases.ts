// Static phase transition table (plan §5.2). scripts/phase-diagram.mjs turns it into the
// Mermaid diagram in docs/phases.md, and CI fails if that file is out of date.
// test/phases.test.ts checks that random play never makes a transition missing here.
// Only type imports, so Node can load this file directly (type stripping).
import type { PhaseT } from "./types";

export type PhaseEdgeKind = "flow" | "turnPasses" | "gameEnds";

export interface PhaseEdge {
  from: PhaseT;
  to: PhaseT;
  kind: PhaseEdgeKind;
  /** What causes it, short. */
  on: string;
}

/** Every phase, in diagram order. */
export const PHASES: readonly PhaseT[] = ["lobby", "awaitRoll", "cellDecision", "shuttleChoice", "resolvingLanding", "buyDecision", "postRoll", "gameOver"];

/** Phases in which the turn player can be removed or go bankrupt, so the turn passes. */
const IN_TURN: readonly PhaseT[] = ["awaitRoll", "cellDecision", "shuttleChoice", "resolvingLanding", "buyDecision", "postRoll"];

const flow: PhaseEdge[] = [
  { from: "lobby", to: "awaitRoll", kind: "flow", on: "HostStart" },
  { from: "awaitRoll", to: "resolvingLanding", kind: "flow", on: "Roll: move and land" },
  { from: "awaitRoll", to: "shuttleChoice", kind: "flow", on: "Roll: boost die shows shuttle" },
  { from: "awaitRoll", to: "postRoll", kind: "flow", on: "Roll: third double, sent to holding cell" },
  { from: "cellDecision", to: "awaitRoll", kind: "flow", on: "PayCellFine / UseReleasePass" },
  { from: "cellDecision", to: "resolvingLanding", kind: "flow", on: "Roll: double or last try, leave and land" },
  { from: "cellDecision", to: "postRoll", kind: "flow", on: "Roll: no double, stay" },
  { from: "shuttleChoice", to: "resolvingLanding", kind: "flow", on: "ChooseShuttle" },
  { from: "resolvingLanding", to: "buyDecision", kind: "flow", on: "unowned property" },
  { from: "resolvingLanding", to: "postRoll", kind: "flow", on: "landing done" },
  { from: "resolvingLanding", to: "awaitRoll", kind: "flow", on: "landing done, roll again" },
  { from: "buyDecision", to: "resolvingLanding", kind: "flow", on: "Buy / Decline (auction)" },
  { from: "postRoll", to: "awaitRoll", kind: "flow", on: "EndTurn" },
  { from: "postRoll", to: "cellDecision", kind: "flow", on: "EndTurn: next player is in the cell" },
];

const key = (from: PhaseT, to: PhaseT) => `${from}>${to}`;
const flowKeys = new Set(flow.map((e) => key(e.from, e.to)));

/** Turn passes (turn player removed, kicked or bankrupt), unless a flow edge already covers the pair. */
const turnPasses: PhaseEdge[] = IN_TURN.flatMap((from) =>
  (["awaitRoll", "cellDecision"] as const)
    .filter((to) => to !== from && !flowKeys.has(key(from, to)))
    .map((to): PhaseEdge => ({ from, to, kind: "turnPasses", on: "turn passes" })),
);

const gameEnds: PhaseEdge[] = IN_TURN.map((from): PhaseEdge => ({ from, to: "gameOver", kind: "gameEnds", on: "game ends" }));

export const PHASE_TRANSITIONS: readonly PhaseEdge[] = [...flow, ...turnPasses, ...gameEnds];

export function isPhaseTransition(from: PhaseT, to: PhaseT): boolean {
  return from === to || PHASE_TRANSITIONS.some((e) => e.from === from && e.to === to);
}

/** Mermaid stateDiagram for docs/phases.md. Flow edges carry their label; the rest are summarised. */
export function phaseDiagram(): string {
  const lines = ["stateDiagram-v2", "  direction LR", "  [*] --> lobby"];
  for (const e of PHASE_TRANSITIONS) {
    if (e.kind === "flow") lines.push(`  ${e.from} --> ${e.to}: ${e.on.replace(/:/g, " -")}`);
  }
  for (const e of PHASE_TRANSITIONS) {
    if (e.kind === "turnPasses") lines.push(`  ${e.from} --> ${e.to}: turn passes`);
  }
  // One edge per phase into gameOver would hide the rest; a note says it instead.
  lines.push("  postRoll --> gameOver: game ends (from any in-turn phase)");
  lines.push("  gameOver --> [*]");
  lines.push(`  note right of gameOver: Reached from ${IN_TURN.join(", ")}.`);
  return lines.join("\n");
}
