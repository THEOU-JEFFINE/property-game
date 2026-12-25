// Group B: auctions (one at a time; bankruptcy lots wait in state.auctionQueue). See docs/stage2-design.md §5.9.
import { currentAuction } from "../board";
import { deadlineBase, type LegalFn, type PlayerHandler } from "../flow";
import { charge, hasDebt } from "../deals/debt";
import { reject, type Tx } from "../tx";
import type { Auction, AuctionId, GameState, Player, PlayerId, SpaceIdx } from "../types";

/** Players who may bid on a new lot: active, connected, no open debt, seat order. */
function eligibleNow(state: GameState): PlayerId[] {
  return [...state.players]
    .sort((a, b) => a.seat - b.seat)
    .filter((p) => p.status === "active" && p.conn.connected && !hasDebt(state, p.id))
    .map((p) => p.id);
}

/**
 * Start an auction for an unowned lot. eligible = active, connected players with no open
 * debt (deals/debt hasDebt), in seat order. bids = []. endsAt = now + auctionMs, hardEndAt = now + auctionMaxMs. If an
 * auction is already running, append the lot to auctionQueue instead (AuctionQueued). No
 * eligible players: nothing happens (the lot stays unowned).
 */
export function startAuction(tx: Tx, idx: SpaceIdx): void {
  const s = tx.state;
  const running = currentAuction(s);
  if (running) {
    if (running.lot.idx !== idx && !s.auctionQueue.includes(idx)) tx.emit({ e: "AuctionQueued", lots: [...s.auctionQueue, idx] });
    return;
  }
  const p = s.properties[idx];
  const eligible = eligibleNow(s);
  if (!p || p.owner !== null || p.lockedBy || eligible.length === 0) {
    // Nobody can bid (or the lot is gone): it stays unowned; a queued lot leaves the queue.
    if (s.auctionQueue.includes(idx)) tx.emit({ e: "AuctionQueued", lots: s.auctionQueue.filter((i) => i !== idx) });
    return;
  }
  const t = s.rules.timers;
  const base = deadlineBase(tx);
  tx.emit({
    e: "AuctionStarted",
    auction: {
      id: tx.newId("A"),
      lot: { kind: "property", idx },
      eligible,
      passed: [],
      high: null,
      bids: [],
      startedAt: base,
      endsAt: base + t.auctionMs,
      hardEndAt: base + t.auctionMaxMs,
    },
  });
}

/** Start queued lots until one is running or the queue is empty. Each step starts a lot or drops it. */
function startQueued(tx: Tx): void {
  while (!currentAuction(tx.state) && tx.state.auctionQueue.length > 0) startAuction(tx, tx.state.auctionQueue[0]!);
}

/**
 * AuctionEnded; the winner pays via deals/debt charge(winner, [{to: 'bank', amount}]) and
 * gets PropertyBought{price: amount}. Then start the next queued lot, if any.
 */
export function closeAuction(tx: Tx, auctionId: AuctionId): void {
  const a = currentAuction(tx.state);
  if (!a || a.id !== auctionId) return;
  const winner = a.high?.by ?? null;
  const amount = a.high?.amount ?? 0;
  tx.emit({ e: "AuctionEnded", auctionId, winner, amount });
  if (winner !== null) {
    tx.emit({ e: "PropertyBought", player: winner, idx: a.lot.idx, price: amount });
    charge(tx, winner, [{ to: "bank", amount }], "auction");
  }
  startQueued(tx);
}

/** Every eligible player other than the high bidder has passed (all of them when there is no bid): close now. */
function closeIfDone(tx: Tx): void {
  const a = currentAuction(tx.state);
  if (!a) return;
  if (a.eligible.filter((p) => p !== a.high?.by).every((p) => a.passed.includes(p))) closeAuction(tx, a.id);
}

/**
 * A player is out (bankrupt or removed): drop them from eligible and passed, drop their bids.
 * If they were high: high = the best remaining bid (bids are rising, so the last one left;
 * null if none), passed = [] (everyone left may bid again), endsAt = max(endsAt, min(now +
 * auctionExtendMs, hardEndAt)). One AuctionUpdated. Then the early-close check. Never rejects.
 */
export function removeFromAuction(tx: Tx, player: PlayerId): void {
  const a = currentAuction(tx.state);
  if (!a || (!a.eligible.includes(player) && !a.bids.some((b) => b.by === player))) return;
  const bids = a.bids.filter((b) => b.by !== player);
  const next: Auction = { ...a, eligible: a.eligible.filter((p) => p !== player), passed: a.passed.filter((p) => p !== player), bids };
  if (a.high?.by === player) {
    const last = bids[bids.length - 1];
    next.high = last ? { ...last } : null;
    next.passed = [];
    next.endsAt = Math.max(a.endsAt, Math.min(deadlineBase(tx) + tx.state.rules.timers.auctionExtendMs, a.hardEndAt));
  }
  tx.emit({ e: "AuctionUpdated", auction: next });
  closeIfDone(tx);
}

/** May this player still bid or pass (eligible, not passed, not high)? Bidding also needs no open debt. */
function canAct(a: Auction, player: PlayerId): boolean {
  return a.eligible.includes(player) && !a.passed.includes(player) && a.high?.by !== player;
}

/**
 * Auto-pass (a disconnect, D2): if the player is eligible in the current auction, has not
 * passed and is not the high bidder, AuctionPassed and the early-close check. Else nothing.
 * The caller adds the AFK strike. Never rejects.
 */
export function passNow(tx: Tx, player: PlayerId): void {
  const a = currentAuction(tx.state);
  if (!a || !a.eligible.includes(player) || a.passed.includes(player) || a.high?.by === player) return;
  tx.emit({ e: "AuctionPassed", auctionId: a.id, by: player });
  closeIfDone(tx);
}

/** STALE and AUCTION_CLOSED checks shared by bid and pass, then the actor check (INVALID). */
function openAuctionFor(tx: Tx, actor: Player, auctionId: AuctionId): Auction {
  const a = currentAuction(tx.state);
  if (!a || a.id !== auctionId) reject("STALE", "that auction is over");
  if (tx.now >= a.endsAt) reject("AUCTION_CLOSED", "bidding has closed");
  if (!canAct(a, actor.id)) reject("INVALID", a.high?.by === actor.id ? "you are the high bidder" : "you cannot act in this auction");
  return a;
}

/** Check order: auction on stack with this id (else STALE), now < endsAt (else AUCTION_CLOSED), eligible and not passed (INVALID), amount >= minBid (else OUTBID), amount <= cash (INSUFFICIENT_FUNDS). Anti-snipe extends endsAt. */
export const decidePlaceBid: PlayerHandler<"PlaceBid"> = (tx, actor, cmd) => {
  const a = openAuctionFor(tx, actor, cmd.auctionId);
  if (hasDebt(tx.state, actor.id)) reject("INVALID", "pay your debt before bidding");
  if (!Number.isInteger(cmd.amount)) reject("INVALID", "bids are whole amounts");
  if (cmd.amount < minBid(a.high, tx.state.rules.auctionMinIncrement)) reject("OUTBID", "bid too low");
  if (cmd.amount > actor.cash) reject("INSUFFICIENT_FUNDS", "you cannot cover that bid");
  const ext = tx.state.rules.timers.auctionExtendMs;
  // Anti-snipe: a late bid leaves at least ext on the clock, never past the hard cap.
  const endsAt = a.endsAt - tx.now < ext ? Math.max(a.endsAt, Math.min(tx.now + ext, a.hardEndAt)) : a.endsAt;
  tx.emit({ e: "BidPlaced", auctionId: a.id, by: actor.id, amount: cmd.amount, endsAt });
  closeIfDone(tx);
};

export const decidePassAuction: PlayerHandler<"PassAuction"> = (tx, actor, cmd) => {
  const a = openAuctionFor(tx, actor, cmd.auctionId);
  tx.emit({ e: "AuctionPassed", auctionId: a.id, by: actor.id });
  closeIfDone(tx);
};

/** Minimum next bid: auctionMinIncrement when no bid, else high + auctionMinIncrement. */
export function minBid(high: { amount: number } | null, increment: number): number {
  return high ? high.amount + increment : increment;
}

/** PlaceBid at minBid (if affordable) and PassAuction for eligible players who have not passed. */
export const legalAuction: LegalFn = (state, player, now) => {
  const a = currentAuction(state);
  if (!a || now >= a.endsAt || !canAct(a, player.id)) return [];
  const amount = minBid(a.high, state.rules.auctionMinIncrement);
  return [
    ...(amount <= player.cash && !hasDebt(state, player.id) ? [{ type: "PlaceBid" as const, auctionId: a.id, amount }] : []),
    { type: "PassAuction" as const, auctionId: a.id },
  ];
};
