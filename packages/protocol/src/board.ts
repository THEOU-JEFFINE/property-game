// zod for the engine's static content types (BoardDef, Space, CardDef). Shape and bounds
// only; @game/content adds the semantic board checks. Tied to the engine types below.
import type { BoardDef as EngineBoardDef, CardDef as EngineCardDef, CardEffect as EngineCardEffect, Space as EngineSpace } from "@game/engine";
import { z } from "zod";
import { type Mutual } from "./tie";

export const Money = z.number().int().min(0).max(10_000_000);
/** Signed money (card effects). */
export const SignedMoney = z.number().int().min(-10_000_000).max(10_000_000);
export const SpaceIdx = z.number().int().min(0).max(63);
export const DeckKind = z.enum(["deckA", "deckB"]);
export const GroupId = z.string().regex(/^[A-Za-z0-9_-]{1,32}$/);
export const CardId = z.string().regex(/^[A-Za-z0-9_-]{1,32}$/);
const Mult = z.number().int().min(1).max(1000);

export const Space = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("start"), idx: SpaceIdx }),
  z.object({
    kind: z.literal("street"),
    idx: SpaceIdx,
    group: GroupId,
    price: Money,
    buildCost: Money,
    rent: z.tuple([Money, Money, Money, Money, Money, Money]).readonly(),
  }),
  z.object({ kind: z.literal("transit"), idx: SpaceIdx, price: Money, baseRent: Money }),
  z.object({ kind: z.literal("utility"), idx: SpaceIdx, price: Money, multipliers: z.array(Mult).min(1).max(12).readonly() }),
  z.object({ kind: z.literal("card"), idx: SpaceIdx, deck: DeckKind }),
  z.object({ kind: z.literal("tax"), idx: SpaceIdx, amount: Money, pctOfNetWorth: z.number().int().min(1).max(100).optional() }),
  z.object({ kind: z.literal("holdingCell"), idx: SpaceIdx }),
  z.object({ kind: z.literal("goToCell"), idx: SpaceIdx }),
  z.object({ kind: z.literal("free"), idx: SpaceIdx }),
]);
export type Space = z.infer<typeof Space>;

export const CardEffect = z.discriminatedUnion("t", [
  z.object({ t: z.literal("moveTo"), idx: SpaceIdx, collectStart: z.boolean() }),
  z.object({ t: z.literal("moveBy"), n: z.number().int().min(-20).max(20).refine((n) => n !== 0, "n must not be 0") }),
  z.object({ t: z.literal("moveToNearest"), kind: z.enum(["transit", "utility"]), rentMultiplier: Mult, reroll: z.boolean().optional() }),
  z.object({ t: z.literal("bank"), amount: SignedMoney }),
  z.object({ t: z.literal("eachPlayer"), amount: SignedMoney }),
  z.object({ t: z.literal("repairs"), perSmall: Money, perLarge: Money }),
  z.object({ t: z.literal("goToCell") }),
  z.object({ t: z.literal("releasePass") }),
]);
export type CardEffect = z.infer<typeof CardEffect>;

export const CardDef = z.object({ id: CardId, deck: DeckKind, effect: CardEffect });
export type CardDef = z.infer<typeof CardDef>;

export const BoardDef = z.object({
  id: z.string().regex(/^[a-z0-9-]{1,32}$/),
  version: z.number().int().min(1),
  spaces: z.array(Space).min(8).max(64).readonly(),
  groups: z.record(GroupId, z.array(SpaceIdx).min(1).max(6).readonly()),
  decks: z.object({ deckA: z.array(CardDef).max(64).readonly(), deckB: z.array(CardDef).max(64).readonly() }),
  stock: z.object({ small: z.number().int().min(0).max(500), large: z.number().int().min(0).max(200) }),
  economy: z.object({ startingCash: Money, salary: Money, transitMultipliers: z.array(Mult).max(12).readonly() }),
});
export type BoardDef = z.infer<typeof BoardDef>;

const spaceTie: Mutual<Space, EngineSpace> = true;
const effectTie: Mutual<CardEffect, EngineCardEffect> = true;
const cardTie: Mutual<CardDef, EngineCardDef> = true;
const boardTie: Mutual<BoardDef, EngineBoardDef> = true;
void spaceTie;
void effectTie;
void cardTie;
void boardTie;
