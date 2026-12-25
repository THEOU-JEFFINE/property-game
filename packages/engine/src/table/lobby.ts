// Group D: lobby. See docs/stage2-design.md §6.
import { playerAtSeat } from "../board";
import { DEFAULT_COLORS, DEFAULT_TOKENS, MAX_PLAYERS, MIN_PLAYERS } from "../constants";
import type { LegalFn, PlayerHandler } from "../flow";
import { stateHash } from "../hash";
import { initDecks } from "../turn/cards";
import { startTurn } from "../turn/turn";
import { reject, type Tx } from "../tx";
import type { Command, GameState, HouseRules, PlayerProfile, RulesChoice, SystemCommand } from "../types";

const MAX_NAME = 24;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const COLOR = /^#[0-9a-f]{6}$/;
const TOKEN = /^[a-z0-9-]{1,24}$/;
const INITIALS = /^[A-Z0-9]{1,3}$/;
/** Same as init.ts rulesHashOf (group files may not import init). */
const rulesHashOf = (rules: HouseRules): string => stateHash(rules);

function requireLobby(state: GameState): void {
  if (state.phase.t !== "lobby") reject("ILLEGAL_PHASE", "only in the lobby");
}

/** Trimmed name, or INVALID. */
function cleanName(name: string): string {
  const n = name.trim();
  if (n.length < 1 || n.length > MAX_NAME || CONTROL.test(n)) reject("INVALID", `name must be 1-${MAX_NAME} characters`);
  return n;
}

/** First letters of the first two words, else the first two letters, else P<seat>. A-Z0-9 only. */
export function initialsOf(name: string, seat: number): string {
  const words = name
    .toUpperCase()
    .split(/\s+/)
    .map((w) => w.replace(/[^A-Z0-9]/g, ""))
    .filter((w) => w.length > 0);
  if (words.length >= 2) return words[0]![0]! + words[1]![0]!;
  if (words.length === 1) return words[0]!.slice(0, 2);
  return `P${seat}`.slice(0, 3);
}

/** Copy without undefined keys (state and events must round-trip through JSON). */
const clean = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

function choiceOf(preset: string, overrides: RulesChoice["overrides"]): RulesChoice {
  return overrides === undefined ? { preset } : clean({ preset, overrides });
}

/** RulesChanged when the rules for this choice and count differ from the current ones. */
function emitRules(tx: Tx, choice: RulesChoice, rules: HouseRules, always: boolean): void {
  const rulesHash = rulesHashOf(rules);
  if (always || rulesHash !== tx.state.rulesHash) tx.emit({ e: "RulesChanged", choice, rules, rulesHash });
}

/**
 * After a join or a lobby kick: re-resolve the current choice for the new count. If it does
 * not resolve, keep the old rules (HostStart reports INVALID later).
 */
export function reresolveRules(tx: Tx): void {
  const s = tx.state;
  const res = tx.ctx.content.resolveRules(s.rulesChoice, s.players.length);
  if (res.ok) emitRules(tx, s.rulesChoice, res.rules, false);
}

/**
 * REST seat claim. lobby only (ILLEGAL_PHASE), locked (LOCKED), 12 players (LIMIT_REACHED),
 * duplicate playerId (INVALID). Seat = lowest free 0-11. Name trimmed; colour and token =
 * first free in DEFAULT_COLORS / DEFAULT_TOKENS; initials from the name. PlayerJoined{at: now}.
 * Also re-resolves rules for the new player count (RulesChanged only if they changed; if
 * resolveRules fails for the new count, keep the old rules and accept the join: HostStart
 * reports INVALID later).
 */
export function addPlayer(tx: Tx, cmd: Extract<SystemCommand, { type: "AddPlayer" }>): void {
  const s = tx.state;
  requireLobby(s);
  if (s.locked) reject("LOCKED", "the room is locked");
  if (s.players.length >= MAX_PLAYERS) reject("LIMIT_REACHED", "the room is full");
  if (!cmd.playerId || cmd.playerId === "system" || s.players.some((p) => p.id === cmd.playerId)) reject("INVALID", "bad or duplicate player id");
  const name = cleanName(cmd.name);
  let seat = 0;
  while (playerAtSeat(s, seat)) seat++;
  const color = DEFAULT_COLORS.find((c) => !s.players.some((p) => p.color === c)) ?? DEFAULT_COLORS[seat]!;
  const tokenStyle = DEFAULT_TOKENS.find((k) => !s.players.some((p) => p.tokenStyle === k)) ?? DEFAULT_TOKENS[seat]!;
  const player: PlayerProfile = { id: cmd.playerId, seat, name, color, tokenStyle, initials: initialsOf(name, seat) };
  tx.emit({ e: "PlayerJoined", player, at: tx.now });
  reresolveRules(tx);
}

/** Lobby only. Colour and token must be unused by others (INVALID). ProfileChanged with the full profile. */
export const decideSetProfile: PlayerHandler<"SetProfile"> = (tx, actor, cmd) => {
  const s = tx.state;
  requireLobby(s);
  if (cmd.name === undefined && cmd.color === undefined && cmd.tokenStyle === undefined && cmd.initials === undefined) reject("INVALID", "nothing to change");
  const name = cmd.name === undefined ? actor.name : cleanName(cmd.name);
  const others = s.players.filter((p) => p.id !== actor.id);
  if (cmd.color !== undefined && (!COLOR.test(cmd.color) || others.some((p) => p.color === cmd.color))) reject("INVALID", "colour taken or not #rrggbb");
  if (cmd.tokenStyle !== undefined && (!TOKEN.test(cmd.tokenStyle) || others.some((p) => p.tokenStyle === cmd.tokenStyle))) reject("INVALID", "token taken or not valid");
  if (cmd.initials !== undefined && !INITIALS.test(cmd.initials)) reject("INVALID", "initials must be 1-3 of A-Z, 0-9");
  const initials = cmd.initials ?? (cmd.name === undefined ? actor.initials : initialsOf(name, actor.seat));
  tx.emit({
    e: "ProfileChanged",
    player: { id: actor.id, seat: actor.seat, name, color: cmd.color ?? actor.color, tokenStyle: cmd.tokenStyle ?? actor.tokenStyle, initials },
  });
};

export const decideSetReady: PlayerHandler<"SetReady"> = (tx, actor, cmd) => {
  requireLobby(tx.state);
  if (actor.ready === cmd.ready) reject("INVALID", "no change");
  tx.emit({ e: "ReadyChanged", player: actor.id, ready: cmd.ready });
};

/** Host, lobby. ctx.content.resolveRules({preset, overrides}, players.length): error -> INVALID with its msg. RulesChanged{rulesHash: rulesHashOf(rules)}. */
export const decideHostSetRules: PlayerHandler<"HostSetRules"> = (tx, _actor, cmd) => {
  requireLobby(tx.state);
  const choice = choiceOf(cmd.preset, cmd.overrides);
  const res = tx.ctx.content.resolveRules(choice, tx.state.players.length);
  if (!res.ok) reject("INVALID", res.msg);
  emitRules(tx, choice, res.rules, true);
};

export const decideHostLock: PlayerHandler<"HostLock"> = (tx, _actor, cmd) => {
  requireLobby(tx.state);
  if (tx.state.locked === cmd.locked) reject("INVALID", "no change");
  tx.emit({ e: "LobbyLocked", locked: cmd.locked });
};

/** The checks HostStart makes that need only the state (count, readiness). */
function startBlocker(state: GameState): { code: "ILLEGAL_PHASE" | "NOT_YET"; msg: string } | null {
  const n = state.players.length;
  if (n < MIN_PLAYERS || n > MAX_PLAYERS) return { code: "ILLEGAL_PHASE", msg: `${MIN_PLAYERS}-${MAX_PLAYERS} players needed` };
  if (state.players.some((p) => p.seat !== state.hostSeat && !p.ready)) return { code: "NOT_YET", msg: "not everyone is ready" };
  return null;
}

/**
 * Host, lobby, MIN_PLAYERS..MAX_PLAYERS players, every non-host player ready (NOT_YET).
 * Re-resolve rules for the final count, load the board (content.board), then:
 * RulesChanged (if different), GameStarted{order: seat order, endAt}, initDecks (A),
 * startTurn(first, 1) where first = order[rng.int(n)] (drawn after the deck shuffles).
 */
export const decideHostStart: PlayerHandler<"HostStart"> = (tx) => {
  const s = tx.state;
  requireLobby(s);
  const block = startBlocker(s);
  if (block) reject(block.code, block.msg);
  const res = tx.ctx.content.resolveRules(s.rulesChoice, s.players.length);
  if (!res.ok) reject("INVALID", res.msg);
  const rules = res.rules;
  const board = tx.ctx.content.board(rules.board);
  if (!board) reject("INVALID", `unknown board ${rules.board}`);
  emitRules(tx, s.rulesChoice, rules, false);
  const now = tx.now;
  const end = rules.end;
  const endAt = end.mode === "timed" || end.mode === "roundsOrTimed" ? now + end.minutes * 60_000 : null;
  const order = s.players.map((p) => p.id);
  tx.emit({ e: "GameStarted", order, board, rules, rulesHash: rulesHashOf(rules), seedCommitment: s.seedCommitment, startedAt: now, endAt });
  for (const p of tx.state.players) {
    if (!p.conn.connected) tx.emit({ e: "ConnectionChanged", player: p.id, connected: false, at: now, removeAt: now + rules.afk.reconnectMs });
  }
  initDecks(tx);
  const first = order[tx.ctx.rng.int(order.length)]!;
  startTurn(tx, first, 1);
};

/** Host, any phase but gameOver; seat must exist. SeatTokenRotated{seat}. The runtime makes the token. */
export const decideHostReissueSeat: PlayerHandler<"HostReissueSeat"> = (tx, _actor, cmd) => {
  if (!playerAtSeat(tx.state, cmd.seat)) reject("INVALID", "no player at that seat");
  tx.emit({ e: "SeatTokenRotated", seat: cmd.seat });
};

/**
 * SetReady toggle; host: HostLock toggle, HostStart when allowed. (HostSetRules and SetProfile
 * need UI input.) HostStart is listed when the count and readiness allow it; a rules choice
 * that no longer resolves for this count is only found by HostStart itself (no content here).
 */
export const legalLobby: LegalFn = (state, player) => {
  if (state.phase.t !== "lobby") return [];
  const out: Command[] = [{ type: "SetReady", ready: !player.ready }];
  if (player.seat === state.hostSeat) {
    out.push({ type: "HostLock", locked: !state.locked });
    if (!startBlocker(state)) out.push({ type: "HostStart" });
  }
  return out;
};
