// Board checks: zod shape (protocol) plus the semantic rules from plan §5.2.
import type { BoardDef, Space } from "@game/engine";
import { BoardDef as BoardSchema } from "@game/protocol";

export const BOARD_LENGTHS: readonly number[] = [40, 48, 60];

/** Every problem found, empty when the board is valid. */
export function boardErrors(board: BoardDef): string[] {
  const parsed = BoardSchema.safeParse(board);
  if (!parsed.success) return parsed.error.issues.map((i) => `shape: ${i.path.join(".")}: ${i.message}`);
  const errs: string[] = [];
  const sp = board.spaces;
  const L = sp.length;
  const count = (k: Space["kind"]) => sp.filter((s) => s.kind === k).length;

  // layout
  if (!BOARD_LENGTHS.includes(L)) errs.push(`length ${L} is not one of ${BOARD_LENGTHS.join("/")}`);
  sp.forEach((s, i) => s.idx !== i && errs.push(`space ${i} has idx ${s.idx}`));
  if (sp[0]?.kind !== "start") errs.push("space 0 must be start");
  if (sp[L / 4]?.kind !== "holdingCell") errs.push(`space ${L / 4} must be the holding cell`);
  if (sp[(3 * L) / 4]?.kind !== "goToCell") errs.push(`space ${(3 * L) / 4} must be go-to-cell`);
  if (count("start") !== 1) errs.push("exactly one start");
  if (count("holdingCell") !== 1) errs.push("exactly one holding cell");
  if (count("goToCell") !== 1) errs.push("exactly one go-to-cell");

  // groups
  const streets = sp.filter((s): s is Extract<Space, { kind: "street" }> => s.kind === "street");
  for (const [g, members] of Object.entries(board.groups)) {
    const actual = streets.filter((s) => s.group === g).map((s) => s.idx);
    if (actual.join() !== [...members].join()) errs.push(`group ${g} lists [${members.join()}] but streets are [${actual.join()}]`);
    if (members.length < 2 || members.length > 4) errs.push(`group ${g} has ${members.length} streets (2-4)`);
    const costs = new Set(actual.map((i) => (sp[i] as Extract<Space, { kind: "street" }>).buildCost));
    if (costs.size > 1) errs.push(`group ${g} has mixed build costs`);
  }
  for (const s of streets) if (!(s.group in board.groups)) errs.push(`street ${s.idx} group ${s.group} is not listed`);

  // prices and rents
  for (let i = 1; i < streets.length; i++) {
    if (streets[i]!.price < streets[i - 1]!.price) errs.push(`street ${streets[i]!.idx} price goes down`);
  }
  for (const s of streets) {
    for (let k = 1; k < 6; k++) if (s.rent[k]! < s.rent[k - 1]!) errs.push(`street ${s.idx} rent goes down at level ${k}`);
  }
  if (board.economy.transitMultipliers.length !== count("transit")) errs.push("transitMultipliers length must equal the number of transit spaces");
  for (const s of sp) {
    if (s.kind === "utility" && s.multipliers.length !== count("utility")) errs.push(`utility ${s.idx} needs one multiplier per utility`);
  }

  // decks
  const ids = new Set<string>();
  for (const kind of ["deckA", "deckB"] as const) {
    const deck = board.decks[kind];
    const used = sp.some((s) => s.kind === "card" && s.deck === kind);
    if (used && deck.length === 0) errs.push(`${kind} is used but empty`);
    if (deck.length > 0 && !deck.some((c) => c.effect.t === "releasePass")) errs.push(`${kind} has no release pass`);
    for (const c of deck) {
      if (c.deck !== kind) errs.push(`card ${c.id} is in ${kind} but says ${c.deck}`);
      if (ids.has(c.id)) errs.push(`card id ${c.id} is not unique`);
      ids.add(c.id);
      const e = c.effect;
      if (e.t === "moveTo" && (e.idx < 0 || e.idx >= L)) errs.push(`card ${c.id} moves off the board`);
      if (e.t === "moveToNearest" && count(e.kind) === 0) errs.push(`card ${c.id} needs a ${e.kind} space`);
    }
  }
  if (board.stock.small < 4 || board.stock.large < 1) errs.push("stock must allow at least one large building");
  return errs;
}

/** Throws with every problem listed. */
export function assertBoard(board: BoardDef): BoardDef {
  const errs = boardErrors(board);
  if (errs.length) throw new Error(`board ${board.id}:\n${errs.join("\n")}`);
  return board;
}
