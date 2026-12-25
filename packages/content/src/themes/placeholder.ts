// Neutral placeholder theme (Stage 6 brings the real one). Names, card text and group
// colours only; no economics here. All text is original.
import type { BoardDef, CardEffect, CardId, GroupId, SpaceIdx } from "@game/engine";

/** Theme data for one board. Plain JSON. */
export interface BoardTheme {
  /** Display name per space, index = idx. */
  spaces: string[];
  cards: Record<CardId, string>;
  /** "#rrggbb" per street group. */
  groupColors: Record<GroupId, string>;
}

export interface ThemeDef {
  id: string;
  name: string;
  deckNames: { deckA: string; deckB: string };
  boards: Record<string, BoardTheme>;
}

const GROUP_COLORS = ["#8d6e63", "#4fc3f7", "#ba68c8", "#ffb74d", "#e57373", "#fff176", "#81c784", "#5c6bc0", "#a1887f", "#4db6ac", "#f06292", "#90a4ae"];

function nth(board: BoardDef, idx: SpaceIdx, kind: string): number {
  return board.spaces.filter((s) => s.kind === kind && s.idx <= idx).length;
}

function spaceName(board: BoardDef, idx: SpaceIdx): string {
  const s = board.spaces[idx];
  if (!s) return `Space ${idx}`;
  switch (s.kind) {
    case "start":
      return "Start";
    case "street": {
      const groups = Object.keys(board.groups);
      const g = groups.indexOf(s.group) + 1;
      const lot = (board.groups[s.group] ?? []).indexOf(idx) + 1;
      return `District ${g} Lot ${lot}`;
    }
    case "transit":
      return `Transit Line ${nth(board, idx, "transit")}`;
    case "utility":
      return `Utility ${nth(board, idx, "utility")}`;
    case "card":
      return s.deck === "deckA" ? "Deck A" : "Deck B";
    case "tax":
      return s.pctOfNetWorth ? "Asset Levy" : "Service Fee";
    case "holdingCell":
      return "Holding Cell";
    case "goToCell":
      return "Go To Holding Cell";
    case "free":
      return "Rest Area";
  }
}

const money = (n: number) => `${Math.abs(n)}`;

/** Placeholder text generated from the effect, so it always matches the economics. */
function effectText(board: BoardDef, e: CardEffect): string {
  switch (e.t) {
    case "moveTo":
      return e.idx === 0 ? "Head back to Start and collect your salary." : `Travel to ${spaceName(board, e.idx)}.${e.collectStart ? " Collect salary if you pass Start." : ""}`;
    case "moveBy":
      return e.n > 0 ? `Walk ahead ${e.n} spaces.` : `Step back ${-e.n} spaces.`;
    case "moveToNearest": {
      if (e.kind === "transit") return `Ride to the next transit line. If someone owns it, pay ${e.rentMultiplier}x the rent.`;
      // Only a reroll card rolls fresh dice; otherwise the usual utility rent applies.
      if (e.reroll) return `Go to the next utility. If someone owns it, roll and pay ${e.rentMultiplier}x the roll.`;
      const rent = e.rentMultiplier === 1 ? "pay rent as usual" : `pay ${e.rentMultiplier}x the usual rent`;
      return `Go to the next utility. If someone owns it, ${rent}.`;
    }
    case "bank":
      return e.amount >= 0 ? `A small windfall: receive ${money(e.amount)}.` : `An unexpected bill: pay ${money(e.amount)}.`;
    case "eachPlayer":
      return e.amount >= 0 ? `Every other player sends you ${money(e.amount)}.` : `Send ${money(e.amount)} to every other player.`;
    case "repairs":
      return `Upkeep due: pay ${e.perSmall} per small building and ${e.perLarge} per large building.`;
    case "goToCell":
      return "Report to the Holding Cell. Do not pass Start.";
    case "releasePass":
      return "Release pass: keep this card and use it to leave the Holding Cell.";
  }
}

/** Build the placeholder theme data for a board. */
export function placeholderBoardTheme(board: BoardDef): BoardTheme {
  const groupColors: Record<GroupId, string> = {};
  Object.keys(board.groups).forEach((g, i) => (groupColors[g] = GROUP_COLORS[i % GROUP_COLORS.length]!));
  const cards: Record<CardId, string> = {};
  for (const c of [...board.decks.deckA, ...board.decks.deckB]) cards[c.id] = effectText(board, c.effect);
  return { spaces: board.spaces.map((s) => spaceName(board, s.idx)), cards, groupColors };
}

export function placeholderTheme(boards: readonly BoardDef[]): ThemeDef {
  const out: Record<string, BoardTheme> = {};
  for (const b of boards) out[b.id] = placeholderBoardTheme(b);
  return { id: "placeholder", name: "Placeholder", deckNames: { deckA: "Deck A", deckB: "Deck B" }, boards: out };
}
