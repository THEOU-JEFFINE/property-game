// Group C: charges, debts, raising funds. See docs/stage2-design.md §5.14.
import { debtsOf, findPlayer, groupHasBuildings, groupOf, inGame, level, ownedBy, propertySpace } from "../board";
import { RESUME_MIN_MS } from "../constants";
import { deadlineBase, transfer, type LegalFn, type PlayerHandler } from "../flow";
import { reject, type Tx } from "../tx";
import type { Account, Debt, DebtCreditor, DebtId, GameState, Money, PlayerId, SpaceIdx } from "../types";
import { sellOneLevel } from "../economy/building";
import { mortgageNow } from "../economy/mortgage";
import { liquidationValue } from "../economy/networth";
import { addAfkStrike } from "../table/afk";
import { bankrupt, bankruptcyTarget } from "./bankruptcy";

/** A player account that is not an active player gets paid to the bank instead. */
function liveAccount(state: GameState, to: Account): Account {
  if (to === "bank" || to === "jackpot") return to;
  return findPlayer(state, to)?.status === "active" ? to : "bank";
}

/**
 * The one way to make a player pay. Skips zero amounts. If the debtor has no open debt and
 * cash >= total: one MoneyTransferred per creditor, in order. A debtor who already has an
 * open debt always gets a new debt (their cash belongs to the stack, paid top first). Else DebtOpened with the full list (deadline
 * now + raiseFundsMs, frozen at once if the debtor is disconnected); finalize then applies
 * whatever cash they have. Player creditors that are not active are paid to the bank.
 */
export function charge(tx: Tx, debtor: PlayerId, creditors: DebtCreditor[], reason: string): void {
  for (const c of creditors) if (!Number.isInteger(c.amount) || c.amount < 0) throw new Error(`bad charge amount ${c.amount}`);
  const list = creditors.filter((c) => c.amount > 0 && c.to !== debtor).map((c) => ({ to: c.to, amount: c.amount }));
  if (list.length === 0) return;
  const p = tx.player(debtor);
  if (p.status !== "active") return;
  const total = list.reduce((n, c) => n + c.amount, 0);
  if (debtsOf(tx.state, debtor).length === 0 && p.cash >= total) {
    for (const c of list) transfer(tx, debtor, liveAccount(tx.state, c.to), c.amount, reason);
    return;
  }
  const raise = tx.state.rules.timers.raiseFundsMs;
  const now = deadlineBase(tx);
  const base: Omit<Debt, "deadlineAt"> = { id: tx.newId("D"), debtor, creditors: list, total, reason, hardDeadlineAt: now + raise + tx.state.rules.afk.reconnectMs };
  const debt: Debt = p.conn.connected ? { ...base, deadlineAt: now + raise } : { ...base, deadlineAt: null, frozenRemainingMs: raise };
  tx.emit({ e: "DebtOpened", debt });
}

/**
 * Creditors that are players but no longer active become the bank, merged into one bank
 * entry at the position of the first bank entry (existing or converted). null: no change.
 */
function redirectCreditors(state: GameState, creditors: readonly DebtCreditor[]): DebtCreditor[] | null {
  let changed = false;
  const out: DebtCreditor[] = [];
  let bankAt = -1;
  for (const c of creditors) {
    const to = liveAccount(state, c.to);
    if (to !== c.to) changed = true;
    if (to === "bank") {
      if (bankAt >= 0) {
        out[bankAt] = { to: "bank", amount: out[bankAt]!.amount + c.amount };
        changed = true;
        continue;
      }
      bankAt = out.length;
    }
    out.push({ to, amount: c.amount });
  }
  return changed ? out : null;
}

/** How a payment is shared out, by creditor position. */
function split(mode: GameState["rules"]["multiCreditorSplit"], pay: Money, creditors: readonly DebtCreditor[]): Money[] {
  if (mode === "seatOrder") {
    let left = pay;
    return creditors.map((c) => {
      const n = Math.min(left, c.amount);
      left -= n;
      return n;
    });
  }
  const total = creditors.reduce((n, c) => n + c.amount, 0);
  const shares = creditors.map((c) => Math.floor((pay * c.amount) / total));
  let rest = pay - shares.reduce((n, x) => n + x, 0);
  // The remainder goes 1 at a time, front to back, to creditors still owed more than their share.
  while (rest > 0) {
    let gave = false;
    for (let i = 0; i < creditors.length && rest > 0; i++) {
      if (creditors[i]!.amount > shares[i]!) {
        shares[i]! += 1;
        rest -= 1;
        gave = true;
      }
    }
    if (!gave) throw new Error("debt split remainder with nobody owed");
  }
  return shares;
}

function findDebt(state: GameState, id: DebtId): Debt | null {
  for (const it of state.pending) if (it.kind === "debt" && it.debt.id === id) return it.debt;
  return null;
}

/**
 * Run by finalize. For each debt on the stack, top first: apply the debtor's cash (all of
 * it, up to the remaining total) split by multiCreditorSplit (§5.14), DebtUpdated; when
 * nothing is left owed, DebtSettled{paid}. Also redirects credits owed to non-active
 * players to the bank.
 */
export function settleDebts(tx: Tx): void {
  if (!inGame(tx.state)) return;
  const ids: DebtId[] = [];
  for (let i = tx.state.pending.length - 1; i >= 0; i--) {
    const it = tx.state.pending[i]!;
    if (it.kind === "debt") ids.push(it.debt.id);
  }
  for (const id of ids) {
    const d = findDebt(tx.state, id);
    if (!d) continue;
    const creditors = redirectCreditors(tx.state, d.creditors);
    if (creditors) tx.emit({ e: "DebtUpdated", debt: { ...d, creditors } });
  }
  for (const id of ids) {
    const d = findDebt(tx.state, id);
    if (!d) continue;
    const debtor = findPlayer(tx.state, d.debtor);
    if (!debtor || debtor.status !== "active") continue;
    const total = owed(d.creditors);
    if (total === 0) {
      tx.emit({ e: "DebtSettled", debtId: id, outcome: "paid" });
      continue;
    }
    const pay = Math.min(debtor.cash, total);
    if (pay === 0) continue;
    const shares = split(tx.state.rules.multiCreditorSplit, pay, d.creditors);
    d.creditors.forEach((c, i) => transfer(tx, d.debtor, c.to, shares[i]!, `debt:${id}`));
    const left = d.creditors.map((c, i) => ({ to: c.to, amount: c.amount - shares[i]! })).filter((c) => c.amount > 0);
    if (left.length === 0) tx.emit({ e: "DebtSettled", debtId: id, outcome: "paid" });
    else tx.emit({ e: "DebtUpdated", debt: { ...d, creditors: left } });
  }
}

/** Total still owed on a debt. */
export const owed = (creditors: readonly DebtCreditor[]): Money => creditors.reduce((n, c) => n + c.amount, 0);

/** Total still owed over every open debt of the player. */
export const owedByPlayer = (state: GameState, player: PlayerId): Money => debtsOf(state, player).reduce((n, d) => n + owed(d.creditors), 0);

/** Next asset liquidation would turn into cash, or null when nothing is left. */
function nextLiquidation(state: GameState, player: PlayerId): { sell: SpaceIdx } | { mortgage: SpaceIdx } | null {
  const board = state.board;
  if (!board) return null;
  const mine = ownedBy(state, player);
  let best: SpaceIdx | null = null;
  for (const i of mine) {
    const p = state.properties[i]!;
    if (level(p) === 0 || p.lockedBy) continue;
    if (best === null || level(p) > level(state.properties[best]!)) best = i;
  }
  if (best !== null) return { sell: best };
  let cheap: SpaceIdx | null = null;
  let cheapPrice = 0;
  for (const i of mine) {
    const p = state.properties[i]!;
    const s = propertySpace(board, i);
    if (!s || p.mortgaged || p.lockedBy) continue;
    const g = groupOf(board, i);
    if (g !== null && groupHasBuildings(state, board, g)) continue;
    if (cheap === null || s.price < cheapPrice) {
      cheap = i;
      cheapPrice = s.price;
    }
  }
  return cheap === null ? null : { mortgage: cheap };
}

/**
 * Raise cash until the player has `amount` (or nothing is left): sell buildings one level at
 * a time from the highest level in a group (ties: lowest idx), then mortgage unmortgaged
 * properties with no buildings in their group, cheapest price first (ties: lowest idx).
 * Stops as soon as cash >= amount.
 */
export function liquidateUpTo(tx: Tx, player: PlayerId, amount: Money): void {
  for (;;) {
    const p = tx.player(player);
    if (p.cash >= amount) return;
    const step = nextLiquidation(tx.state, player);
    if (!step) return;
    const n = tx.events.length;
    if ("sell" in step) sellOneLevel(tx, step.sell, "liquidation");
    else mortgageNow(tx, step.mortgage, "liquidation");
    if (tx.events.length === n) throw new Error(`liquidation made no progress for ${player}`);
  }
}

/**
 * Debt deadline due (or a frozen one at its hard deadline): AFK strike,
 * liquidateUpTo(remaining), settleDebts; if still owed, bankrupt(debtor,
 * bankruptcyTarget(state, debtor)). Never rejects. Liquidation raises what this debt and
 * every debt of the same debtor above it need, since cash pays debts top first.
 */
export function debtTimeout(tx: Tx, debtId: DebtId): void {
  const d = findDebt(tx.state, debtId);
  if (!d) return;
  const debtor = d.debtor;
  addAfkStrike(tx, debtor, "Liquidate");
  let need = 0;
  for (const x of debtsOf(tx.state, debtor)) {
    need += owed(x.creditors);
    if (x.id === debtId) break;
  }
  liquidateUpTo(tx, debtor, need);
  settleDebts(tx);
  if (findDebt(tx.state, debtId)) bankrupt(tx, debtor, bankruptcyTarget(tx.state, debtor));
}

/** Debtor disconnected: every unfrozen debt of theirs gets DeadlineChanged{deadlineAt: null, frozenRemainingMs: max(0, deadlineAt - deadlineBase(tx))}. */
export function freezeDebtsOf(tx: Tx, player: PlayerId): void {
  const base = deadlineBase(tx);
  for (const d of debtsOf(tx.state, player)) {
    if (d.deadlineAt === null) continue;
    tx.emit({ e: "DeadlineChanged", ref: d.id, deadlineAt: null, frozenRemainingMs: Math.max(0, d.deadlineAt - base) });
  }
}

/** Debtor back: DeadlineChanged{deadlineAt: deadlineBase(tx) + max(RESUME_MIN_MS, frozenRemainingMs)}. */
export function unfreezeDebtsOf(tx: Tx, player: PlayerId): void {
  const base = deadlineBase(tx);
  for (const d of debtsOf(tx.state, player)) {
    if (d.deadlineAt !== null) continue;
    tx.emit({ e: "DeadlineChanged", ref: d.id, deadlineAt: base + Math.max(RESUME_MIN_MS, d.frozenRemainingMs ?? 0) });
  }
}

/**
 * Concede. With debtId: STALE if no such open debt, INVALID unless the actor is its debtor.
 * Insolvent (liquidationValue < total owed): bankrupt to bankruptcyTarget. Solvent: first
 * liquidateUpTo and settleDebts, as removal does, so conceding never dodges a creditor the
 * actor could pay; then bankrupt to the bank (no handing the estate to a friend).
 */
export const decideDeclareBankruptcy: PlayerHandler<"DeclareBankruptcy"> = (tx, actor, cmd) => {
  if (!inGame(tx.state)) reject("ILLEGAL_PHASE", "not in a game");
  if (cmd.debtId !== undefined) {
    const d = findDebt(tx.state, cmd.debtId);
    if (!d) reject("STALE", "that debt is settled");
    if (d.debtor !== actor.id) reject("INVALID", "not your debt");
  }
  const total = owedByPlayer(tx.state, actor.id);
  const insolvent = total > 0 && liquidationValue(tx.state, actor.id) < total;
  if (insolvent) {
    bankrupt(tx, actor.id, bankruptcyTarget(tx.state, actor.id));
    return;
  }
  if (total > 0) {
    liquidateUpTo(tx, actor.id, total);
    settleDebts(tx);
  }
  bankrupt(tx, actor.id, owedByPlayer(tx.state, actor.id) > 0 ? bankruptcyTarget(tx.state, actor.id) : "bank");
};

/** DeclareBankruptcy{debtId} for the top debt of the player, if any. Never the bare concession (bots would spam it). */
export const legalDebt: LegalFn = (state, player) => {
  if (!inGame(state) || player.status !== "active") return [];
  const top = debtsOf(state, player.id)[0];
  return top ? [{ type: "DeclareBankruptcy", debtId: top.id }] : [];
};

/** Is the player the debtor of any open debt (cash goes to debts first). */
export function hasDebt(state: GameState, player: PlayerId): boolean {
  return state.pending.some((it) => it.kind === "debt" && it.debt.debtor === player);
}
