// Content as data (plan §5.2): boards, decks, rules presets and the placeholder theme.
import type { BoardDef, ContentPort } from "@game/engine";
import { CLASSIC40 } from "./boards/classic40";
import { PARTY60 } from "./boards/party60";
import { resolveRules } from "./presets";
import { placeholderTheme } from "./themes/placeholder";
import { assertBoard } from "./validate";

export { CLASSIC40 } from "./boards/classic40";
export { PARTY60 } from "./boards/party60";
export { rentRow } from "./boards/rent";
export * from "./presets";
export * from "./validate";
export * from "./themes/placeholder";

/** Every board, validated at import time (a bad board fails fast, in tests and at boot). */
export const BOARDS: readonly BoardDef[] = [assertBoard(CLASSIC40), assertBoard(PARTY60)];

export const boardById = (id: string): BoardDef | null => BOARDS.find((b) => b.id === id) ?? null;

export const PLACEHOLDER_THEME = placeholderTheme(BOARDS);

/** What decide gets as ctx.content (server, LocalTransport, sim). */
export const contentPort: ContentPort = {
  resolveRules: (choice, playerCount) => resolveRules(choice, playerCount, boardById),
  board: boardById,
};
