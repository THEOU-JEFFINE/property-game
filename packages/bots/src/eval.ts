// Shared evaluation helpers for every strategy (docs/stage3-design.md §3.1). Pure.
import {
  boardSel,
  unmortgageCost,
  type BoardDef,
  type GameState,
  type GroupId,
  type HouseRules,
  type Money,
  type PlayerId,
  type PropertySpace,
  type SpaceIdx,
  type StreetSpace,
  type TradeOffer,
} from "@game/engine";

/** Who owns idx, possibly in a hypothetical world (after a trade). */
export type OwnerOf = (idx: SpaceIdx) => PlayerId | null;

export const ownerIn = (view: GameState): OwnerOf => (idx) => view.properties[idx]?.owner ?? null;

/** Owners after swapping these items between a and b. */
export function ownerAfter(view: GameState, a: PlayerId, aGives: readonly SpaceIdx[], b: PlayerId, bGives: readonly SpaceIdx[]): OwnerOf {
  const moved = new Map<SpaceIdx, PlayerId>();
  for (const i of aGives) moved.set(i, b);
  for (const i of bGives) moved.set(i, a);
  return (idx) => moved.get(idx) ?? view.properties[idx]?.owner ?? null;
}

export const boardOf = (view: GameState): BoardDef => {
  if (!view.board) throw new Error("bot asked outside a game");
  return view.board;
};

/** Street groups in board order (by first member). */
export function groupsInOrder(board: BoardDef): GroupId[] {
  return Object.keys(board.groups).sort((a, b) => (board.groups[a]![0] ?? 0) - (board.groups[b]![0] ?? 0) || (a < b ? -1 : 1));
}

export interface GroupStatus {
  members: readonly SpaceIdx[];
  size: number;
  own: number;
  /** Distinct other owners. */
  others: PlayerId[];
  unowned: number;
}

export function groupStatus(board: BoardDef, owner: OwnerOf, group: GroupId, me: PlayerId): GroupStatus {
  const members = boardSel.groupMembers(board, group);
  let own = 0;
  let unowned = 0;
  const others = new Set<PlayerId>();
  for (const i of members) {
    const o = owner(i);
    if (o === me) own++;
    else if (o === null) unowned++;
    else others.add(o);
  }
  return { members, size: members.length, own, others: [...others].sort(), unowned };
}

/** me would own all of idx's group if it held idx. */
export function completes(board: BoardDef, owner: OwnerOf, idx: SpaceIdx, me: PlayerId): boolean {
  const g = boardSel.groupOf(board, idx);
  if (g === null) return false;
  return boardSel.groupMembers(board, g).every((i) => i === idx || owner(i) === me);
}

/** Another player owns all of idx's group except idx (and does not hold idx). */
export function blocks(board: BoardDef, owner: OwnerOf, idx: SpaceIdx, me: PlayerId): PlayerId | null {
  const g = boardSel.groupOf(board, idx);
  if (g === null) return null;
  const rest = boardSel.groupMembers(board, g).filter((i) => i !== idx);
  if (rest.length === 0) return null;
  const q = owner(rest[0]!);
  if (q === null || q === me || owner(idx) === q) return null;
  return rest.every((i) => owner(i) === q) ? q : null;
}

/** me holds every street of the group. */
export const ownsGroupIn = (board: BoardDef, owner: OwnerOf, group: GroupId, me: PlayerId): boolean => {
  const m = boardSel.groupMembers(board, group);
  return m.length > 0 && m.every((i) => owner(i) === me);
};

/**
 * What idx is worth to me if I hold it, in money (§3.1): list price plus a set bonus, minus the
 * unmortgage cost when mortgaged, plus buildings at cost.
 */
export function value(view: GameState, owner: OwnerOf, idx: SpaceIdx, me: PlayerId, noBlock = false): number {
  const board = boardOf(view);
  const s = boardSel.propertySpace(board, idx);
  if (!s) return 0;
  const ps = view.properties[idx];
  let v = s.price;
  if (s.kind === "street") {
    const g = groupStatus(board, (i) => (i === idx ? me : owner(i)), s.group, me);
    let bonus = 0;
    if (g.own === g.size) bonus = 1.0;
    else if (g.own === g.size - 1) bonus = 0.4;
    if (!noBlock && blocks(board, owner, idx, me) !== null) bonus = Math.max(bonus, 0.6);
    v += bonus * s.price;
  } else if (s.kind === "transit") {
    const n = boardSel.propertyIdxs(board).filter((i) => i !== idx && board.spaces[i]!.kind === "transit" && owner(i) === me).length;
    v += 0.25 * s.price * n;
  }
  if (ps?.mortgaged) v -= unmortgageCost(view.rules, s);
  if (ps && s.kind === "street") v += s.buildCost * boardSel.level(ps);
  return v;
}

/** Street rent at a building level (0-5), with or without the full group. */
export function streetRent(rules: HouseRules, s: StreetSpace, lv: number, fullSet: boolean): Money {
  if (lv > 0) return s.rent[lv]!;
  return Math.floor(s.rent[0] * (fullSet ? rules.unimprovedSetMultiplier : 1));
}

/** Rent a lander would pay on idx today (utility at dice 7), ignoring who lands. */
export function rentNow(view: GameState, idx: SpaceIdx): Money {
  const board = boardOf(view);
  const s = boardSel.propertySpace(board, idx);
  const ps = view.properties[idx];
  if (!s || !ps || ps.owner === null || ps.mortgaged) return 0;
  const owner = ps.owner;
  if (s.kind === "street") return streetRent(view.rules, s, boardSel.level(ps), boardSel.ownsGroup(view, board, s.group, owner));
  const n = boardSel.ownedBy(view, owner).filter((i) => board.spaces[i]!.kind === s.kind).length;
  if (s.kind === "transit") return Math.floor(s.baseRent * (board.economy.transitMultipliers[n - 1] ?? 1));
  return 7 * (s.multipliers[n - 1] ?? s.multipliers[s.multipliers.length - 1] ?? 1);
}

export const activeOpponents = (view: GameState, me: PlayerId): number => view.players.filter((p) => p.status === "active" && p.id !== me).length;

/** Rough chance per round that some opponent lands on a given space. */
export const landingRate = (view: GameState, me: PlayerId): number => (activeOpponents(view, me) / boardOf(view).spaces.length) * 1.2;

/** Largest rent I could pay on one landing (§3.1 danger). */
export function danger(view: GameState, me: PlayerId): Money {
  const board = boardOf(view);
  let max = 0;
  for (const idx of boardSel.propertyIdxs(board)) {
    const ps = view.properties[idx];
    if (!ps || ps.owner === null || ps.owner === me || ps.mortgaged) continue;
    const owner = boardSel.findPlayer(view, ps.owner);
    if (!owner || owner.status !== "active") continue;
    max = Math.max(max, rentNow(view, idx));
  }
  return max;
}

export interface ReserveParams {
  reserveDanger: number;
  reserveMin: number;
  /** x starting cash. */
  reserveMax: number;
}

export function reserve(view: GameState, me: PlayerId, p: ReserveParams): Money {
  const hi = p.reserveMax * view.rules.startingCash;
  return Math.floor(Math.min(Math.max(p.reserveDanger * danger(view, me), p.reserveMin), Math.max(hi, p.reserveMin)));
}

export const cashOf = (view: GameState, me: PlayerId): Money => boardSel.findPlayer(view, me)?.cash ?? 0;

export const propertyAt = (view: GameState, idx: SpaceIdx): PropertySpace | null => boardSel.propertySpace(boardOf(view), idx);

export const priceOf = (view: GameState, idx: SpaceIdx): Money => propertyAt(view, idx)?.price ?? 0;

/** Release passes are worth a little: about the fine. */
export const passValue = (view: GameState): number => view.rules.cellFine;

/**
 * Trade value to me (§3.1): what I get minus what I give, in a world after the trade for
 * what I get and before it for what I give. Giving a partner a completed group costs
 * givePenalty x price unless I complete a group in the same trade.
 */
export function tradeValue(view: GameState, me: PlayerId, partner: PlayerId, myGive: TradeOffer, myGet: TradeOffer, givePenalty: number): number {
  const board = boardOf(view);
  const before = ownerIn(view);
  const after = ownerAfter(view, me, myGive.properties, partner, myGet.properties);
  let v = myGet.cash - myGive.cash + passValue(view) * (myGet.releasePasses.length - myGive.releasePasses.length);
  for (const i of myGet.properties) v += value(view, after, i, me);
  const mine = completesAnySet(board, before, after, me);
  for (const i of myGive.properties) {
    // Handing over a set: the penalty stands in for the blocking bonus, so it is not counted twice.
    const hands = handsSet(board, after, i, partner);
    v -= value(view, before, i, me, hands);
    if (hands && !mine) v -= givePenalty * priceOf(view, i);
  }
  return v;
}

/** The partner owns idx's whole group in the `after` world. */
export function handsSet(board: BoardDef, after: OwnerOf, idx: SpaceIdx, partner: PlayerId): boolean {
  const g = boardSel.groupOf(board, idx);
  return g !== null && ownsGroupIn(board, after, g, partner);
}

/** me owns a group in `after` that it did not own in `before`. */
export function completesAnySet(board: BoardDef, before: OwnerOf, after: OwnerOf, me: PlayerId): boolean {
  return groupsInOrder(board).some((g) => ownsGroupIn(board, after, g, me) && !ownsGroupIn(board, before, g, me));
}

/** Total value of what I give, for accept thresholds. */
export function giveValue(view: GameState, me: PlayerId, myGive: TradeOffer): number {
  const own = ownerIn(view);
  return myGive.cash + myGive.releasePasses.length * passValue(view) + myGive.properties.reduce((n, i) => n + value(view, own, i, me), 0);
}

export const round10 = (x: number): Money => Math.max(0, Math.floor(x / 10) * 10);

/** Offer from my side, oriented as the trade's give/get for `from`. */
export const EMPTY: TradeOffer = { cash: 0, properties: [], releasePasses: [] };
export const offer = (cash: Money, properties: SpaceIdx[] = []): TradeOffer => ({ cash: Math.max(0, Math.floor(cash)), properties: [...properties].sort((a, b) => a - b), releasePasses: [] });
