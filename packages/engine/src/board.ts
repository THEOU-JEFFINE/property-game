// Pure board and state lookups shared by every module. Core: implemented, not owned by a group.
import { LARGE_LEVEL, MAX_PLAYERS } from "./constants";
import type {
  BoardDef,
  GameState,
  GroupId,
  Player,
  PlayerId,
  PropertySpace,
  PropertyState,
  Space,
  SpaceIdx,
  SpaceKind,
  StreetSpace,
  TradeId,
} from "./types";

export function spaceAt(board: BoardDef, idx: SpaceIdx): Space {
  const s = board.spaces[idx];
  if (!s) throw new Error(`no space ${idx}`);
  return s;
}

export const isPropertySpace = (s: Space): s is PropertySpace => s.kind === "street" || s.kind === "transit" || s.kind === "utility";

export function propertySpace(board: BoardDef, idx: SpaceIdx): PropertySpace | null {
  const s = board.spaces[idx];
  return s && isPropertySpace(s) ? s : null;
}

export function streetSpace(board: BoardDef, idx: SpaceIdx): StreetSpace | null {
  const s = board.spaces[idx];
  return s && s.kind === "street" ? s : null;
}

/** Every street, transit and utility idx, ascending. */
export const propertyIdxs = (board: BoardDef): SpaceIdx[] => board.spaces.filter(isPropertySpace).map((s) => s.idx);

export const groupMembers = (board: BoardDef, group: GroupId): readonly SpaceIdx[] => board.groups[group] ?? [];

/** First space of a kind (start, holdingCell). Throws if the board has none. */
export function firstOfKind(board: BoardDef, kind: SpaceKind): SpaceIdx {
  const s = board.spaces.find((x) => x.kind === kind);
  if (!s) throw new Error(`board has no ${kind}`);
  return s.idx;
}
export const startIdx = (board: BoardDef): SpaceIdx => firstOfKind(board, "start");
export const cellIdx = (board: BoardDef): SpaceIdx => firstOfKind(board, "holdingCell");

/** Spaces stepped on walking n >= 0 forward from `from` (excludes from, includes the end). */
export function pathForward(board: BoardDef, from: SpaceIdx, n: number): SpaceIdx[] {
  const len = board.spaces.length;
  const out: SpaceIdx[] = [];
  for (let i = 1; i <= n; i++) out.push((from + i) % len);
  return out;
}

/** Spaces stepped on walking n >= 0 backward. */
export function pathBackward(board: BoardDef, from: SpaceIdx, n: number): SpaceIdx[] {
  const len = board.spaces.length;
  const out: SpaceIdx[] = [];
  for (let i = 1; i <= n; i++) out.push((((from - i) % len) + len) % len);
  return out;
}

/** Forward distance from a to b (0 when equal). */
export const distanceForward = (board: BoardDef, a: SpaceIdx, b: SpaceIdx): number => {
  const len = board.spaces.length;
  return (((b - a) % len) + len) % len;
};

/** Nearest space ahead (strictly after `from`, wrapping) matching pred, or null. */
export function nearestForward(board: BoardDef, from: SpaceIdx, pred: (s: Space) => boolean): SpaceIdx | null {
  const len = board.spaces.length;
  for (let i = 1; i <= len; i++) {
    const s = board.spaces[(from + i) % len]!;
    if (pred(s)) return s.idx;
  }
  return null;
}

/** 0-4 small, 5 for a large building. */
export const level = (p: PropertyState): number => (p.large ? LARGE_LEVEL : p.small);

export function prop(state: GameState, idx: SpaceIdx): PropertyState {
  const p = state.properties[idx];
  if (!p) throw new Error(`no property ${idx}`);
  return p;
}

/** Owner holds every street of the group. */
export function ownsGroup(state: GameState, board: BoardDef, group: GroupId, owner: PlayerId): boolean {
  const m = groupMembers(board, group);
  return m.length > 0 && m.every((i) => state.properties[i]?.owner === owner);
}

export const groupHasBuildings = (state: GameState, board: BoardDef, group: GroupId): boolean =>
  groupMembers(board, group).some((i) => {
    const p = state.properties[i];
    return !!p && (p.small > 0 || p.large);
  });

/** Group of a street, or null for transit/utility. */
export function groupOf(board: BoardDef, idx: SpaceIdx): GroupId | null {
  const s = board.spaces[idx];
  return s && s.kind === "street" ? s.group : null;
}

/** Properties owned by a player, ascending idx. */
export function ownedBy(state: GameState, owner: PlayerId): SpaceIdx[] {
  return Object.keys(state.properties)
    .map(Number)
    .filter((i) => state.properties[i]!.owner === owner)
    .sort((a, b) => a - b);
}

// ---------- players ----------

export const findPlayer = (state: GameState, id: PlayerId): Player | undefined => state.players.find((p) => p.id === id);
export const playerAtSeat = (state: GameState, seat: number): Player | undefined => state.players.find((p) => p.seat === seat);
export const activePlayers = (state: GameState): Player[] => state.players.filter((p) => p.status === "active");
export const isHost = (state: GameState, id: PlayerId): boolean => findPlayer(state, id)?.seat === state.hostSeat;

/** Players in seat order starting after `seat` and wrapping (excludes seat itself). */
export function seatOrderAfter(state: GameState, seat: number): Player[] {
  const sorted = [...state.players].sort((a, b) => a.seat - b.seat);
  return [...sorted.filter((p) => p.seat > seat), ...sorted.filter((p) => p.seat < seat)];
}

/** Open debts where this player is the debtor, top of stack first. */
export function debtsOf(state: GameState, id: PlayerId) {
  const out = [];
  for (let i = state.pending.length - 1; i >= 0; i--) {
    const it = state.pending[i]!;
    if (it.kind === "debt" && it.debt.debtor === id) out.push(it.debt);
  }
  return out;
}

export const inDebt = (state: GameState, id: PlayerId): boolean => debtsOf(state, id).length > 0;

export const topInterrupt = (state: GameState) => state.pending[state.pending.length - 1];

/** The auction on the stack, if any (there is at most one). */
export function currentAuction(state: GameState) {
  for (const it of state.pending) if (it.kind === "auction") return it.auction;
  return null;
}

export const inGame = (state: GameState): boolean => state.phase.t !== "lobby" && state.phase.t !== "gameOver";

/** Active players who are connected, seat order. */
export const activeConnected = (state: GameState): Player[] => state.players.filter((p) => p.status === "active" && p.conn.connected);

/**
 * Who should hold the host role if it moves now: the lowest connected seat that is active
 * (in game) or not left (lobby), excluding `except`. null: nobody, the role stays put.
 */
export function hostCandidate(state: GameState, except?: PlayerId): Player | null {
  const lobby = state.phase.t === "lobby";
  return state.players.find((p) => p.id !== except && p.conn.connected && (lobby ? p.status !== "left" : p.status === "active")) ?? null;
}

/** Open trade ids in numeric order ("T2" before "T10"). Use this, never raw Object.keys, for trades. */
export function tradeIdsInOrder(state: GameState): TradeId[] {
  const n = (id: TradeId): number => Number(id.slice(1));
  return Object.keys(state.trades).sort((a, b) => n(a) - n(b) || (a < b ? -1 : a > b ? 1 : 0));
}

/** Position of a seat in turn order, counted from the first player's seat (0 = first player). */
export const turnRank = (state: GameState, seat: number): number => (seat - state.turn.firstSeat + MAX_PLAYERS) % MAX_PLAYERS;

export interface NextTurn {
  player: PlayerId;
  round: number;
}

/**
 * Who plays next and in which round: the first active player in seat order after the turn
 * player. The round goes up when play wraps past the first player's seat (rank does not
 * increase), so every round gives each active player exactly one turn. null: nobody active.
 * Both endTurn (A) and checkEndAtTurnBoundary (C) use this; do not copy it.
 */
export function nextTurnOf(state: GameState): NextTurn | null {
  const cur = state.turn.player ? findPlayer(state, state.turn.player) : undefined;
  if (!cur) return null;
  const next = seatOrderAfter(state, cur.seat).find((p) => p.status === "active") ?? (cur.status === "active" ? cur : undefined);
  if (!next) return null;
  const wrapped = turnRank(state, next.seat) <= turnRank(state, cur.seat);
  return { player: next.id, round: state.turn.round + (wrapped ? 1 : 0) };
}
