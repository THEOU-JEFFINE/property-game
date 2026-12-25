// Group C: trades. See docs/stage2-design.md §5.16.
import { findPlayer, groupHasBuildings, groupOf, inGame, ownedBy, propertySpace, seatOrderAfter, tradeIdsInOrder } from "../board";
import { MAX_OPEN_TRADES } from "../constants";
import { deadlineBase, transfer, type LegalFn, type PlayerHandler } from "../flow";
import { reject, type Tx } from "../tx";
import type { Command, GameState, PlayerId, SpaceIdx, Trade, TradeId, TradeOffer } from "../types";
import { mortgageValue } from "../economy/mortgage";
import { hasDebt } from "./debt";
import { openMortgageTransfer } from "./mortgageTransfer";

/** A plain copy (no extra keys from the wire, no shared arrays). */
const copyOffer = (o: TradeOffer): TradeOffer => ({ cash: o.cash, properties: [...o.properties], releasePasses: [...o.releasePasses] });

function sideError(state: GameState, owner: PlayerId, o: TradeOffer, label: string): string | null {
  const board = state.board!;
  const p = findPlayer(state, owner)!;
  for (const idx of o.properties) {
    const s = Number.isInteger(idx) ? propertySpace(board, idx) : null;
    if (!s) return `${label}: ${idx} is not a property`;
    const st = state.properties[idx]!;
    if (st.owner !== owner) return `${label}: ${idx} is not theirs`;
    if (st.lockedBy) return `${label}: ${idx} is locked`;
    const g = groupOf(board, idx);
    if (g !== null && groupHasBuildings(state, board, g)) return `${label}: ${idx} has buildings in its group`;
  }
  for (const c of o.releasePasses) if (!p.releasePasses.includes(c)) return `${label}: release pass ${c} not held`;
  return null;
}

/**
 * A side with an open debt may only trade to raise funds: it gives no cash, and for any
 * property or pass it gives it must receive cash, at least what liquidating the properties
 * would raise. So a debtor cannot hand the estate to a friend before the debt falls due.
 */
function debtorSideError(state: GameState, owner: PlayerId, give: TradeOffer, get: TradeOffer, label: string): string | null {
  if (!hasDebt(state, owner)) return null;
  if (give.cash > 0) return `${label}: in debt, cash goes to the debt`;
  if (give.properties.length + give.releasePasses.length === 0) return null;
  let floor = 0;
  for (const idx of give.properties) {
    const s = propertySpace(state.board!, idx)!;
    if (!state.properties[idx]!.mortgaged) floor += mortgageValue(s);
  }
  if (get.cash === 0 || get.cash < floor) return `${label}: in debt, must receive at least ${Math.max(1, floor)} cash`;
  return null;
}

const hasDup = (xs: readonly unknown[]): boolean => new Set(xs).size !== xs.length;

/** Why this offer pair cannot be made between from and to now (asset checks only, no cash check), or null. */
export function offerError(state: GameState, from: PlayerId, to: PlayerId, give: TradeOffer, get: TradeOffer): string | null {
  if (!inGame(state) || !state.board) return "not in a game";
  if (from === to) return "cannot trade with yourself";
  for (const id of [from, to]) {
    const p = findPlayer(state, id);
    if (!p) return `no player ${id}`;
    if (p.status !== "active") return `${id} is out of the game`;
    if (!p.conn.connected) return `${id} is offline`;
  }
  for (const c of [give.cash, get.cash]) if (!Number.isInteger(c) || c < 0) return "cash must be a whole number >= 0";
  if (give.cash > 0 && get.cash > 0) return "cash on one side only";
  const items = give.properties.length + get.properties.length + give.releasePasses.length + get.releasePasses.length;
  if (items === 0) return "a trade needs at least one property or release pass";
  if (hasDup([...give.properties, ...get.properties])) return "a property is listed twice";
  if (hasDup([...give.releasePasses, ...get.releasePasses])) return "a release pass is listed twice";
  return (
    sideError(state, from, give, "give") ??
    sideError(state, to, get, "get") ??
    debtorSideError(state, from, give, get, "give") ??
    debtorSideError(state, to, get, give, "get")
  );
}

/**
 * Why an open trade can no longer execute on assets (owner changed, buildings in a group,
 * locked, pass not held, a party offline or not active), or null. Cash is not checked here.
 */
export function invalidTradeReason(state: GameState, trade: Trade): string | null {
  return offerError(state, trade.from, trade.to, trade.give, trade.get);
}

/** Run by finalize: TradeUpdated{status: 'void'} for every open trade with an invalidTradeReason, in id order. */
export function voidInvalidTrades(tx: Tx): void {
  for (const id of tradeIdsInOrder(tx.state)) {
    const t = tx.state.trades[id];
    if (t && invalidTradeReason(tx.state, t) !== null) tx.emit({ e: "TradeUpdated", trade: { ...t, status: "void" } });
  }
}

/** Trade deadline due: TradeUpdated{status: 'expired'}. */
export function expireTrade(tx: Tx, tradeId: TradeId): void {
  const t = tx.state.trades[tradeId];
  if (t) tx.emit({ e: "TradeUpdated", trade: { ...t, status: "expired" } });
}

const openAsFrom = (state: GameState, player: PlayerId): number => tradeIdsInOrder(state).filter((id) => state.trades[id]!.from === player).length;

function inGameOrReject(tx: Tx): void {
  if (!inGame(tx.state)) reject("ILLEGAL_PHASE", "not in a game");
}

/**
 * The open trade, checked in this order: exists, actor is a party (with privateTrades a
 * non-party gets the same STALE as for an unknown id, so nothing about the trade leaks),
 * then the revision, then expiry.
 */
function liveTrade(tx: Tx, actor: PlayerId, tradeId: TradeId, revision?: number): Trade {
  const t = tx.state.trades[tradeId];
  if (!t) reject("STALE", "that trade is closed");
  if (actor !== t.from && actor !== t.to) {
    if (tx.state.rules.privateTrades) reject("STALE", "that trade is closed");
    reject("INVALID_TRADE", "not your trade");
  }
  if (revision !== undefined && t.revision !== revision) reject("STALE", `trade is at revision ${t.revision}`);
  if (revision !== undefined && tx.now >= t.expiresAt) reject("STALE", "that trade has expired");
  return t;
}

/** Cash check for the side the actor pays. */
function ownCashOk(tx: Tx, actor: PlayerId, from: PlayerId, give: TradeOffer, get: TradeOffer): boolean {
  const pays = actor === from ? give.cash : get.cash;
  return tx.player(actor).cash >= pays;
}

export const decideProposeTrade: PlayerHandler<"ProposeTrade"> = (tx, actor, cmd) => {
  inGameOrReject(tx);
  const err = offerError(tx.state, actor.id, cmd.to, cmd.give, cmd.get);
  if (err) reject("INVALID_TRADE", err);
  if (cmd.give.cash > actor.cash) reject("INSUFFICIENT_FUNDS", "not enough cash for this offer");
  if (openAsFrom(tx.state, actor.id) >= MAX_OPEN_TRADES) reject("LIMIT_REACHED", `at most ${MAX_OPEN_TRADES} open trades`);
  tx.emit({
    e: "TradeUpdated",
    trade: {
      id: tx.newId("T"),
      revision: 1,
      from: actor.id,
      to: cmd.to,
      give: copyOffer(cmd.give),
      get: copyOffer(cmd.get),
      lastActor: actor.id,
      status: "open",
      expiresAt: deadlineBase(tx) + tx.state.rules.timers.tradeTtlMs,
    },
  });
};

export const decideCounterTrade: PlayerHandler<"CounterTrade"> = (tx, actor, cmd) => {
  inGameOrReject(tx);
  const t = liveTrade(tx, actor.id, cmd.tradeId, cmd.revision);
  const err = offerError(tx.state, t.from, t.to, cmd.give, cmd.get);
  if (err) reject("INVALID_TRADE", err);
  if (!ownCashOk(tx, actor.id, t.from, cmd.give, cmd.get)) reject("INSUFFICIENT_FUNDS", "not enough cash for this offer");
  tx.emit({
    e: "TradeUpdated",
    trade: {
      ...t,
      revision: t.revision + 1,
      give: copyOffer(cmd.give),
      get: copyOffer(cmd.get),
      lastActor: actor.id,
      expiresAt: deadlineBase(tx) + tx.state.rules.timers.tradeTtlMs,
    },
  });
};

/** Why accepting would fail on cash, or null. */
function cashShort(state: GameState, t: Trade): boolean {
  return findPlayer(state, t.from)!.cash < t.give.cash || findPlayer(state, t.to)!.cash < t.get.cash;
}

export const decideAcceptTrade: PlayerHandler<"AcceptTrade"> = (tx, actor, cmd) => {
  inGameOrReject(tx);
  const t = liveTrade(tx, actor.id, cmd.tradeId, cmd.revision);
  if (actor.id === t.lastActor) reject("INVALID_TRADE", "you made this offer; the other side accepts");
  const err = invalidTradeReason(tx.state, t);
  if (err) reject("INVALID_TRADE", err);
  if (cashShort(tx.state, t)) reject("INSUFFICIENT_FUNDS", "a side cannot pay its cash");
  executeTrade(tx, t);
};

function executeTrade(tx: Tx, t: Trade): void {
  const reason = `trade:${t.id}`;
  tx.emit({ e: "TradeUpdated", trade: { ...t, status: "accepted" } });
  transfer(tx, t.from, t.to, t.give.cash, reason);
  transfer(tx, t.to, t.from, t.get.cash, reason);
  for (const idx of t.give.properties) tx.emit({ e: "OwnershipTransferred", idx, from: t.from, to: t.to });
  for (const idx of t.get.properties) tx.emit({ e: "OwnershipTransferred", idx, from: t.to, to: t.from });
  for (const cardId of t.give.releasePasses) tx.emit({ e: "ReleasePassTransferred", cardId, from: t.from, to: t.to });
  for (const cardId of t.get.releasePasses) tx.emit({ e: "ReleasePassTransferred", cardId, from: t.to, to: t.from });
  tx.emit({ e: "TradeExecuted", tradeId: t.id, revision: t.revision });
  openMortgageTransfer(tx, t.from, t.get.properties);
  openMortgageTransfer(tx, t.to, t.give.properties);
}

export const decideRejectTrade: PlayerHandler<"RejectTrade"> = (tx, actor, cmd) => {
  inGameOrReject(tx);
  const t = liveTrade(tx, actor.id, cmd.tradeId);
  if (actor.id !== t.to) reject("INVALID_TRADE", "only the receiver can reject");
  tx.emit({ e: "TradeUpdated", trade: { ...t, status: "rejected" } });
};

export const decideWithdrawTrade: PlayerHandler<"WithdrawTrade"> = (tx, actor, cmd) => {
  inGameOrReject(tx);
  const t = liveTrade(tx, actor.id, cmd.tradeId);
  if (actor.id !== t.from) reject("INVALID_TRADE", "only the proposer can withdraw");
  tx.emit({ e: "TradeUpdated", trade: { ...t, status: "withdrawn" } });
};

/** Partner's cheapest property that could be traded now (ties: lowest idx), or null. */
function cheapestTradable(state: GameState, from: PlayerId, partner: PlayerId): { idx: SpaceIdx; price: number } | null {
  const none: TradeOffer = { cash: 0, properties: [], releasePasses: [] };
  let best: { idx: SpaceIdx; price: number } | null = null;
  for (const idx of ownedBy(state, partner)) {
    const price = propertySpace(state.board!, idx)!.price;
    if (best && price >= best.price) continue;
    if (offerError(state, from, partner, { ...none, cash: price }, { ...none, properties: [idx] }) === null) best = { idx, price };
  }
  return best;
}

/** The same items, asking 1 more cash for this player; null if that offer is not valid now. */
function cannedCounter(state: GameState, player: PlayerId, t: Trade): Command | null {
  const give = copyOffer(t.give);
  const get = copyOffer(t.get);
  // give.cash flows from -> to, get.cash flows to -> from.
  const [mine, theirs] = player === t.to ? [give, get] : [get, give];
  if (theirs.cash > 0) theirs.cash -= 1;
  else mine.cash += 1;
  if (offerError(state, t.from, t.to, give, get) !== null) return null;
  const pays = player === t.from ? give.cash : get.cash;
  if (findPlayer(state, player)!.cash < pays) return null;
  return { type: "CounterTrade", tradeId: t.id, revision: t.revision, give, get };
}

/** Price the canned offer pays for a release pass. */
const PASS_OFFER = 50;

/**
 * Accept/Reject/Withdraw and a canned CounterTrade for open trades, plus at most one canned
 * ProposeTrade per partner: their release pass if they hold one, else their cheapest
 * tradable property (§5.16).
 */
export const legalTrade: LegalFn = (state, player, now) => {
  if (!inGame(state) || player.status !== "active") return [];
  const out: Command[] = [];
  for (const id of tradeIdsInOrder(state)) {
    const t = state.trades[id]!;
    if (t.from !== player.id && t.to !== player.id) continue;
    if (t.lastActor !== player.id && now < t.expiresAt && invalidTradeReason(state, t) === null && !cashShort(state, t)) {
      out.push({ type: "AcceptTrade", tradeId: id, revision: t.revision });
    }
    if (t.lastActor !== player.id && now < t.expiresAt && player.conn.connected) {
      const c = cannedCounter(state, player.id, t);
      if (c) out.push(c);
    }
    if (t.to === player.id) out.push({ type: "RejectTrade", tradeId: id });
    else out.push({ type: "WithdrawTrade", tradeId: id });
  }
  if (!player.conn.connected || openAsFrom(state, player.id) >= MAX_OPEN_TRADES) return out;
  const busy = new Set(tradeIdsInOrder(state).map((id) => state.trades[id]!).filter((t) => t.from === player.id).map((t) => t.to));
  for (const partner of seatOrderAfter(state, player.seat)) {
    if (partner.status !== "active" || !partner.conn.connected || busy.has(partner.id)) continue;
    const pass = partner.releasePasses[0];
    const none: TradeOffer = { cash: 0, properties: [], releasePasses: [] };
    if (pass !== undefined && player.cash >= PASS_OFFER) {
      const give = { ...none, cash: PASS_OFFER };
      const get = { ...none, releasePasses: [pass] };
      if (offerError(state, player.id, partner.id, give, get) === null) {
        out.push({ type: "ProposeTrade", to: partner.id, give, get });
        continue;
      }
    }
    const pick = cheapestTradable(state, player.id, partner.id);
    if (!pick || pick.price > player.cash) continue;
    out.push({
      type: "ProposeTrade",
      to: partner.id,
      give: { cash: pick.price, properties: [], releasePasses: [] },
      get: { cash: 0, properties: [pick.idx], releasePasses: [] },
    });
  }
  return out;
};
