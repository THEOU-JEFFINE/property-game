// The shared policy behind greedy, setCompleter, trader and conservative (docs/stage3-design.md
// §3.3). Each strategy is this policy with its own StrategyParams. Pure.
import {
  boardSel,
  liquidationValue,
  mortgageValue,
  owedByPlayer,
  unmortgageCost,
  type Command,
  type CommandType,
  type GameState,
  type PlayerId,
} from "@game/engine";
import {
  blocks,
  boardOf,
  cashOf,
  completes,
  giveValue,
  ownerIn,
  priceOf,
  propertyAt,
  rentNow,
  reserve,
  round10,
  streetRent,
  value,
} from "./eval";
import type { StrategyParams } from "./params";
import {
  acceptable,
  askId,
  counterFor,
  marketDeals,
  pickDeal,
  proposeCmd,
  readMemo,
  recordDeal,
  setSwapDeals,
  sides,
  writeMemo,
  type Memo,
} from "./trades";
import type { Bot, BotDecision, BotInput, StrategyId } from "./types";

type Cmd<K extends CommandType> = Extract<Command, { type: K }>;
const all = <K extends CommandType>(legal: readonly Command[], type: K): Cmd<K>[] => legal.filter((c): c is Cmd<K> => c.type === type);
const first = <K extends CommandType>(legal: readonly Command[], type: K): Cmd<K> | undefined => all(legal, type)[0];

/** Most accepted commands a bot sends under one prompt key (the runner caps at 12). */
const MAX_STEPS_TURN = 10;
const MAX_STEPS_OFF = 6;
/** Trader keeps at most this many open proposals. */
const TRADER_OPEN = 2;

export interface Ctx {
  input: BotInput;
  view: GameState;
  me: PlayerId;
  p: StrategyParams;
  cash: number;
  res: number;
  spendable: number;
}

export function policyBot(id: Exclude<StrategyId, "random">, p: StrategyParams): Bot {
  return {
    id,
    decide(input: BotInput): BotDecision {
      const { view, me } = input;
      if (!view.board) return { cmd: null };
      const cash = cashOf(view, me);
      const res = reserve(view, me, p);
      const c: Ctx = { input, view, me, p, cash, res, spendable: cash - res };
      switch (input.prompt.kind) {
        case "debt":
          return { cmd: raiseFunds(c) };
        case "mortgageTransfer":
          return { cmd: mortgageTransfer(c) };
        case "auction":
          return { cmd: bid(c) };
        case "trade":
          return reply(c);
        case "turn":
          return turn(c);
        case "offTurn":
          return offTurn(c);
      }
    },
  };
}

// ---------- debt ----------

/** Mortgage loose properties, then sell buildings, then mortgage set streets; concede last (§2.2). */
export function raiseFunds(c: Ctx): Command | null {
  const { view, me, input } = c;
  const legal = input.legal;
  const debt = boardSel.debtsOf(view, me)[0];
  if (!debt) return null;
  const board = boardOf(view);
  const concede: Command = { type: "DeclareBankruptcy", debtId: debt.id };
  if (liquidationValue(view, me) < owedByPlayer(view, me)) return concede;

  const inSet = (idx: number): boolean => {
    const g = boardSel.groupOf(board, idx);
    return g !== null && boardSel.ownsGroup(view, board, g, me);
  };
  const byLoss = (cmds: Cmd<"Mortgage">[]) =>
    [...cmds].sort((a, b) => rentNow(view, a.idx) / mortgageValue(propertyAt(view, a.idx)!) - rentNow(view, b.idx) / mortgageValue(propertyAt(view, b.idx)!) || a.idx - b.idx);
  const mortgages = all(legal, "Mortgage");
  const loose = byLoss(mortgages.filter((m) => !inSet(m.idx)));
  if (loose[0]) return loose[0];
  const sells = all(legal, "SellBuilding")
    .map((s) => {
      const sp = boardSel.streetSpace(board, s.idx)!;
      const lv = boardSel.level(view.properties[s.idx]!);
      const lost = streetRent(view.rules, sp, lv, true) - streetRent(view.rules, sp, s.size === "large" ? 4 : lv - 1, true);
      return { s, k: lost / Math.max(1, Math.floor(sp.buildCost / 2)) };
    })
    .sort((a, b) => a.k - b.k || a.s.idx - b.s.idx);
  if (sells[0]) return sells[0].s;
  const set = byLoss(mortgages);
  if (set[0]) return set[0];
  return concede;
}

// ---------- interrupts ----------

function mortgageTransfer(c: Ctx): Command | null {
  const { view, me, input } = c;
  const opts = all(input.legal, "ResolveMortgageTransfer");
  const keep = opts.find((o) => o.choices.every((x) => !x.payOffNow));
  const pay = opts.find((o) => o.choices.every((x) => x.payOffNow));
  if (pay) {
    let cost = 0;
    for (const x of pay.choices) {
      const s = propertyAt(view, x.idx);
      const ps = view.properties[x.idx];
      if (s && ps?.owner === me && ps.mortgaged) cost += unmortgageCost(view.rules, s);
    }
    if (c.spendable >= cost) return pay;
  }
  return keep ?? opts[0] ?? null;
}

/** Auction cap x value; open at half price, then raise by 10% of price (jump bids). */
export function bid(c: Ctx): Command | null {
  const { view, me, input, p } = c;
  const a = boardSel.currentAuction(view);
  const legalBid = first(input.legal, "PlaceBid");
  const pass = first(input.legal, "PassAuction");
  if (!a) return null;
  if (!legalBid) return pass ?? null;
  const board = boardOf(view);
  const own = ownerIn(view);
  const idx = a.lot.idx;
  const mult = completes(board, own, idx, me) && boardSel.groupOf(board, idx) !== null ? p.auctionCapCompletes : blocks(board, own, idx, me) !== null ? p.auctionCapBlocks : p.auctionCap;
  const cap = Math.floor(mult * value(view, own, idx, me));
  const budget = p.bidWithAllCash ? c.cash : c.spendable;
  const limit = Math.min(cap, budget, c.cash);
  if (legalBid.amount > limit) return pass ?? null;
  const price = priceOf(view, idx);
  const inc = view.rules.auctionMinIncrement;
  const want = a.high ? a.high.amount + Math.max(inc, round10(0.1 * price)) : Math.max(inc, round10(0.5 * price));
  const amount = Math.max(legalBid.amount, Math.min(want, limit));
  return { type: "PlaceBid", auctionId: a.id, amount };
}

function reply(c: Ctx): BotDecision {
  const { view, me, input, p } = c;
  const memo = readMemo(input.memo);
  const id = input.prompt.key.split(":")[1] ?? "";
  const t = view.trades[id];
  if (!t || t.status !== "open") return { cmd: null };
  const accept = all(input.legal, "AcceptTrade").find((x) => x.tradeId === id && x.revision === t.revision);
  const no: Command = me === t.to ? { type: "RejectTrade", tradeId: id } : { type: "WithdrawTrade", tradeId: id };
  const verdict = acceptable(view, me, t, p, c.res);
  if (verdict.ok && accept) return { cmd: accept };
  // trader: one counter that asks for the shortfall in cash, when it is small.
  if (p.proposes === "market" && !memo.countered.includes(id) && Number.isFinite(verdict.short) && verdict.short > 0) {
    const { give } = sides(t, me);
    if (verdict.short <= 0.2 * Math.max(giveValue(view, me, give), 100)) {
      const counter = counterFor(view, me, t, verdict.short);
      if (counter) return { cmd: counter, memo: writeMemo(view, { ...memo, countered: [...memo.countered, id] }) };
    }
  }
  return { cmd: no };
}

// ---------- my turn ----------

function turn(c: Ctx): BotDecision {
  const { view, me, input, p } = c;
  const ph = view.phase;
  const legal = input.legal;
  const stepId = view.stepId;
  switch (ph.t) {
    case "awaitRoll":
      // Roll may not be in legal yet (pacing floor); the runner sends it once opensAt has passed.
      return { cmd: { type: "Roll", stepId } };
    case "cellDecision": {
      const leave = first(legal, "UseReleasePass") ?? first(legal, "PayCellFine");
      const roll: Command = { type: "Roll", stepId };
      const pl = boardSel.findPlayer(view, me);
      const attempts = pl?.cell.detained ? pl.cell.attempts : 0;
      const lastTry = attempts >= view.rules.maxCellTurns - 1;
      const go = p.cell === "leaveAtOnce" ? true : p.cell === "leaveWhileUnowned" ? unownedShare(view) > 0.25 : lastTry;
      return { cmd: go && leave ? leave : roll };
    }
    case "shuttleChoice":
      return { cmd: shuttle(c, ph.options) ?? first(legal, "ChooseShuttle") ?? null };
    case "buyDecision": {
      const buy = first(legal, "Buy");
      const decline = first(legal, "Decline");
      return { cmd: buy && wantsToBuy(c, ph.idx) ? buy : (decline ?? null) };
    }
    case "postRoll":
      return postRoll(c);
    default:
      return { cmd: null };
  }
}

export function unownedShare(view: GameState): number {
  const idxs = boardSel.propertyIdxs(boardOf(view));
  return idxs.filter((i) => view.properties[i]?.owner === null).length / Math.max(1, idxs.length);
}

export function wantsToBuy(c: Ctx, idx: number): boolean {
  const { view, me, p } = c;
  const board = boardOf(view);
  const own = ownerIn(view);
  const price = priceOf(view, idx);
  if (price > c.cash) return false;
  const isStreet = boardSel.groupOf(board, idx) !== null;
  const key = isStreet && (completes(board, own, idx, me) || blocks(board, own, idx, me) !== null);
  if (p.buyToCompleteWithCash && key) return true;
  if (p.buy === "cash") return true;
  if (price > c.spendable) return false;
  if (p.buyMaxPrice !== null && price > p.buyMaxPrice * view.rules.startingCash) return isStreet && completes(board, own, idx, me);
  return true;
}

function shuttle(c: Ctx, options: readonly number[]): Command | null {
  const { view, me } = c;
  const board = boardOf(view);
  const pos = boardSel.findPlayer(view, me)?.position ?? 0;
  let best: { steps: number; score: number } | null = null;
  for (const steps of options) {
    const idx = (pos + steps) % board.spaces.length;
    const s = board.spaces[idx]!;
    let score = 0;
    if (s.kind === "goToCell") score = -200;
    else if (s.kind === "tax") score = -s.amount;
    else if (boardSel.isPropertySpace(s)) {
      const o = view.properties[idx]?.owner ?? null;
      if (o === null) score = s.price <= c.cash ? value(view, ownerIn(view), idx, me) : 0;
      else if (o !== me) score = -rentNow(view, idx);
    }
    if (!best || score > best.score) best = { steps, score };
  }
  return best ? { type: "ChooseShuttle", stepId: view.stepId, steps: best.steps } : null;
}

/** Unmortgage, build, at most one proposal, then end the turn. One command per call. */
function postRoll(c: Ctx): BotDecision {
  const { input } = c;
  const end = first(input.legal, "EndTurn") ?? null;
  if (input.step >= MAX_STEPS_TURN) return { cmd: end };
  const un = unmortgage(c);
  if (un) return { cmd: un };
  const b = bestBuild(c, false);
  if (b) return { cmd: b };
  const prop = propose(c);
  if (prop) return prop;
  return { cmd: end };
}

function offTurn(c: Ctx): BotDecision {
  const { input, p } = c;
  if (input.step >= MAX_STEPS_OFF) return { cmd: null };
  if (p.offTurnBuild !== null) {
    const b = bestBuild(c, true);
    if (b) return { cmd: b };
  }
  if (p.proposes === "market") {
    const prop = propose(c);
    if (prop) return prop;
  }
  return { cmd: null };
}

export function unmortgage(c: Ctx): Command | null {
  const { view, me, input, p } = c;
  if (p.unmortgageAt === null) return null;
  const board = boardOf(view);
  const inSet = (idx: number): boolean => {
    const g = boardSel.groupOf(board, idx);
    return g !== null && boardSel.ownsGroup(view, board, g, me);
  };
  const cands = all(input.legal, "Unmortgage")
    .map((u) => ({ u, cost: unmortgageCost(view.rules, propertyAt(view, u.idx)!), set: inSet(u.idx) }))
    .filter((x) => c.spendable >= p.unmortgageAt! * x.cost)
    .sort((a, b) => Number(b.set) - Number(a.set) || a.cost - b.cost || a.u.idx - b.u.idx);
  return cands[0]?.u ?? null;
}

/** Build plan (§3.1): best rent gain per cost, groups below 3 small first. */
export function bestBuild(c: Ctx, offTurnOnly: boolean): Command | null {
  const { view, input, p } = c;
  const board = boardOf(view);
  let best: { cmd: Command; tier: number; score: number; idx: number } | null = null;
  for (const b of all(input.legal, "Build")) {
    const sp = boardSel.streetSpace(board, b.idx);
    if (!sp) continue;
    const lv = boardSel.level(view.properties[b.idx]!);
    const next = b.size === "large" ? 5 : lv + 1;
    if (next > p.maxLevel) continue;
    if (offTurnOnly ? c.spendable < (p.offTurnBuild ?? Infinity) * sp.buildCost : c.spendable - sp.buildCost < p.buildFloor) continue;
    const gMin = Math.min(...boardSel.groupMembers(board, sp.group).map((i) => boardSel.level(view.properties[i]!)));
    const tier = gMin < 3 ? 0 : 1;
    const score = (streetRent(view.rules, sp, next, true) - streetRent(view.rules, sp, lv, true)) / sp.buildCost;
    if (!best || tier < best.tier || (tier === best.tier && (score > best.score || (score === best.score && b.idx < best.idx)))) best = { cmd: b, tier, score, idx: b.idx };
  }
  return best?.cmd ?? null;
}

/** At most one proposal per prompt (setCompleter on its turn, trader on and off turn). */
function propose(c: Ctx): BotDecision | null {
  const { view, me, input, p } = c;
  if (p.proposes === "none") return null;
  const memo: Memo = readMemo(input.memo);
  const ask = askId(input.prompt.key, input.step);
  const prev = memo.proposed;
  if (prev !== null && prev !== ask && prev.slice(0, prev.lastIndexOf("#")) === input.prompt.key) return null;
  const mine = boardSel.tradeIdsInOrder(view).filter((id) => view.trades[id]!.from === me).length;
  if (mine >= (p.proposes === "market" ? TRADER_OPEN : 5)) return null;
  const spendable = Math.max(0, c.spendable);
  const deal =
    p.proposes === "setSwaps"
      ? pickDeal(view, me, setSwapDeals(view, me, spendable, memo, ask), memo, ask, 3, true)
      : pickDeal(view, me, marketDeals(view, me, spendable, memo, ask), memo, ask, 2, true);
  if (!deal) return null;
  return { cmd: proposeCmd(deal), memo: writeMemo(view, recordDeal(view, memo, deal, ask)) };
}
