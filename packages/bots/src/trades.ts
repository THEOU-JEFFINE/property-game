// Trade proposals and replies (docs/stage3-design.md §3.3-3.5). Pure.
import { boardSel, offerError, type Command, type GameState, type PlayerId, type SpaceIdx, type Trade, type TradeOffer } from "@game/engine";
import {
  boardOf,
  cashOf,
  completes,
  completesAnySet,
  giveValue,
  groupsInOrder,
  groupStatus,
  handsSet,
  offer,
  ownerAfter,
  ownerIn,
  ownsGroupIn,
  priceOf,
  round10,
  tradeValue,
  value,
  EMPTY,
} from "./eval";
import type { StrategyParams } from "./params";
import type { BotMemo, JsonValue } from "./types";

// ---------- memo ----------

/** One proposed deal: round, what I offered net (my cash out minus cash in), and the ask id. */
interface DealRec {
  r: number;
  ask: number;
  at: string;
}

export interface Memo {
  deals: Record<string, DealRec>;
  /** Ask id ("<prompt key>#<step>") of the last proposal, so one prompt gets at most one. */
  proposed: string | null;
  /** Trades I already countered (one counter per trade). */
  countered: string[];
}

export function readMemo(m: BotMemo | null): Memo {
  const deals: Record<string, DealRec> = {};
  const raw = m?.["deals"];
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const k of Object.keys(raw).sort()) {
      const d = (raw as Record<string, JsonValue>)[k];
      if (d && typeof d === "object" && !Array.isArray(d)) {
        const o = d as Record<string, JsonValue>;
        if (typeof o["r"] === "number" && typeof o["ask"] === "number" && typeof o["at"] === "string") deals[k] = { r: o["r"], ask: o["ask"], at: o["at"] };
      }
    }
  }
  const p = m?.["proposed"];
  const c = m?.["countered"];
  return {
    deals,
    proposed: typeof p === "string" ? p : null,
    countered: Array.isArray(c) ? c.filter((x): x is string => typeof x === "string") : [],
  };
}

/** Plain JSON, pruned: deals older than 4 rounds and counters on closed trades go. */
export function writeMemo(view: GameState, m: Memo): BotMemo {
  const deals: Record<string, JsonValue> = {};
  for (const k of Object.keys(m.deals).sort()) {
    const d = m.deals[k]!;
    if (view.turn.round - d.r <= 4) deals[k] = { r: d.r, ask: d.ask, at: d.at };
  }
  return { deals, proposed: m.proposed, countered: m.countered.filter((id) => view.trades[id] !== undefined).sort() };
}

export const askId = (key: string, step: number): string => `${key}#${step}`;

// ---------- proposals ----------

export interface Deal {
  to: PlayerId;
  /** My side. */
  give: TradeOffer;
  get: TradeOffer;
  key: string;
  /** Net cash I offer (negative: I ask for cash). Higher is better for the partner. */
  ask: number;
}

const dealKey = (to: PlayerId, give: TradeOffer, get: TradeOffer): string => `${to}:${give.properties.join(",")}|${get.properties.join(",")}`;

const mkDeal = (to: PlayerId, give: TradeOffer, get: TradeOffer): Deal => ({ to, give, get, key: dealKey(to, give, get), ask: give.cash - get.cash });

/** Players I could propose to now, in seat order after me: active, connected, not in debt. */
function partners(view: GameState, me: PlayerId): PlayerId[] {
  const mine = boardSel.findPlayer(view, me);
  if (!mine) return [];
  return boardSel
    .seatOrderAfter(view, mine.seat)
    .filter((p) => p.status === "active" && p.conn.connected && !boardSel.inDebt(view, p.id))
    .map((p) => p.id);
}

function myOpenProposals(view: GameState, me: PlayerId): Trade[] {
  return boardSel.tradeIdsInOrder(view).map((id) => view.trades[id]!).filter((t) => t.from === me && t.status === "open");
}

/** offerError null and I can pay my side. */
function valid(view: GameState, me: PlayerId, d: Deal): boolean {
  if (d.give.cash > 0 && d.get.cash > 0) return false;
  if (d.give.cash > cashOf(view, me)) return false;
  return offerError(view, me, d.to, d.give, d.get) === null;
}

/** The streets of groups where I own all but one, with the missing idx and its owner. */
function nearSets(view: GameState, me: PlayerId): { group: string; missing: SpaceIdx; owner: PlayerId }[] {
  const board = boardOf(view);
  const own = ownerIn(view);
  const out: { group: string; missing: SpaceIdx; owner: PlayerId }[] = [];
  for (const g of groupsInOrder(board)) {
    const st = groupStatus(board, own, g, me);
    if (st.size < 2 || st.own !== st.size - 1 || st.others.length !== 1) continue;
    const missing = st.members.find((i) => own(i) !== me)!;
    out.push({ group: g, missing, owner: own(missing)! });
  }
  return out;
}

/** I hold idx, and it sits in a group I own fully or need one more of. */
function keepsForMe(view: GameState, me: PlayerId, idx: SpaceIdx): boolean {
  const board = boardOf(view);
  const g = boardSel.groupOf(board, idx);
  if (g === null) return false;
  const st = groupStatus(board, ownerIn(view), g, me);
  return st.own >= st.size - 1;
}

/**
 * Cash for an offer that rises after each rejection: start, then +step per later round, up to
 * cap. A re-ask under the same prompt and step keeps its price; null = already asked this round.
 */
function escalated(view: GameState, memo: Memo, key: string, ask: string, start: number, step: number, cap: number): number | null {
  const prev = memo.deals[key];
  if (!prev) return round10(start);
  if (prev.at === ask) return prev.ask;
  if (prev.r === view.turn.round) return null;
  return round10(Math.min(cap, prev.ask + step));
}

/** Groups of 3+ where getting Q's lone piece takes me to all but one (consolidation). */
function advanceDeals(view: GameState, me: PlayerId, q: PlayerId, spendable: number, memo: Memo, ask: string, withCash: boolean): Deal[] {
  const board = boardOf(view);
  const own = ownerIn(view);
  const swaps: Deal[] = [];
  const buys: Deal[] = [];
  // My lone pieces that would take Q to all but one (or all) of their group.
  const forQ = boardSel.ownedBy(view, me).filter((n) => {
    const g = boardSel.groupOf(board, n);
    if (g === null) return false;
    const mine = groupStatus(board, own, g, me);
    const theirs = groupStatus(board, own, g, q);
    return mine.own === 1 && theirs.own >= 1 && theirs.own + 1 >= theirs.size - 1;
  });
  for (const g of groupsInOrder(board)) {
    const st = groupStatus(board, own, g, me);
    if (st.size < 3 || st.own < 1 || st.own + 1 !== st.size - 1) continue;
    const theirs = st.members.filter((i) => own(i) === q);
    if (theirs.length !== 1) continue;
    const m = theirs[0]!;
    for (const n of forQ) {
      if (boardSel.groupOf(board, n) === g) continue;
      const diff = priceOf(view, m) - priceOf(view, n);
      swaps.push(mkDeal(q, offer(Math.max(0, diff), [n]), offer(Math.max(0, -diff), [m])));
    }
    if (!withCash) continue;
    const p = priceOf(view, m);
    const cash = escalated(view, memo, dealKey(q, offer(0), offer(0, [m])), ask, 1.2 * p, 0.1 * p, 1.8 * p);
    if (cash !== null && cash <= spendable) buys.push(mkDeal(q, offer(cash), offer(0, [m])));
  }
  return [...swaps, ...buys];
}

/** setCompleter (§3.4): swap or buy the one street that completes my group, then consolidate. */
export function setSwapDeals(view: GameState, me: PlayerId, spendable: number, memo: Memo, ask: string): Deal[] {
  const board = boardOf(view);
  const own = ownerIn(view);
  const ok = new Set(partners(view, me));
  const busy = new Set(myOpenProposals(view, me).map((t) => t.to));
  const out: Deal[] = [];
  for (const ns of nearSets(view, me)) {
    const q = ns.owner;
    if (!ok.has(q) || busy.has(q)) continue;
    const m = ns.missing;
    const want = value(view, ownerAfter(view, me, [], q, [m]), m, me);
    // Best property to give: the one Q values most, that I do not need myself.
    let best: { idx: SpaceIdx; v: number } | null = null;
    for (const x of boardSel.ownedBy(view, me)) {
      if (keepsForMe(view, me, x) || boardSel.groupOf(board, x) === ns.group) continue;
      const v = value(view, ownerAfter(view, me, [x], q, [m]), x, q);
      if (!best || v > best.v) best = { idx: x, v };
    }
    if (best) {
      const cash = Math.min(round10(want - value(view, own, best.idx, me)), round10(spendable));
      out.push(mkDeal(q, offer(cash, [best.idx]), offer(0, [m])));
    }
    // Cash only: 1.6 x price, raised by 0.25 x price per later round up to 4 x price.
    const p = priceOf(view, m);
    const cash = escalated(view, memo, dealKey(q, offer(0), offer(0, [m])), ask, 1.6 * p, 0.25 * p, 4 * p);
    if (cash !== null && cash <= spendable) out.push(mkDeal(q, offer(cash), offer(0, [m])));
  }
  for (const q of partners(view, me)) if (!busy.has(q)) out.push(...advanceDeals(view, me, q, spendable, memo, ask, false));
  return out;
}

/** trader (§3.5): two-way completions, buying toward a set, consolidating, selling a blocker. */
export function marketDeals(view: GameState, me: PlayerId, spendable: number, memo: Memo, ask: string): Deal[] {
  const board = boardOf(view);
  const own = ownerIn(view);
  const busy = new Set(myOpenProposals(view, me).map((t) => t.to));
  const two: Deal[] = [];
  const buy: Deal[] = [];
  const adv: Deal[] = [];
  const sell: Deal[] = [];
  const near = nearSets(view, me);
  for (const q of partners(view, me)) {
    if (busy.has(q)) continue;
    const qCash = cashOf(view, q);
    // What Q needs from me: idx n where Q owns the rest of n's group.
    const theyNeed = boardSel.ownedBy(view, me).filter((n) => completes(board, own, n, q));
    for (const ns of near.filter((x) => x.owner === q)) {
      const m = ns.missing;
      for (const n of theyNeed) {
        const diff = priceOf(view, m) - priceOf(view, n);
        two.push(mkDeal(q, offer(Math.max(0, diff), [n]), offer(Math.max(0, -diff), [m])));
      }
      // 1.3 x price, raised by 10% of price per later round, up to 2.2 x price.
      const p = priceOf(view, m);
      const cash = escalated(view, memo, dealKey(q, offer(0), offer(0, [m])), ask, 1.3 * p, 0.1 * p, 2.2 * p);
      if (cash !== null && cash <= spendable) buy.push(mkDeal(q, offer(cash), offer(0, [m])));
    }
    adv.push(...advanceDeals(view, me, q, spendable, memo, ask, true));
    for (const n of theyNeed) {
      // A blocker for Q in a group I am not building: sell it for 1.5 x list price.
      const g = boardSel.groupOf(board, n)!;
      if (ownsGroupIn(board, own, g, me)) continue;
      const cash = round10(1.5 * priceOf(view, n));
      if (cash <= qCash) sell.push(mkDeal(q, offer(0, [n]), offer(cash)));
    }
  }
  return [...two, ...buy, ...adv, ...sell];
}

/** The first deal I may propose now, given the memo's rules; with the updated memo. */
export function pickDeal(view: GameState, me: PlayerId, deals: readonly Deal[], memo: Memo, ask: string, window: number, unlessDearer: boolean): Deal | null {
  for (const d of deals) {
    if (!valid(view, me, d)) continue;
    const rec = memo.deals[d.key];
    if (rec && rec.at !== ask && view.turn.round - rec.r < window && !(unlessDearer && d.ask > rec.ask)) continue;
    return d;
  }
  return null;
}

export function proposeCmd(d: Deal): Command {
  return { type: "ProposeTrade", to: d.to, give: d.give, get: d.get };
}

export function recordDeal(view: GameState, memo: Memo, d: Deal, ask: string): Memo {
  return { ...memo, deals: { ...memo.deals, [d.key]: { r: view.turn.round, ask: d.ask, at: ask } }, proposed: ask };
}

// ---------- replies ----------

/** My side of a trade. */
export function sides(t: Trade, me: PlayerId): { give: TradeOffer; get: TradeOffer; partner: PlayerId } {
  return me === t.from ? { give: t.give, get: t.get, partner: t.to } : { give: t.get, get: t.give, partner: t.from };
}

/** Does accepting hand the partner a group while I get none? */
export function handsSetForNothing(view: GameState, me: PlayerId, t: Trade): boolean {
  const board = boardOf(view);
  const { give, get, partner } = sides(t, me);
  const after = ownerAfter(view, me, give.properties, partner, get.properties);
  const hands = give.properties.some((i) => handsSet(board, after, i, partner));
  return hands && !completesAnySet(board, ownerIn(view), after, me);
}

export function acceptable(view: GameState, me: PlayerId, t: Trade, p: StrategyParams, reserveNow: number): { ok: boolean; short: number } {
  const { give, get, partner } = sides(t, me);
  const tv = tradeValue(view, me, partner, give, get, p.givePenalty);
  const need = p.acceptMargin * giveValue(view, me, give);
  if (p.guardSets && handsSetForNothing(view, me, t)) return { ok: false, short: Infinity };
  const completesMine = completesAnySet(boardOf(view), ownerIn(view), ownerAfter(view, me, give.properties, partner, get.properties), me);
  const cashAfter = cashOf(view, me) - give.cash + get.cash;
  if (give.cash > 0 && cashAfter < (completesMine ? 0 : reserveNow)) return { ok: false, short: Infinity };
  return { ok: tv >= need, short: need - tv };
}

/** Same items, with `more` extra cash coming my way. null if not valid now. */
export function counterFor(view: GameState, me: PlayerId, t: Trade, more: number): Command | null {
  const give = { ...t.give, properties: [...t.give.properties], releasePasses: [...t.give.releasePasses] };
  const get = { ...t.get, properties: [...t.get.properties], releasePasses: [...t.get.releasePasses] };
  // give.cash flows from -> to; get.cash flows to -> from. incoming is the cash I receive,
  // outgoing the cash I pay: pay less first, then ask for more.
  const [incoming, outgoing] = me === t.to ? [give, get] : [get, give];
  const m = Math.ceil(more / 10) * 10;
  const cut = Math.min(outgoing.cash, m);
  outgoing.cash -= cut;
  incoming.cash += m - cut;
  const partner = me === t.from ? t.to : t.from;
  const pays = me === t.from ? give.cash : get.cash;
  const theyPay = me === t.from ? get.cash : give.cash;
  if (pays > cashOf(view, me) || theyPay > cashOf(view, partner)) return null;
  if (offerError(view, t.from, t.to, give, get) !== null) return null;
  return { type: "CounterTrade", tradeId: t.id, revision: t.revision, give, get };
}

export { EMPTY };
