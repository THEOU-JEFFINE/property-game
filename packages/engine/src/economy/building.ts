// Group B: buildings and the first-come stock. See docs/stage2-design.md §5.10.
import { groupMembers, inGame, level, ownedBy, ownsGroup, streetSpace } from "../board";
import { MAX_SMALL } from "../constants";
import { transfer, type LegalFn, type PlayerHandler } from "../flow";
import { reject, type Tx } from "../tx";
import type { BuildingReason, Command, GameState, PlayerId, RuleError, SpaceIdx } from "../types";

const err = (code: RuleError["code"], msg: string): RuleError => ({ code, msg });

function groupLevels(state: GameState, group: string): number[] {
  return groupMembers(state.board!, group).map((i) => level(state.properties[i]!));
}

/** Why Build{idx, size} would be rejected for player now, or null when it is legal. */
export function buildError(state: GameState, player: PlayerId, idx: SpaceIdx, size: "small" | "large"): RuleError | null {
  if (!inGame(state) || !state.board) return err("ILLEGAL_PHASE", "not in a game");
  const space = streetSpace(state.board, idx);
  const p = state.properties[idx];
  if (!space || !p || p.owner !== player) return err("INVALID", "not your street");
  if (p.lockedBy) return err("ASSET_LOCKED", "property is locked");
  if (!ownsGroup(state, state.board, space.group, player)) return err("INVALID", "you need the whole group");
  const members = groupMembers(state.board, space.group);
  if (members.some((i) => state.properties[i]!.mortgaged)) return err("INVALID", "a street in this group is mortgaged");
  const lv = level(p);
  if (size === "small" ? lv >= MAX_SMALL : lv !== MAX_SMALL) return err("INVALID", size === "small" ? "no room for another small building" : "a large building needs 4 small ones");
  if (state.rules.evenBuilding && lv > Math.min(...groupLevels(state, space.group))) return err("UNEVEN_BUILD", "build evenly across the group");
  if (size === "small" ? state.bank.small < 1 : state.bank.large < 1) return err("NO_STOCK", `no ${size} buildings left in the bank`);
  const cash = state.players.find((x) => x.id === player)?.cash ?? 0;
  if (cash < space.buildCost) return err("INSUFFICIENT_FUNDS", "not enough cash to build");
  return null;
}

/** Why SellBuilding{idx, size} would be rejected, or null. */
export function sellError(state: GameState, player: PlayerId, idx: SpaceIdx, size: "small" | "large"): RuleError | null {
  if (!inGame(state) || !state.board) return err("ILLEGAL_PHASE", "not in a game");
  const space = streetSpace(state.board, idx);
  const p = state.properties[idx];
  if (!space || !p || p.owner !== player) return err("INVALID", "not your street");
  if (p.lockedBy) return err("ASSET_LOCKED", "property is locked");
  if (size === "small" ? p.large || p.small === 0 : !p.large) return err("INVALID", `no ${size} building to sell`);
  if (state.rules.evenBuilding && level(p) < Math.max(...groupLevels(state, space.group))) return err("UNEVEN_BUILD", "sell evenly across the group");
  return null;
}

/**
 * Remove one level from idx and refund half buildCost per level removed to the owner.
 * A large building under shortage (bank.small < 4) drops to bank.small small ones
 * (reason 'shortageBreak'). No checks: callers check sellError or run liquidation.
 */
export function sellOneLevel(tx: Tx, idx: SpaceIdx, reason: BuildingReason): void {
  const space = streetSpace(tx.board, idx);
  const p = tx.state.properties[idx];
  if (!space || !p || p.owner === null) return;
  const owner = p.owner;
  const half = Math.floor(space.buildCost / 2);
  const bank = tx.state.bank;
  if (p.large) {
    if (bank.small >= MAX_SMALL) {
      tx.emit({ e: "BuildingChanged", idx, small: MAX_SMALL, large: false, bankSmall: bank.small - MAX_SMALL, bankLarge: bank.large + 1, reason });
      transfer(tx, "bank", owner, half, `building:${reason}`);
    } else {
      // Shortage break: only bank.small small buildings can stand in for the large one.
      const k = bank.small;
      tx.emit({ e: "BuildingChanged", idx, small: k, large: false, bankSmall: 0, bankLarge: bank.large + 1, reason: "shortageBreak" });
      transfer(tx, "bank", owner, half * (MAX_SMALL + 1 - k), "building:shortageBreak");
    }
  } else if (p.small > 0) {
    tx.emit({ e: "BuildingChanged", idx, small: p.small - 1, large: false, bankSmall: bank.small + 1, bankLarge: bank.large, reason });
    transfer(tx, "bank", owner, half, `building:${reason}`);
  }
}

/** Bankruptcy: every building of `player` back to stock. refund = half cost to the player first (to a player creditor); no refund to the bank. */
export function clearBuildingsOf(tx: Tx, player: PlayerId, refund: boolean): void {
  for (const idx of ownedBy(tx.state, player)) {
    const space = streetSpace(tx.board, idx);
    const p = tx.state.properties[idx]!;
    if (!space || (!p.large && p.small === 0)) continue;
    const bank = tx.state.bank;
    tx.emit({ e: "BuildingChanged", idx, small: 0, large: false, bankSmall: bank.small + p.small, bankLarge: bank.large + (p.large ? 1 : 0), reason: "bankruptcy" });
    if (refund) transfer(tx, "bank", player, Math.floor(space.buildCost / 2) * level(p), "building:bankruptcy");
  }
}

export const decideBuild: PlayerHandler<"Build"> = (tx, actor, cmd) => {
  const e = buildError(tx.state, actor.id, cmd.idx, cmd.size);
  if (e) reject(e.code, e.msg);
  const space = streetSpace(tx.board, cmd.idx)!;
  const p = tx.state.properties[cmd.idx]!;
  transfer(tx, actor.id, "bank", space.buildCost, "build");
  const bank = tx.state.bank;
  if (cmd.size === "small") {
    tx.emit({ e: "BuildingChanged", idx: cmd.idx, small: p.small + 1, large: false, bankSmall: bank.small - 1, bankLarge: bank.large, reason: "build" });
  } else {
    tx.emit({ e: "BuildingChanged", idx: cmd.idx, small: 0, large: true, bankSmall: bank.small + MAX_SMALL, bankLarge: bank.large - 1, reason: "build" });
  }
};

export const decideSellBuilding: PlayerHandler<"SellBuilding"> = (tx, actor, cmd) => {
  const e = sellError(tx.state, actor.id, cmd.idx, cmd.size);
  if (e) reject(e.code, e.msg);
  sellOneLevel(tx, cmd.idx, "sell");
};

/** Every Build / SellBuilding the player could send now. */
export const legalBuilding: LegalFn = (state, player) => {
  if (!inGame(state) || !state.board) return [];
  const out: Command[] = [];
  for (const idx of ownedBy(state, player.id)) {
    if (!streetSpace(state.board, idx)) continue;
    for (const size of ["small", "large"] as const) {
      if (!buildError(state, player.id, idx, size)) out.push({ type: "Build", idx, size });
      if (!sellError(state, player.id, idx, size)) out.push({ type: "SellBuilding", idx, size });
    }
  }
  return out;
};
