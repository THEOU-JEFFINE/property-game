// Pacing floor (plan §6.6). Core: implemented. The presentation timing table may replace
// this through ctx.animBudgetMs; whatever is used, the result is recorded in the event.
import { ANIM_BUDGET_CAP_MS } from "./constants";
import type { GameEvent } from "./types";
import type { DecideCtx } from "./tx";

function cost(ev: GameEvent): number {
  switch (ev.e) {
    case "DiceRolled":
      return ev.purpose === "rent" ? 800 : 1_200;
    case "TokenMoved":
      return ev.mode === "jump" ? 600 : Math.min(2_000, 150 * ev.path.length);
    case "CardDrawn":
      return 1_500;
    case "MoneyTransferred":
    case "SalaryPaid":
    case "BuildingChanged":
    case "PropertyBought":
      return 300;
    case "SentToCell":
      return 600;
    default:
      return 0;
  }
}

/** Animation time the events need, capped at ANIM_BUDGET_CAP_MS. Integer ms. */
export const defaultAnimBudgetMs = (events: readonly GameEvent[]): number =>
  Math.min(ANIM_BUDGET_CAP_MS, events.reduce((n, e) => n + cost(e), 0));

/** opensAt for a new roll: now + budget of the events so far in this Tx. */
export function opensAtFor(ctx: DecideCtx, events: readonly GameEvent[]): number {
  const f = ctx.animBudgetMs ?? defaultAnimBudgetMs;
  return ctx.now + Math.max(0, Math.min(ANIM_BUDGET_CAP_MS, Math.floor(f(events))));
}
