// Hand-built game states for heuristic tests: start a real game, then fold events onto it.
import { contentPort } from "@game/content";
import {
  boardSel,
  createTestRng,
  decide,
  fold,
  initialSecret,
  initialState,
  type DecideInput,
  type GameEvent,
  type GameState,
  type Phase,
  type PlayerId,
  type SpaceIdx,
  type Trade,
  type TradeOffer,
} from "@game/engine";
import { makeInput, promptFor, type BotInput, type BotMemo, type Prompt } from "../../src";

export const NOW = 2_000_000;

/** A started classic game with n players (p0 first to act is whoever GameStarted picked). */
export function startedGame(n = 4, seed = 7): GameState {
  const rng = createTestRng(seed);
  const base = contentPort.resolveRules({ preset: "auto" }, 1);
  if (!base.ok) throw new Error(base.msg);
  let state = initialState({ gameId: "fx", seedCommitment: "fx", rulesChoice: { preset: "auto" }, rules: base.rules });
  let secret = initialSecret({ seedHex: "0000000" + seed, saltHex: "00" });
  const send = (input: DecideInput): void => {
    const r = decide(state, secret, input, { now: 1_000_000, rng, content: contentPort });
    if (!r.ok) throw new Error(`${input.cmd.type}: ${r.error.code}`);
    state = fold(state, r.events);
    secret = r.secret;
  };
  for (let i = 0; i < n; i++) {
    send({ actor: "system", cmd: { type: "AddPlayer", playerId: `p${i}`, name: `Bot ${i}` } });
    send({ actor: "system", cmd: { type: "PlayerConnection", player: `p${i}`, connected: true } });
  }
  send({ actor: "p0", cmd: { type: "HostSetRules", preset: "classic" } });
  for (let i = 1; i < n; i++) send({ actor: `p${i}`, cmd: { type: "SetReady", ready: true } });
  send({ actor: "p0", cmd: { type: "HostStart" } });
  return state;
}

export const apply = (s: GameState, events: readonly GameEvent[]): GameState => fold(s, events);

/** Give idx to a player (or the bank with null). */
export const own = (s: GameState, owner: PlayerId | null, ...idxs: SpaceIdx[]): GameState =>
  apply(s, idxs.map((idx) => ({ e: "OwnershipTransferred", idx, from: s.properties[idx]!.owner, to: owner })));

export function setCash(s: GameState, p: PlayerId, cash: number): GameState {
  const now = boardSel.findPlayer(s, p)!.cash;
  if (now === cash) return s;
  return apply(s, [now < cash ? { e: "MoneyTransferred", from: "bank", to: p, amount: cash - now, reason: "fx" } : { e: "MoneyTransferred", from: p, to: "bank", amount: now - cash, reason: "fx" }]);
}

/** Make it p's turn in this phase. */
export function turnOf(s: GameState, p: PlayerId, phase: Phase): GameState {
  return apply(s, [
    { e: "TurnStarted", player: p, round: s.turn.round, opensAt: NOW - 10_000, budgetAt: NOW + 60_000 },
    { e: "PhaseChanged", phase, stepId: s.stepId + 1, deadlineAt: NOW + 30_000 },
  ]);
}

export function setLevel(s: GameState, idx: SpaceIdx, small: number, large = false): GameState {
  return apply(s, [{ e: "BuildingChanged", idx, small, large, bankSmall: s.bank.small - small, bankLarge: s.bank.large - (large ? 1 : 0), reason: "build" }]);
}

export function openAuction(s: GameState, idx: SpaceIdx, high: { by: PlayerId; amount: number } | null = null): GameState {
  const eligible = s.players.filter((p) => p.status === "active").map((p) => p.id);
  return apply(s, [
    {
      e: "AuctionStarted",
      auction: { id: `A${s.nextNo}`, lot: { kind: "property", idx }, eligible, passed: [], high, bids: high ? [high] : [], startedAt: NOW - 1000, endsAt: NOW + 10_000, hardEndAt: NOW + 30_000 },
    },
  ]);
}

export function openTrade(s: GameState, from: PlayerId, to: PlayerId, give: TradeOffer, get: TradeOffer): { state: GameState; trade: Trade } {
  const trade: Trade = { id: `T${s.nextNo}`, revision: 1, from, to, give, get, lastActor: from, status: "open", expiresAt: NOW + 100_000 };
  return { state: apply(s, [{ e: "TradeUpdated", trade }]), trade };
}

export const off = (cash = 0, properties: SpaceIdx[] = []): TradeOffer => ({ cash, properties, releasePasses: [] });

/** The prompt and input p would get now. */
export function inputFor(s: GameState, p: PlayerId, memo: BotMemo | null = null, step = 0, done: ReadonlySet<string> = new Set()): BotInput {
  const pr: Prompt | null = promptFor(s, p, NOW, done);
  if (!pr) throw new Error(`no prompt for ${p}`);
  return makeInput(s, p, NOW, pr, step, 1, memo);
}

/** Street groups of the board in order, with members. */
export function groups(s: GameState): { id: string; members: readonly SpaceIdx[] }[] {
  const b = s.board!;
  return Object.keys(b.groups)
    .sort((x, y) => b.groups[x]![0]! - b.groups[y]![0]!)
    .map((id) => ({ id, members: b.groups[id]! }));
}

/** Every property to the bank, and nobody in a turn phase yet. */
export function clean(s: GameState): GameState {
  return own(s, null, ...boardSel.ownedBy(s, "p0"), ...boardSel.ownedBy(s, "p1"), ...boardSel.ownedBy(s, "p2"), ...boardSel.ownedBy(s, "p3"));
}

/** Run one player command through the real engine at NOW. Throws on reject. */
export function exec(s: GameState, actor: PlayerId, cmd: import("@game/engine").Command): GameState {
  const r = decide(s, initialSecret({ seedHex: "00000001", saltHex: "00" }), { actor, cmd }, { now: NOW, rng: createTestRng(1), content: contentPort });
  if (!r.ok) throw new Error(`${cmd.type}: ${r.error.code} ${r.error.msg}`);
  return fold(s, r.events);
}
