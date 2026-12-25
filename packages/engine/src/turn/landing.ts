// Group A: what happens on the space a player ends on. See docs/stage2-design.md §5.4.
import { prop, spaceAt } from "../board";
import { setPhase } from "../flow";
import type { Tx } from "../tx";
import type { RentOpts } from "../economy/rent";
import { rentFor } from "../economy/rent";
import { collectJackpot, sinkFor, taxFor } from "../economy/tax";
import { charge } from "../deals/debt";
import type { PlayerId, PropertySpace, Space, SpaceKind } from "../types";
import { drawCard } from "./cards";
import { sendToCell } from "./cell";
import { afterLanding } from "./turn";

/** Passed straight to rentFor. Card moveToNearest: transit {multiplier}; utility with reroll {diceTotal, multiplier, flatUtility: true}. */
export type LandingOpts = RentOpts;

export type LandHandler<K extends SpaceKind> = (tx: Tx, player: PlayerId, space: Extract<Space, { kind: K }>, opts: LandingOpts) => void;

/** Street, transit, utility: offer it when unowned, else charge rent to another owner. */
function landOnProperty(tx: Tx, player: PlayerId, space: PropertySpace, opts: LandingOpts): void {
  const p = prop(tx.state, space.idx);
  if (p.owner === null) {
    setPhase(tx, { t: "buyDecision", player, idx: space.idx });
    return;
  }
  if (p.owner === player || p.mortgaged) return;
  const amount = rentFor(tx.state, space.idx, player, opts);
  if (amount > 0) charge(tx, player, [{ to: p.owner, amount }], "rent");
}

const nothing = (): void => {};

/** One handler per space kind; a missing kind is a compile error. */
export const spaceHandlers: { [K in SpaceKind]: LandHandler<K> } = {
  start: nothing,
  street: landOnProperty,
  transit: landOnProperty,
  utility: landOnProperty,
  card: (tx, p, s) => drawCard(tx, p, s.deck),
  tax: (tx, p, s) => {
    const amount = taxFor(tx.state, p, s);
    if (amount > 0) charge(tx, p, [{ to: sinkFor(tx.state.rules, "tax"), amount }], "tax");
  },
  holdingCell: nothing,
  goToCell: (tx, p) => sendToCell(tx, p, "space"),
  free: (tx, p) => {
    if (tx.state.rules.jackpot !== "off" && tx.state.bank.jackpot > 0) collectJackpot(tx, p);
  },
};

/**
 * Resolve the player's current position: setPhase(resolvingLanding{idx}) first, then the
 * space handler. Handlers may set buyDecision, push interrupts (charge -> debt), move the
 * player again (cards) or send them to the cell. If the phase is still resolvingLanding and
 * the stack is empty at the end, call afterLanding (else finalize does it later).
 */
export function resolveLanding(tx: Tx, player: PlayerId, opts: LandingOpts = {}): void {
  const idx = tx.player(player).position;
  setPhase(tx, { t: "resolvingLanding", player, idx });
  const space = spaceAt(tx.board, idx);
  (spaceHandlers[space.kind] as LandHandler<SpaceKind>)(tx, player, space, opts);
  if (tx.state.phase.t === "resolvingLanding" && tx.state.pending.length === 0) afterLanding(tx);
}
