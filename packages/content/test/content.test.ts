import type { BoardDef } from "@game/engine";
import { BoardDef as BoardSchema, HouseRules as HouseRulesSchema } from "@game/protocol";
import { describe, expect, it } from "vitest";
import {
  BOARDS,
  CLASSIC40,
  PARTY60,
  PLACEHOLDER_THEME,
  PRESETS,
  boardErrors,
  contentPort,
  presetForPlayerCount,
  resolveRules,
  boardById,
} from "../src";

const count = (b: BoardDef, kind: string) => b.spaces.filter((s) => s.kind === kind).length;

describe("boards", () => {
  it.each(BOARDS.map((b) => [b.id, b] as const))("%s passes the zod schema and every semantic check", (_id, b) => {
    expect(BoardSchema.safeParse(b).success).toBe(true);
    expect(boardErrors(b)).toEqual([]);
  });

  it("classic40 has 40 spaces and 28 properties", () => {
    expect(CLASSIC40.spaces).toHaveLength(40);
    expect(count(CLASSIC40, "street")).toBe(22);
    expect(Object.keys(CLASSIC40.groups)).toHaveLength(8);
    expect(count(CLASSIC40, "transit")).toBe(4);
    expect(count(CLASSIC40, "utility")).toBe(2);
    expect(count(CLASSIC40, "card")).toBe(6);
    expect(count(CLASSIC40, "tax")).toBe(2);
  });

  it("party60 matches plan §5.4", () => {
    expect(PARTY60.spaces).toHaveLength(60);
    expect(count(PARTY60, "street")).toBe(36);
    expect(Object.values(PARTY60.groups).every((g) => g.length === 3)).toBe(true);
    expect(Object.keys(PARTY60.groups)).toHaveLength(12);
    expect(count(PARTY60, "transit")).toBe(6);
    expect(count(PARTY60, "utility")).toBe(3);
    expect(PARTY60.spaces.find((s) => s.kind === "utility")).toMatchObject({ multipliers: [4, 10, 20] });
    expect(count(PARTY60, "card")).toBe(6);
    expect(count(PARTY60, "tax")).toBe(3);
    // 4 corners (start, cell, rest, go-to-cell) + 2 rest spaces on the sides.
    expect(count(PARTY60, "free")).toBe(3);
    expect(PARTY60.stock).toEqual({ small: 48, large: 18 });
  });

  it("the validator catches broken boards", () => {
    const bad = (patch: (b: BoardDef) => BoardDef) => boardErrors(patch(JSON.parse(JSON.stringify(CLASSIC40)) as BoardDef));
    expect(bad((b) => ({ ...b, decks: { ...b.decks, deckA: b.decks.deckA.filter((c) => c.effect.t !== "releasePass") } }))).toContain("deckA has no release pass");
    expect(bad((b) => ({ ...b, spaces: b.spaces.slice(0, 39) })).some((e) => e.startsWith("length"))).toBe(true);
    expect(bad((b) => ({ ...b, groups: { ...b.groups, c1: [1] } })).some((e) => e.includes("group c1"))).toBe(true);
    expect(
      bad((b) => ({ ...b, spaces: b.spaces.map((s) => (s.kind === "street" && s.idx === 39 ? { ...s, price: 10 } : s)) })).some((e) => e.includes("price goes down")),
    ).toBe(true);
    expect(bad((b) => ({ ...b, economy: { ...b.economy, transitMultipliers: [1, 2] } })).some((e) => e.includes("transitMultipliers"))).toBe(true);
  });
});

describe("theme", () => {
  it("names every space and card of every board, and stays neutral", () => {
    for (const b of BOARDS) {
      const t = PLACEHOLDER_THEME.boards[b.id]!;
      expect(t.spaces).toHaveLength(b.spaces.length);
      expect(new Set(t.spaces.filter((n) => n.startsWith("District"))).size).toBe(count(b, "street"));
      for (const c of [...b.decks.deckA, ...b.decks.deckB]) expect(t.cards[c.id]!.length).toBeGreaterThan(5);
      expect(Object.keys(t.groupColors)).toEqual(Object.keys(b.groups));
    }
  });

  it("says 'roll' on a utility card only when the engine rolls fresh dice", () => {
    for (const b of BOARDS) {
      const t = PLACEHOLDER_THEME.boards[b.id]!;
      for (const c of [...b.decks.deckA, ...b.decks.deckB]) {
        if (c.effect.t !== "moveToNearest" || c.effect.kind !== "utility") continue;
        expect(t.cards[c.id]!.includes("roll"), c.id).toBe(!!c.effect.reroll);
      }
    }
  });
});

describe("rules presets", () => {
  it("auto picks by player count", () => {
    expect([2, 6, 7, 9, 10, 12].map((n) => presetForPlayerCount(n).id)).toEqual(["classic", "classic", "mid", "mid", "party12", "party12"]);
  });

  it.each(PRESETS.map((p) => [p.id] as const))("%s resolves to valid rules on an existing board", (id) => {
    const r = resolveRules({ preset: id }, 4, boardById);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(HouseRulesSchema.safeParse(r.rules).success).toBe(true);
    expect(boardById(r.rules.board)).not.toBeNull();
    expect(r.rules.end).toEqual({ mode: "lastStanding" });
  });

  it("party12 follows plan §5.4", () => {
    const r = contentPort.resolveRules({ preset: "auto" }, 12);
    if (!r.ok) throw new Error(r.msg);
    expect(r.rules.board).toBe("party60");
    expect(r.rules.boostDie).toBe(true);
    expect(r.rules.stock).toEqual({ small: 48, large: 18 });
    expect(r.rules.timers).toMatchObject({ rollMs: 15_000, decideMs: 15_000, auctionMs: 10_000, auctionExtendMs: 3_000, auctionMaxMs: 30_000, raiseFundsMs: 60_000, tradeTtlMs: 120_000, turnBudgetMs: 45_000 });
    expect(r.rules.afk.reconnectMs).toBe(180_000);
    const mid = contentPort.resolveRules({ preset: "auto" }, 8);
    if (!mid.ok) throw new Error(mid.msg);
    expect(mid.rules.startingCash).toBe(1800);
  });

  it("overrides merge one level and are validated", () => {
    const r = contentPort.resolveRules({ preset: "classic", overrides: { boostDie: true, timers: { rollMs: 2_000 }, afk: { reconnectMs: 60_000 } } }, 3);
    if (!r.ok) throw new Error(r.msg);
    expect(r.rules.boostDie).toBe(true);
    expect(r.rules.timers.rollMs).toBe(2_000);
    expect(r.rules.timers.decideMs).toBe(30_000);
    expect(r.rules.afk).toEqual({ maxStrikes: 3, reconnectMs: 60_000, noHumansSuspendMs: 600_000 });
    expect(contentPort.resolveRules({ preset: "classic", overrides: { afk: { reconnectMs: 1_000 } } }, 3).ok).toBe(false);
    expect(contentPort.resolveRules({ preset: "nope" }, 3)).toEqual({ ok: false, msg: "unknown preset nope" });
  });

  it("a board override takes that board's economics", () => {
    const r = contentPort.resolveRules({ preset: "classic", overrides: { board: "party60" } }, 4);
    if (!r.ok) throw new Error(r.msg);
    expect(r.rules).toMatchObject({ board: "party60", startingCash: 2100, salary: 300, stock: { small: 48, large: 18 }, boostDie: false });
    expect(contentPort.resolveRules({ preset: "classic", overrides: { board: "nowhere" } }, 4).ok).toBe(false);
  });

  it("content port finds boards", () => {
    expect(contentPort.board("classic40")).toBe(CLASSIC40);
    expect(contentPort.board("x")).toBeNull();
  });
});
