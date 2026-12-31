// Stage 3 content: the 48-space board, the mid preset on it, and the tuning builders
// (docs/stage3-design.md §7.4, §8.2).
import { stateHash, type BoardDef, type Space } from "@game/engine";
import { describe, expect, it } from "vitest";
import {
  BOARD_BUILDERS,
  BOARDS,
  CLASSIC40,
  MID48,
  PARTY60,
  PLACEHOLDER_THEME,
  boardErrors,
  contentPort,
  makeContentPort,
  mid48Board,
  party60Board,
  rentRow,
} from "../src";

const count = (b: BoardDef, kind: Space["kind"]) => b.spaces.filter((s) => s.kind === kind).length;
const streets = (b: BoardDef) => b.spaces.filter((s): s is Extract<Space, { kind: "street" }> => s.kind === "street");

describe("mid48", () => {
  it("passes every check and has the §7.1 counts", () => {
    expect(boardErrors(MID48)).toEqual([]);
    expect(MID48.spaces).toHaveLength(48);
    expect(count(MID48, "street")).toBe(28);
    expect(count(MID48, "transit")).toBe(4);
    expect(count(MID48, "utility")).toBe(3);
    expect(count(MID48, "card")).toBe(6);
    expect(MID48.spaces.filter((s) => s.kind === "card" && s.deck === "deckA")).toHaveLength(3);
    expect(count(MID48, "tax")).toBe(2);
    // corner rest space plus one on side 2
    expect(count(MID48, "free")).toBe(2);
    expect(count(MID48, "street") + count(MID48, "transit") + count(MID48, "utility")).toBe(35);
    expect(MID48.spaces.map((s) => s.kind).filter((_, i) => i % 12 === 0)).toEqual(["start", "holdingCell", "free", "goToCell"]);
  });

  it("has 10 groups of 2-3 with the §7.2 prices and build costs", () => {
    const sizes = Object.values(MID48.groups).map((g) => g.length);
    expect(Object.keys(MID48.groups)).toEqual(["p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8", "p9", "p10"]);
    expect(sizes).toEqual([2, 3, 3, 3, 3, 3, 3, 3, 3, 2]);
    const firsts = Object.values(MID48.groups).map((g) => (MID48.spaces[g[0]!] as Extract<Space, { kind: "street" }>).price);
    expect(firsts).toEqual([60, 100, 140, 170, 210, 250, 290, 330, 360, 400]);
    const costs = Object.values(MID48.groups).map((g) => (MID48.spaces[g[0]!] as Extract<Space, { kind: "street" }>).buildCost);
    expect(costs).toEqual([50, 50, 50, 100, 100, 150, 150, 200, 200, 200]);
    for (const s of streets(MID48)) expect(s.rent).toEqual(rentRow(s.price));
    expect(MID48.spaces.find((s) => s.kind === "utility")).toMatchObject({ multipliers: [4, 10, 20] });
    expect(MID48.economy).toEqual({ startingCash: 1800, salary: 240, transitMultipliers: [1, 2, 4, 8] });
    expect(MID48.stock).toEqual({ small: 40, large: 15 });
  });

  it("deck A targets exist and are the right kinds", () => {
    const targets = MID48.decks.deckA.flatMap((c) => (c.effect.t === "moveTo" ? [c.effect.idx] : []));
    expect(targets.map((i) => MID48.spaces[i]!.kind)).toEqual(["free", "street", "street", "transit"]);
  });

  it.each([7, 8, 9])("auto with %i players resolves to mid48 with 1800 cash, 240 salary and 40/15 stock", (n) => {
    const r = contentPort.resolveRules({ preset: "auto" }, n);
    if (!r.ok) throw new Error(r.msg);
    expect(r.rules).toMatchObject({ board: "mid48", startingCash: 1800, salary: 240, stock: { small: 40, large: 15 }, boostDie: false, bankBankruptcy: "auctionAll" });
  });

  it("the theme names every space", () => {
    const t = PLACEHOLDER_THEME.boards.mid48!;
    expect(t.spaces).toHaveLength(48);
    expect(new Set(t.spaces.filter((n) => n.startsWith("District"))).size).toBe(28);
    expect(Object.keys(t.groupColors)).toEqual(Object.keys(MID48.groups));
  });
});

describe("board builders", () => {
  it("default builders give today's boards byte for byte", () => {
    // Hashes of CLASSIC40 and PARTY60 before the builder refactor; party60 with its Stage 2
    // numbers (rents x1, 2100 cash, version 1) still gives the old board.
    expect(stateHash(CLASSIC40)).toBe("1b65f8cb3a3d1dc6");
    expect(stateHash({ ...party60Board({ rentScale: 1, startingCash: 2100 }), version: 1 })).toBe("f3f9930598cb01fc");
    // Stage 3 tuned party60 (version 2). Changing it is a deliberate balance change.
    expect(stateHash(PARTY60)).toBe("616aa661d94a9e47");
    expect(BOARDS.map((b) => b.id)).toEqual(["classic40", "mid48", "party60"]);
    for (const b of BOARDS) expect(BOARD_BUILDERS[b.id]!()).toEqual(b);
  });

  it("levers change rents, costs and economy and keep the board valid", () => {
    const b = party60Board({ rentScale: 1.3, buildRentScale: 0.9, buildCostScale: 1.2, transitBaseRent: 30, startingCash: 2000, salary: 280, stock: { small: 52, large: 20 } });
    expect(boardErrors(b)).toEqual([]);
    const s = streets(b)[0]!;
    expect(s.rent).toEqual(rentRow(s.price, 1.3, 0.9));
    expect(s.rent[0]).toBe(Math.max(2, Math.round(rentRow(s.price)[0] * 1.3)));
    expect(s.buildCost).toBe(60);
    expect(b.spaces.find((x) => x.kind === "transit")).toMatchObject({ baseRent: 30 });
    expect(b.economy).toMatchObject({ startingCash: 2000, salary: 280 });
    expect(b.stock).toEqual({ small: 52, large: 20 });
    for (const scale of [0.8, 1.6]) for (const top of [0.8, 1.3]) expect(boardErrors(mid48Board({ rentScale: scale, buildRentScale: top }))).toEqual([]);
  });

  it("makeContentPort serves the given boards", () => {
    const variant = mid48Board({ rentScale: 1.2 });
    const port = makeContentPort([CLASSIC40, variant, PARTY60]);
    expect(port.board("mid48")).toBe(variant);
    const r = port.resolveRules({ preset: "mid" }, 8);
    if (!r.ok) throw new Error(r.msg);
    expect(r.rules.board).toBe("mid48");
    expect(port.board("nope")).toBeNull();
    expect(() => makeContentPort([{ ...variant, spaces: variant.spaces.slice(1) }])).toThrow();
  });
});
