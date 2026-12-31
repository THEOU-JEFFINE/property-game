// Content as data (plan §5.2): boards, decks, rules presets and the placeholder theme.
import type { BoardDef, ContentPort } from "@game/engine";
import { CLASSIC40, classic40Board } from "./boards/classic40";
import { MID48, mid48Board } from "./boards/mid48";
import { PARTY60, PARTY60_TUNED, party60Board } from "./boards/party60";
import type { BoardEconomyParams } from "./boards/rent";
import { resolveRules } from "./presets";
import { placeholderTheme } from "./themes/placeholder";
import { assertBoard } from "./validate";

export { CLASSIC40, classic40Board } from "./boards/classic40";
export { MID48, mid48Board } from "./boards/mid48";
export { PARTY60, PARTY60_TUNED, party60Board } from "./boards/party60";
export { rentRow, type BoardEconomyParams } from "./boards/rent";
export * from "./presets";
export * from "./validate";
export * from "./themes/placeholder";

/** Every board, validated at import time (a bad board fails fast, in tests and at boot). */
export const BOARDS: readonly BoardDef[] = [assertBoard(CLASSIC40), assertBoard(MID48), assertBoard(PARTY60)];

/** Board builders by id, for the tuning tool: the same board with other economy numbers. */
export const BOARD_BUILDERS: Readonly<Record<string, (p?: BoardEconomyParams) => BoardDef>> = {
  classic40: classic40Board,
  mid48: mid48Board,
  party60: party60Board,
};

/** The board-builder levers each board uses when a lever is unset (the tuning tool starts here). */
export const BOARD_DEFAULT_LEVERS: Readonly<Record<string, { rentScale: number; buildRentScale: number; buildCostScale: number }>> = {
  classic40: { rentScale: 1, buildRentScale: 1, buildCostScale: 1 },
  mid48: { rentScale: 1, buildRentScale: 1, buildCostScale: 1 },
  party60: { rentScale: PARTY60_TUNED.rentScale, buildRentScale: 1, buildCostScale: 1 },
};

export const boardById = (id: string): BoardDef | null => BOARDS.find((b) => b.id === id) ?? null;

export const PLACEHOLDER_THEME = placeholderTheme(BOARDS);

/** A content port over these boards (the tuning tool passes variant boards). Boards are validated. */
export function makeContentPort(boards: readonly BoardDef[]): ContentPort {
  for (const b of boards) assertBoard(b);
  const find = (id: string): BoardDef | null => boards.find((b) => b.id === id) ?? null;
  return { resolveRules: (choice, playerCount) => resolveRules(choice, playerCount, find), board: find };
}

/** What decide gets as ctx.content (server, LocalTransport, sim). */
export const contentPort: ContentPort = {
  resolveRules: (choice, playerCount) => resolveRules(choice, playerCount, boardById),
  board: boardById,
};
