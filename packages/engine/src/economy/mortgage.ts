// Group B: mortgages. See docs/stage2-design.md §5.11.
import { groupHasBuildings, inGame, ownedBy, propertySpace } from "../board";
import { ceilPct, transfer, type LegalFn, type PlayerHandler } from "../flow";
import { reject, type Tx } from "../tx";
import type { Command, GameState, HouseRules, Money, PlayerId, PropertySpace, RuleError, SpaceIdx } from "../types";

/** floor(price / 2). */
export const mortgageValue = (space: PropertySpace): Money => Math.floor(space.price / 2);
/** mortgageValue + ceilPct(mortgageValue, mortgageInterestPct). */
export function unmortgageCost(rules: HouseRules, space: PropertySpace): Money {
  const v = mortgageValue(space);
  return v + ceilPct(v, rules.mortgageInterestPct);
}
/** Fee for keeping a received mortgaged property mortgaged: ceilPct(mortgageValue, mortgageInterestPct). */
export function transferFee(rules: HouseRules, space: PropertySpace): Money {
  return ceilPct(mortgageValue(space), rules.mortgageInterestPct);
}

const err = (code: RuleError["code"], msg: string): RuleError => ({ code, msg });

/** Why Mortgage{idx} would be rejected for player now, or null. */
export function mortgageError(state: GameState, player: PlayerId, idx: SpaceIdx): RuleError | null {
  if (!inGame(state) || !state.board) return err("ILLEGAL_PHASE", "not in a game");
  const space = propertySpace(state.board, idx);
  const p = state.properties[idx];
  if (!space || !p || p.owner !== player) return err("INVALID", "not your property");
  if (p.mortgaged) return err("INVALID", "already mortgaged");
  if (p.lockedBy) return err("ASSET_LOCKED", "property is locked");
  if (space.kind === "street" && groupHasBuildings(state, state.board, space.group)) return err("INVALID", "sell the buildings in this group first");
  return null;
}

/** Why Unmortgage{idx} would be rejected for player now, or null. */
export function unmortgageError(state: GameState, player: PlayerId, idx: SpaceIdx): RuleError | null {
  if (!inGame(state) || !state.board) return err("ILLEGAL_PHASE", "not in a game");
  const space = propertySpace(state.board, idx);
  const p = state.properties[idx];
  if (!space || !p || p.owner !== player) return err("INVALID", "not your property");
  if (!p.mortgaged) return err("INVALID", "not mortgaged");
  if (p.lockedBy) return err("ASSET_LOCKED", "property is locked");
  const cash = state.players.find((x) => x.id === player)?.cash ?? 0;
  if (cash < unmortgageCost(state.rules, space)) return err("INSUFFICIENT_FUNDS", "not enough cash to unmortgage");
  return null;
}

/** Mortgage without command checks (liquidation): MortgageChanged + bank pays mortgageValue to the owner. */
export function mortgageNow(tx: Tx, idx: SpaceIdx, reason: string): void {
  const space = propertySpace(tx.board, idx);
  const p = tx.state.properties[idx];
  if (!space || !p || p.owner === null || p.mortgaged) return;
  const value = mortgageValue(space);
  tx.emit({ e: "MortgageChanged", idx, mortgaged: true, amount: value });
  transfer(tx, "bank", p.owner, value, reason);
}

export const decideMortgage: PlayerHandler<"Mortgage"> = (tx, actor, cmd) => {
  const e = mortgageError(tx.state, actor.id, cmd.idx);
  if (e) reject(e.code, e.msg);
  mortgageNow(tx, cmd.idx, "mortgage");
};

export const decideUnmortgage: PlayerHandler<"Unmortgage"> = (tx, actor, cmd) => {
  const e = unmortgageError(tx.state, actor.id, cmd.idx);
  if (e) reject(e.code, e.msg);
  const cost = unmortgageCost(tx.state.rules, propertySpace(tx.board, cmd.idx)!);
  transfer(tx, actor.id, "bank", cost, "unmortgage");
  tx.emit({ e: "MortgageChanged", idx: cmd.idx, mortgaged: false, amount: cost });
};

export const legalMortgage: LegalFn = (state, player) => {
  if (!inGame(state)) return [];
  const out: Command[] = [];
  for (const idx of ownedBy(state, player.id)) {
    if (!mortgageError(state, player.id, idx)) out.push({ type: "Mortgage", idx });
    if (!unmortgageError(state, player.id, idx)) out.push({ type: "Unmortgage", idx });
  }
  return out;
};
