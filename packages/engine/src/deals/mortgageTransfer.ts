// Group C: taking over mortgaged property (trade or bankruptcy). See docs/stage2-design.md §5.17.
import { inGame, propertySpace, topInterrupt } from "../board";
import { deadlineBase, type LegalFn, type PlayerHandler } from "../flow";
import { reject, type Tx } from "../tx";
import type { GameState, Interrupt, Money, PlayerId, SpaceIdx } from "../types";
import { transferFee, unmortgageCost } from "../economy/mortgage";
import { addAfkStrike } from "../table/afk";
import { charge, hasDebt } from "./debt";

type MtInterrupt = Extract<Interrupt, { kind: "mortgageTransfer" }>;

function mtOf(state: GameState, player: PlayerId): MtInterrupt | null {
  for (const it of state.pending) if (it.kind === "mortgageTransfer" && it.player === player) return it;
  return null;
}

/** Still the player's and still mortgaged: only those cost anything. */
const stillMortgaged = (state: GameState, player: PlayerId, idx: SpaceIdx): boolean => {
  const p = state.properties[idx];
  return !!p && p.owner === player && p.mortgaged;
};

/** MortgageTransferOpened{deadlineAt: now + decideMs} for the mortgaged props just received (none: nothing). Locks them. */
export function openMortgageTransfer(tx: Tx, player: PlayerId, props: SpaceIdx[]): void {
  const fresh = props.filter((i) => stillMortgaged(tx.state, player, i));
  if (fresh.length === 0) return;
  const old = mtOf(tx.state, player)?.props ?? [];
  const all = [...new Set([...old, ...fresh])].sort((a, b) => a - b);
  tx.emit({ e: "MortgageTransferOpened", player, props: all, deadlineAt: deadlineBase(tx) + tx.state.rules.timers.decideMs });
}

/**
 * Only the interrupt's player, only when it is the top. choices must name exactly its props.
 * payOffNow: pay unmortgageCost, MortgageChanged{false}. Else: pay transferFee, stays
 * mortgaged. One charge(player, bank) for the sum, then MortgageTransferResolved.
 */
export const decideResolveMortgageTransfer: PlayerHandler<"ResolveMortgageTransfer"> = (tx, actor, cmd) => {
  if (!inGame(tx.state)) reject("ILLEGAL_PHASE", "not in a game");
  const top = topInterrupt(tx.state);
  if (!top || top.kind !== "mortgageTransfer" || top.player !== actor.id) reject("ILLEGAL_PHASE", "no mortgage transfer of yours to resolve");
  const named = cmd.choices.map((c) => c.idx);
  if (new Set(named).size !== named.length || named.length !== top.props.length || !top.props.every((i) => named.includes(i))) {
    reject("INVALID", "choices must name each received property once");
  }
  // Paying off is never on credit: it needs the cash now and no open debt.
  if (cmd.choices.some((c) => c.payOffNow && stillMortgaged(tx.state, actor.id, c.idx))) {
    if (hasDebt(tx.state, actor.id)) reject("INSUFFICIENT_FUNDS", "pay your debt before paying off a mortgage");
    if (actor.cash < mortgageTransferCost(tx.state, actor.id, cmd.choices)) reject("INSUFFICIENT_FUNDS", "not enough cash to pay off");
  }
  resolveMortgageTransferNow(tx, actor.id, cmd.choices);
};

/** Cost of resolving with these choices (only props still owned and mortgaged count). */
export function mortgageTransferCost(state: GameState, player: PlayerId, choices: { idx: SpaceIdx; payOffNow: boolean }[]): Money {
  const board = state.board;
  if (!board) return 0;
  let total = 0;
  for (const c of choices) {
    const s = propertySpace(board, c.idx);
    if (!s || !stillMortgaged(state, player, c.idx)) continue;
    total += c.payOffNow ? unmortgageCost(state.rules, s) : transferFee(state.rules, s);
  }
  return total;
}

/** The resolve effect without checks: charge for the choices, MortgageTransferResolved. Used by the handler and the timeout. Never rejects. */
export function resolveMortgageTransferNow(tx: Tx, player: PlayerId, choices: { idx: SpaceIdx; payOffNow: boolean }[]): void {
  const mt = mtOf(tx.state, player);
  if (!mt) return;
  const board = tx.board;
  let total = 0;
  for (const idx of mt.props) {
    const s = propertySpace(board, idx);
    if (!s || !stillMortgaged(tx.state, player, idx)) continue;
    if (choices.find((c) => c.idx === idx)?.payOffNow) {
      const cost = unmortgageCost(tx.state.rules, s);
      total += cost;
      tx.emit({ e: "MortgageChanged", idx, mortgaged: false, amount: cost });
    } else {
      total += transferFee(tx.state.rules, s);
    }
  }
  charge(tx, player, [{ to: "bank", amount: total }], "mortgageTransfer");
  tx.emit({ e: "MortgageTransferResolved", player });
}

/** Deadline due: AFK strike, then resolveMortgageTransferNow with payOffNow false for every prop. */
export function mortgageTransferTimeout(tx: Tx, player: PlayerId): void {
  const mt = mtOf(tx.state, player);
  if (!mt) return;
  addAfkStrike(tx, player, "ResolveMortgageTransfer");
  resolveMortgageTransferNow(
    tx,
    player,
    mt.props.map((idx) => ({ idx, payOffNow: false })),
  );
}

/** Two choices for the top interrupt's player: all keep, all pay off (if affordable). */
export const legalMortgageTransfer: LegalFn = (state, player) => {
  if (!inGame(state) || player.status !== "active") return [];
  const top = topInterrupt(state);
  if (!top || top.kind !== "mortgageTransfer" || top.player !== player.id) return [];
  const keep = top.props.map((idx) => ({ idx, payOffNow: false }));
  const out = [{ type: "ResolveMortgageTransfer" as const, choices: keep }];
  const pay = top.props.map((idx) => ({ idx, payOffNow: true }));
  if (!hasDebt(state, player.id) && player.cash >= mortgageTransferCost(state, player.id, pay)) out.push({ type: "ResolveMortgageTransfer", choices: pay });
  return out;
};
