// Core helpers shared by the sim runner and the bot tests (docs/stage3-design.md §2.3).
// Scaffold file: not owned by a builder. Fix real bugs minimally and list them in your report.
import { boardSel, fnv1a64, legalActions, projectFor, type Command, type GameState, type PlayerId } from "@game/engine";
import type { BotInput, BotMemo, Prompt } from "./types";

const TURN_PHASES = new Set(["awaitRoll", "cellDecision", "shuttleChoice", "buyDecision", "postRoll"]);

/**
 * The prompt a bot should get now, or null. Priority: debt, mortgageTransfer, auction, trade,
 * turn, offTurn. Keys in `done` are skipped (that occasion is over for this bot).
 */
export function promptFor(state: GameState, me: PlayerId, now: number, done: ReadonlySet<string>): Prompt | null {
  const p = boardSel.findPlayer(state, me);
  if (!p || p.status !== "active" || !boardSel.inGame(state) || state.pause) return null;
  const open = (kind: Prompt["kind"], key: string): Prompt | null => (done.has(key) ? null : { kind, key });

  for (const d of boardSel.debtsOf(state, me)) {
    const pr = open("debt", `debt:${d.id}`);
    if (pr) return pr;
  }
  // Only the top interrupt can be resolved (legalMortgageTransfer). The key carries the
  // deadline, so a later interrupt on the same streets is a new occasion.
  const top = boardSel.topInterrupt(state);
  if (top?.kind === "mortgageTransfer" && top.player === me) {
    const pr = open("mortgageTransfer", `mt:${me}:${top.props.join(",")}:${top.deadlineAt}`);
    if (pr) return pr;
  }
  const a = boardSel.currentAuction(state);
  if (a && now < a.endsAt && a.eligible.includes(me) && !a.passed.includes(me) && a.high?.by !== me) {
    const pr = open("auction", `auction:${a.id}:${a.high?.amount ?? 0}`);
    if (pr) return pr;
  }
  for (const id of boardSel.tradeIdsInOrder(state)) {
    const t = state.trades[id]!;
    if (t.status !== "open" || (t.from !== me && t.to !== me) || t.lastActor === me || now >= t.expiresAt) continue;
    const pr = open("trade", `trade:${id}:${t.revision}`);
    if (pr) return pr;
  }
  const ph = state.phase;
  if (state.turn.player === me && state.pending.length === 0 && TURN_PHASES.has(ph.t) && "player" in ph && ph.player === me) {
    const pr = open("turn", `turn:${state.stepId}`);
    if (pr) return pr;
  }
  if (state.turn.player !== null && state.turn.player !== me) {
    const pr = open("offTurn", `off:${state.turn.player}:${state.turn.opensAt}`);
    if (pr) return pr;
  }
  return null;
}

/** legalActions for a bot: no Host* commands and no VoteEndGame. */
export function botLegal(state: GameState, me: PlayerId, now: number): Command[] {
  return legalActions(state, me, now).filter((c) => !c.type.startsWith("Host") && c.type !== "VoteEndGame");
}

/** uint32 seed for one ask: same game, seat, prompt and step give the same seed. */
export function seedFor(gameSeed: number, me: PlayerId, key: string, step: number): number {
  return Number.parseInt(fnv1a64(`${gameSeed >>> 0}|${me}|${key}|${step}`).slice(-8), 16) >>> 0;
}

/** The one way to build a BotInput from the server state (runner and tests). */
export function makeInput(state: GameState, me: PlayerId, now: number, prompt: Prompt, step: number, gameSeed: number, memo: BotMemo | null): BotInput {
  return { me, view: projectFor(state, me), legal: botLegal(state, me, now), now, prompt, step, seed: seedFor(gameSeed, me, prompt.key, step), memo };
}
