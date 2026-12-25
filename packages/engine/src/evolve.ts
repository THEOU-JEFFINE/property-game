// evolve: the only way state changes. Core: implemented, not owned by a group.
// Pure, total, no RNG, no clock. Never throws on unknown players, trades, debts or
// auctions (a viewer may never have seen them), and works on projected states.
import { isPropertySpace } from "./board";
import type { Auction, Debt, DeckKind, GameEvent, GameState, Interrupt, Player, PlayerId, PropertyState, SpaceIdx } from "./types";

function assertNever(x: never): never {
  throw new Error(`unhandled event ${JSON.stringify(x)}`);
}

function withPlayer(state: GameState, id: PlayerId, f: (p: Player) => Player): GameState {
  const i = state.players.findIndex((p) => p.id === id);
  if (i < 0) return state;
  const players = state.players.slice();
  players[i] = f(players[i]!);
  return { ...state, players };
}

function withProp(state: GameState, idx: SpaceIdx, f: (p: PropertyState) => PropertyState): GameState {
  const p = state.properties[idx];
  if (!p) return state;
  return { ...state, properties: { ...state.properties, [idx]: f(p) } };
}

/** Raise nextNo past an engine id like "T12". */
function bumpNo(state: GameState, id: string): GameState {
  const m = /^[TAD]([0-9]+)$/.exec(id);
  if (!m) return state;
  const n = Number(m[1]) + 1;
  return n > state.nextNo ? { ...state, nextNo: n } : state;
}

/** Non-auction interrupts pushed while an auction is on top go just below it. */
export function insertInterrupt(pending: readonly Interrupt[], it: Interrupt): Interrupt[] {
  const top = pending[pending.length - 1];
  if (top && top.kind === "auction" && it.kind !== "auction") return [...pending.slice(0, -1), it, top];
  return [...pending, it];
}

function mapAuction(state: GameState, id: string, f: (a: Auction) => Auction): GameState {
  let hit = false;
  const pending = state.pending.map((it) => {
    if (it.kind !== "auction" || it.auction.id !== id) return it;
    hit = true;
    return { ...it, auction: f(it.auction) };
  });
  return hit ? { ...state, pending } : state;
}

function mapDebt(state: GameState, id: string, f: (d: Debt) => Debt): GameState {
  let hit = false;
  const pending = state.pending.map((it) => {
    if (it.kind !== "debt" || it.debt.id !== id) return it;
    hit = true;
    return { ...it, debt: f(it.debt) };
  });
  return hit ? { ...state, pending } : state;
}

function deckOfCard(state: GameState, cardId: string): DeckKind | null {
  const b = state.board;
  if (!b) return null;
  if (b.decks.deckA.some((c) => c.id === cardId)) return "deckA";
  if (b.decks.deckB.some((c) => c.id === cardId)) return "deckB";
  return null;
}

/** Copy without lockedBy (no undefined keys in state, so JSON round-trips deep-equal). */
function unlocked(p: PropertyState): PropertyState {
  const { lockedBy: _drop, ...rest } = p;
  return rest;
}

/** Copy of a debt without undefined optional keys. */
function cleanDebt(d: Debt): Debt {
  const { frozenRemainingMs, ...rest } = d;
  return frozenRemainingMs === undefined ? rest : { ...rest, frozenRemainingMs };
}

function setLock(state: GameState, idxs: readonly SpaceIdx[], lock: NonNullable<PropertyState["lockedBy"]>): GameState {
  let s = state;
  for (const i of idxs) s = withProp(s, i, (p) => ({ ...p, lockedBy: { ...lock } }));
  return s;
}

function unlockRef(state: GameState, kind: "auction" | "mortgageTransfer", ref: string): GameState {
  let s = state;
  for (const k of Object.keys(state.properties)) {
    const p = state.properties[Number(k)]!;
    if (p.lockedBy && p.lockedBy.kind === kind && p.lockedBy.ref === ref) s = withProp(s, Number(k), unlocked);
  }
  return s;
}

/**
 * Shift every room-time deadline by d (GameResumed, TimersRebased). With pausedSince (a
 * resume), a player's conn.since and removeAt shift only by the part of the pause after
 * their last connection change: a disconnect during the pause gets no extra time, and the
 * reconnect timer counts only unpaused time. Other deadlines set during a pause were written
 * from pause.since (flow.ts deadlineBase), so the full shift is right for them.
 */
export function shiftDeadlines(state: GameState, d: number, pausedSince?: number): GameState {
  const t = state.turn;
  const phase =
    state.phase.t === "awaitRoll" || state.phase.t === "cellDecision" ? { ...state.phase, opensAt: state.phase.opensAt + d } : state.phase;
  const pending = state.pending.map((it): Interrupt => {
    switch (it.kind) {
      case "auction":
        return { ...it, auction: { ...it.auction, startedAt: it.auction.startedAt + d, endsAt: it.auction.endsAt + d, hardEndAt: it.auction.hardEndAt + d } };
      case "debt":
        return { ...it, debt: { ...it.debt, deadlineAt: it.debt.deadlineAt === null ? null : it.debt.deadlineAt + d, hardDeadlineAt: it.debt.hardDeadlineAt + d } };
      case "mortgageTransfer":
        return { ...it, deadlineAt: it.deadlineAt + d };
    }
  });
  const trades: GameState["trades"] = {};
  for (const id of Object.keys(state.trades)) {
    const tr = state.trades[id]!;
    trades[id] = { ...tr, expiresAt: tr.expiresAt + d };
  }
  return {
    ...state,
    phase,
    pending,
    trades,
    turn: { ...t, opensAt: t.opensAt + d, budgetAt: t.budgetAt + d, deadlineAt: t.deadlineAt === null ? null : t.deadlineAt + d },
    players: state.players.map((p) => {
      const pd = pausedSince === undefined ? d : Math.max(0, d - Math.max(0, p.conn.since - pausedSince));
      return { ...p, conn: { ...p.conn, since: p.conn.since + pd, removeAt: p.conn.removeAt === null ? null : p.conn.removeAt + pd } };
    }),
    endVote: state.endVote ? { ...state.endVote, openedAt: state.endVote.openedAt + d } : null,
    endAt: state.endAt === null ? null : state.endAt + d,
    pause: state.pause ? { ...state.pause, since: state.pause.since + d } : null,
  };
}

export function evolve(state: GameState, ev: GameEvent): GameState {
  switch (ev.e) {
    // ---------- lobby ----------
    case "PlayerJoined": {
      const pr = ev.player;
      if (state.players.some((p) => p.id === pr.id || p.seat === pr.seat)) return state;
      const player: Player = {
        ...pr,
        ready: false,
        cash: 0,
        position: 0,
        cell: { detained: false },
        releasePasses: [],
        status: "active",
        conn: { connected: false, since: ev.at, afkStrikes: 0, removeAt: null },
      };
      return { ...state, players: [...state.players, player].sort((a, b) => a.seat - b.seat) };
    }
    case "PlayerLeftLobby":
      return { ...state, players: state.players.filter((p) => p.id !== ev.player) };
    case "ProfileChanged": {
      const { name, color, tokenStyle, initials } = ev.player;
      return withPlayer(state, ev.player.id, (p) => ({ ...p, name, color, tokenStyle, initials }));
    }
    case "ReadyChanged":
      return withPlayer(state, ev.player, (p) => ({ ...p, ready: ev.ready }));
    case "RulesChanged":
      return { ...state, rulesChoice: ev.choice, rules: ev.rules, rulesHash: ev.rulesHash };
    case "LobbyLocked":
      return { ...state, locked: ev.locked };
    case "HostChanged":
      return { ...state, hostSeat: ev.to };
    case "SeatTokenRotated":
      return state;

    // ---------- start and turns ----------
    case "GameStarted": {
      const board = ev.board;
      const start = board.spaces.find((s) => s.kind === "start")?.idx ?? 0;
      const properties: GameState["properties"] = {};
      for (const s of board.spaces) if (isPropertySpace(s)) properties[s.idx] = { owner: null, mortgaged: false, small: 0, large: false };
      const inGame = new Set(ev.order);
      return {
        ...state,
        board,
        rules: ev.rules,
        rulesHash: ev.rulesHash,
        seedCommitment: ev.seedCommitment,
        startedAt: ev.startedAt,
        endAt: ev.endAt,
        locked: true,
        properties,
        bank: { small: ev.rules.stock.small, large: ev.rules.stock.large, jackpot: 0 },
        decks: { deckA: { remaining: 0, discards: [] }, deckB: { remaining: 0, discards: [] } },
        players: state.players.map((p) =>
          inGame.has(p.id)
            ? { ...p, ready: false, cash: ev.rules.startingCash, position: start, cell: { detained: false }, releasePasses: [], status: "active" }
            : p,
        ),
      };
    }
    case "DeckShuffled":
      return { ...state, decks: { ...state.decks, [ev.deck]: { remaining: ev.count, discards: [] } } };
    case "TurnStarted": {
      // The first TurnStarted of the game fixes the seat rounds count from.
      const firstSeat = state.turn.player === null ? (state.players.find((p) => p.id === ev.player)?.seat ?? 0) : state.turn.firstSeat;
      return {
        ...state,
        turn: {
          round: ev.round,
          firstSeat,
          player: ev.player,
          doubles: 0,
          rollAgain: false,
          bonusPending: false,
          opensAt: ev.opensAt,
          budgetAt: ev.budgetAt,
          deadlineAt: state.turn.deadlineAt,
        },
      };
    }
    case "PhaseChanged":
      return { ...state, phase: ev.phase, stepId: ev.stepId, turn: { ...state.turn, deadlineAt: ev.deadlineAt } };
    case "TurnUpdated":
      return { ...state, turn: { ...state.turn, doubles: ev.doubles, rollAgain: ev.rollAgain, bonusPending: ev.bonusPending } };
    case "DiceRolled":
      if (ev.purpose === "rent") return state;
      return { ...state, lastDice: ev.dice.boost === undefined ? { d1: ev.dice.d1, d2: ev.dice.d2 } : { ...ev.dice } };
    case "TokenMoved":
      return withPlayer(state, ev.player, (p) => ({ ...p, position: ev.to }));
    case "SalaryPaid":
      return withPlayer(state, ev.player, (p) => ({ ...p, cash: p.cash + ev.amount }));
    case "SentToCell": {
      const cell = state.board?.spaces.find((s) => s.kind === "holdingCell")?.idx;
      return withPlayer(state, ev.player, (p) => ({ ...p, position: cell ?? p.position, cell: { detained: true, attempts: 0 } }));
    }
    case "CellAttempt":
      return withPlayer(state, ev.player, (p) => ({ ...p, cell: { detained: true, attempts: ev.attempts } }));
    case "LeftCell":
      return withPlayer(state, ev.player, (p) => ({ ...p, cell: { detained: false } }));

    // ---------- cards ----------
    case "CardDrawn": {
      const d = state.decks[ev.deck];
      const decks = {
        ...state.decks,
        [ev.deck]: { remaining: Math.max(0, d.remaining - 1), discards: ev.kept ? d.discards : [...d.discards, ev.cardId] },
      };
      const s = { ...state, decks };
      return ev.kept ? withPlayer(s, ev.player, (p) => ({ ...p, releasePasses: [...p.releasePasses, ev.cardId] })) : s;
    }
    case "ReleasePassReturned": {
      const s = withPlayer(state, ev.player, (p) => ({ ...p, releasePasses: p.releasePasses.filter((c) => c !== ev.cardId) }));
      const deck = deckOfCard(s, ev.cardId);
      if (!deck) return s;
      const d = s.decks[deck];
      return { ...s, decks: { ...s.decks, [deck]: { ...d, discards: [...d.discards, ev.cardId] } } };
    }
    case "ReleasePassTransferred": {
      const s = withPlayer(state, ev.from, (p) => ({ ...p, releasePasses: p.releasePasses.filter((c) => c !== ev.cardId) }));
      return withPlayer(s, ev.to, (p) => ({ ...p, releasePasses: [...p.releasePasses, ev.cardId] }));
    }

    // ---------- money and property ----------
    case "MoneyTransferred": {
      let s = state;
      if (ev.from === "jackpot") s = { ...s, bank: { ...s.bank, jackpot: s.bank.jackpot - ev.amount } };
      else if (ev.from !== "bank") s = withPlayer(s, ev.from, (p) => ({ ...p, cash: p.cash - ev.amount }));
      if (ev.to === "jackpot") s = { ...s, bank: { ...s.bank, jackpot: s.bank.jackpot + ev.amount } };
      else if (ev.to !== "bank") s = withPlayer(s, ev.to, (p) => ({ ...p, cash: p.cash + ev.amount }));
      return s;
    }
    case "PropertyBought":
      return withProp(state, ev.idx, (p) => ({ ...p, owner: ev.player }));
    case "OwnershipTransferred":
      return withProp(state, ev.idx, (p) =>
        ev.to === null ? { owner: null, mortgaged: false, small: 0, large: false } : { ...p, owner: ev.to },
      );
    case "BuildingChanged": {
      const s = withProp(state, ev.idx, (p) => ({ ...p, small: ev.small, large: ev.large }));
      return { ...s, bank: { ...s.bank, small: ev.bankSmall, large: ev.bankLarge } };
    }
    case "MortgageChanged":
      return withProp(state, ev.idx, (p) => ({ ...p, mortgaged: ev.mortgaged }));

    // ---------- auctions ----------
    case "AuctionStarted": {
      const a = ev.auction;
      let s = bumpNo(state, a.id);
      s = { ...s, pending: insertInterrupt(s.pending, { kind: "auction", auction: { ...a, bids: [...a.bids] } }), auctionQueue: s.auctionQueue.filter((i) => i !== a.lot.idx) };
      return setLock(s, [a.lot.idx], { kind: "auction", ref: a.id });
    }
    case "BidPlaced":
      return mapAuction(state, ev.auctionId, (a) => ({
        ...a,
        high: { by: ev.by, amount: ev.amount },
        bids: [...a.bids, { by: ev.by, amount: ev.amount }],
        endsAt: ev.endsAt,
      }));
    case "AuctionPassed":
      return mapAuction(state, ev.auctionId, (a) => (a.passed.includes(ev.by) ? a : { ...a, passed: [...a.passed, ev.by] }));
    case "AuctionUpdated":
      return mapAuction(state, ev.auction.id, () => ({ ...ev.auction }));
    case "AuctionEnded": {
      const s = { ...state, pending: state.pending.filter((it) => !(it.kind === "auction" && it.auction.id === ev.auctionId)) };
      return unlockRef(s, "auction", ev.auctionId);
    }
    case "AuctionQueued":
      return { ...state, auctionQueue: [...ev.lots] };

    // ---------- trades ----------
    case "TradeUpdated": {
      const s = bumpNo(state, ev.trade.id);
      const trades = { ...s.trades };
      if (ev.trade.status === "open") trades[ev.trade.id] = { ...ev.trade };
      else delete trades[ev.trade.id];
      return { ...s, trades };
    }
    case "TradeActivity": {
      const s = bumpNo(state, ev.tradeId);
      if (ev.status === "open" || !(ev.tradeId in s.trades)) return s;
      const trades = { ...s.trades };
      delete trades[ev.tradeId];
      return { ...s, trades };
    }
    case "TradeExecuted": {
      if (!(ev.tradeId in state.trades)) return state;
      const trades = { ...state.trades };
      delete trades[ev.tradeId];
      return { ...state, trades };
    }

    // ---------- debts and mortgage transfers ----------
    case "DebtOpened": {
      const s = bumpNo(state, ev.debt.id);
      return { ...s, pending: insertInterrupt(s.pending, { kind: "debt", debt: cleanDebt(ev.debt) }) };
    }
    case "DebtUpdated":
      return mapDebt(state, ev.debt.id, () => cleanDebt(ev.debt));
    case "DebtSettled":
      return { ...state, pending: state.pending.filter((it) => !(it.kind === "debt" && it.debt.id === ev.debtId)) };
    case "MortgageTransferOpened": {
      // One per player: a second one for the same player replaces props and deadline in place.
      const it: Interrupt = { kind: "mortgageTransfer", player: ev.player, props: [...ev.props], deadlineAt: ev.deadlineAt };
      const at = state.pending.findIndex((x) => x.kind === "mortgageTransfer" && x.player === ev.player);
      const pending = at < 0 ? insertInterrupt(state.pending, it) : state.pending.map((x, i) => (i === at ? it : x));
      return setLock({ ...state, pending }, ev.props, { kind: "mortgageTransfer", ref: ev.player });
    }
    case "MortgageTransferResolved": {
      const s = { ...state, pending: state.pending.filter((it) => !(it.kind === "mortgageTransfer" && it.player === ev.player)) };
      return unlockRef(s, "mortgageTransfer", ev.player);
    }
    case "DeadlineChanged": {
      if (ev.ref === "turn") return { ...state, turn: { ...state.turn, deadlineAt: ev.deadlineAt } };
      if (ev.ref.startsWith("mt:")) {
        const pid = ev.ref.slice(3);
        if (ev.deadlineAt === null) return state;
        const at = ev.deadlineAt;
        return { ...state, pending: state.pending.map((it) => (it.kind === "mortgageTransfer" && it.player === pid ? { ...it, deadlineAt: at } : it)) };
      }
      return mapDebt(state, ev.ref, (d) => cleanDebt({ ...d, deadlineAt: ev.deadlineAt, frozenRemainingMs: ev.frozenRemainingMs }));
    }

    // ---------- players ----------
    case "PlayerBankrupt":
      return withPlayer(state, ev.player, (p) => ({ ...p, status: p.status === "left" ? "left" : "bankrupt", cell: { detained: false } }));
    case "PlayerRemoved":
      return withPlayer(state, ev.player, (p) => ({ ...p, status: "left", conn: { ...p.conn, removeAt: null } }));
    case "AutoAction":
      return withPlayer(state, ev.player, (p) => ({ ...p, conn: { ...p.conn, afkStrikes: ev.afkStrikes, removeAt: ev.removeAt } }));
    case "AfkReset":
      return withPlayer(state, ev.player, (p) => ({ ...p, conn: { ...p.conn, afkStrikes: 0, removeAt: p.conn.connected ? null : p.conn.removeAt } }));
    case "ConnectionChanged":
      return withPlayer(state, ev.player, (p) => ({ ...p, conn: { ...p.conn, connected: ev.connected, since: ev.at, removeAt: ev.removeAt } }));

    // ---------- table ----------
    case "GamePaused":
      return { ...state, pause: { reason: ev.reason, since: ev.at } };
    case "GameResumed":
      return { ...shiftDeadlines(state, ev.deltaMs, state.pause?.since), pause: null };
    case "TimersRebased":
      return shiftDeadlines(state, ev.deltaMs);
    case "EndVoteChanged":
      return { ...state, endVote: ev.vote ? { yes: [...ev.vote.yes], no: [...ev.vote.no], openedAt: ev.vote.openedAt } : null };
    case "GameEnded":
      return { ...state, endVote: null, pause: null };
    default:
      return assertNever(ev);
  }
}

export const fold = (state: GameState, events: readonly GameEvent[]): GameState => events.reduce(evolve, state);
