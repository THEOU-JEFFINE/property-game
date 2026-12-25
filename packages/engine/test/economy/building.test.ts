// Group B: buildings (§5.10): even building, first-come stock, large, half refunds, shortage break.
import { describe, expect, it } from "vitest";
import { buildError, clearBuildingsOf, decideBuild, decideSellBuilding, legalBuilding, sellError, sellOneLevel } from "../../src/economy/building";
import { Table, pid } from "../fixtures";
import { codeOf, handle, step } from "../fixtures/economy";

const P0 = pid(0);
const P1 = pid(1);

const build = (t: Table, who: string, idx: number, size: "small" | "large" = "small") => handle(t, decideBuild, who, { type: "Build", idx, size });
const sell = (t: Table, who: string, idx: number, size: "small" | "large" = "small") => handle(t, decideSellBuilding, who, { type: "SellBuilding", idx, size });
const levels = (t: Table, idxs: number[]) => idxs.map((i) => (t.state.properties[i]!.large ? 5 : t.state.properties[i]!.small));

describe("buildError", () => {
  type O = { small?: number; large?: boolean; mortgaged?: boolean };
  const g1 = (a: O = {}, b: O = {}) => (t: Table) => t.own(1, P0, a).own(3, P0, b);
  it.each([
    { name: "first small", setup: g1(), idx: 1, size: "small" as const, code: null },
    { name: "not a street", setup: (t: Table) => t.own(5, P0), idx: 5, size: "small" as const, code: "INVALID" },
    { name: "not the owner", setup: (t: Table) => t.own(1, P1).own(3, P1), idx: 1, size: "small" as const, code: "INVALID" },
    { name: "group not complete", setup: (t: Table) => t.own(1, P0), idx: 1, size: "small" as const, code: "INVALID" },
    { name: "group split between owners", setup: (t: Table) => t.own(1, P0).own(3, P1), idx: 1, size: "small" as const, code: "INVALID" },
    { name: "a member mortgaged", setup: g1({}, { mortgaged: true }), idx: 1, size: "small" as const, code: "INVALID" },
    { name: "itself mortgaged", setup: g1({ mortgaged: true }), idx: 1, size: "small" as const, code: "INVALID" },
    { name: "uneven small", setup: g1({ small: 1 }), idx: 1, size: "small" as const, code: "UNEVEN_BUILD" },
    { name: "even again", setup: g1({ small: 1 }), idx: 3, size: "small" as const, code: null },
    { name: "fifth small", setup: g1({ small: 4 }, { small: 4 }), idx: 1, size: "small" as const, code: "INVALID" },
    { name: "small on large", setup: g1({ large: true }, { large: true }), idx: 1, size: "small" as const, code: "INVALID" },
    { name: "large without 4 small", setup: g1({ small: 3 }, { small: 3 }), idx: 1, size: "large" as const, code: "INVALID" },
    { name: "large on 4 small", setup: g1({ small: 4 }, { small: 4 }), idx: 1, size: "large" as const, code: null },
    { name: "large next to a large", setup: g1({ small: 4 }, { large: true }), idx: 1, size: "large" as const, code: null },
    { name: "second large", setup: g1({ large: true }, { large: true }), idx: 1, size: "large" as const, code: "INVALID" },
    { name: "large uneven", setup: g1({ small: 4 }, { small: 3 }), idx: 1, size: "large" as const, code: "UNEVEN_BUILD" },
    { name: "short of cash", setup: (t: Table) => g1()(t).setCash(P0, 49), idx: 1, size: "small" as const, code: "INSUFFICIENT_FUNDS" },
    { name: "exact cash", setup: (t: Table) => g1()(t).setCash(P0, 50), idx: 1, size: "small" as const, code: null },
  ])("$name: $code", ({ setup, idx, size, code }) => {
    const t = Table.game({ players: 2 });
    setup(t);
    expect(buildError(t.state, P0, idx, size)?.code ?? null).toBe(code);
  });

  it("uneven builds allowed when evenBuilding is off", () => {
    const t = Table.game({ players: 2, rules: { evenBuilding: false } }).own(1, P0, { small: 3 }).own(3, P0);
    expect(buildError(t.state, P0, 1, "small")).toBeNull();
  });

  it("ILLEGAL_PHASE in the lobby", () => {
    expect(buildError(Table.lobby().state, P0, 1, "small")?.code).toBe("ILLEGAL_PHASE");
  });
});

describe("Build", () => {
  it("small: pay the cost, one from stock", () => {
    const t = Table.game({ players: 2 }).own(1, P0).own(3, P0);
    const r = build(t, P0, 1);
    expect(r.ok && r.events).toEqual([
      { e: "MoneyTransferred", from: P0, to: "bank", amount: 50, reason: "build" },
      { e: "BuildingChanged", idx: 1, small: 1, large: false, bankSmall: 7, bankLarge: 2, reason: "build" },
    ]);
    expect(t.player(P0).cash).toBe(1450);
  });

  it("even building across a group", () => {
    const t = Table.game({ players: 2 }).own(6, P0).own(7, P0).own(8, P0);
    const g = [6, 7, 8];
    expect(codeOf(build(t, P0, 6))).toBe("ok");
    expect(codeOf(build(t, P0, 6))).toBe("UNEVEN_BUILD");
    expect(codeOf(build(t, P0, 7))).toBe("ok");
    expect(codeOf(build(t, P0, 8))).toBe("ok");
    expect(codeOf(build(t, P0, 6))).toBe("ok");
    expect(levels(t, g)).toEqual([2, 1, 1]);
    expect(codeOf(sell(t, P0, 7))).toBe("UNEVEN_BUILD");
    expect(codeOf(sell(t, P0, 6))).toBe("ok");
    expect(levels(t, g)).toEqual([1, 1, 1]);
  });

  it("large: four small back to stock, one large out", () => {
    const t = Table.game({ players: 2 }).own(1, P0, { small: 4 }).own(3, P0, { small: 4 });
    expect(t.state.bank).toMatchObject({ small: 0, large: 2 });
    const r = build(t, P0, 1, "large");
    expect(r.ok && r.events[1]).toEqual({ e: "BuildingChanged", idx: 1, small: 0, large: true, bankSmall: 4, bankLarge: 1, reason: "build" });
    expect(t.player(P0).cash).toBe(1450);
  });

  it("first come, first served: the second request gets NO_STOCK", () => {
    const t = Table.game({ players: 2, rules: { stock: { small: 1, large: 1 } } }).own(1, P0).own(3, P0).own(6, P1).own(7, P1).own(8, P1);
    expect(codeOf(build(t, P1, 6))).toBe("ok");
    expect(codeOf(build(t, P0, 1))).toBe("NO_STOCK");
    expect(codeOf(sell(t, P1, 6))).toBe("ok");
    expect(codeOf(build(t, P0, 1))).toBe("ok");
  });

  it("no large in stock: NO_STOCK", () => {
    const t = Table.game({ players: 2, rules: { stock: { small: 8, large: 0 } } }).own(1, P0, { small: 4 }).own(3, P0, { small: 4 });
    expect(codeOf(build(t, P0, 1, "large"))).toBe("NO_STOCK");
  });
});

describe("sellError and selling", () => {
  it.each([
    { name: "small", setup: (t: Table) => t.own(1, P0, { small: 1 }).own(3, P0, { small: 1 }), size: "small" as const, code: null },
    { name: "nothing to sell", setup: (t: Table) => t.own(1, P0).own(3, P0), size: "small" as const, code: "INVALID" },
    { name: "small from a large", setup: (t: Table) => t.own(1, P0, { large: true }).own(3, P0, { large: true }), size: "small" as const, code: "INVALID" },
    { name: "large without one", setup: (t: Table) => t.own(1, P0, { small: 2 }).own(3, P0, { small: 2 }), size: "large" as const, code: "INVALID" },
    { name: "uneven sale", setup: (t: Table) => t.own(1, P0, { small: 1 }).own(3, P0, { small: 2 }), size: "small" as const, code: "UNEVEN_BUILD" },
    { name: "not the owner", setup: (t: Table) => t.own(1, P1, { small: 1 }).own(3, P1, { small: 1 }), size: "small" as const, code: "INVALID" },
    { name: "not a street", setup: (t: Table) => t.own(1, P0, { small: 1 }), size: "small" as const, code: null },
  ])("$name: $code", ({ setup, size, code }) => {
    const t = Table.game({ players: 2 });
    setup(t);
    expect(sellError(t.state, P0, 1, size)?.code ?? null).toBe(code);
  });

  it("transit cannot be sold from", () => {
    const t = Table.game({ players: 2 }).own(5, P0);
    expect(sellError(t.state, P0, 5, "small")?.code).toBe("INVALID");
    expect(sellError(Table.lobby().state, P0, 5, "small")?.code).toBe("ILLEGAL_PHASE");
  });

  it("selling a small refunds half the cost", () => {
    const t = Table.game({ players: 2 }).own(11, P0, { small: 1 }).own(13, P0, { small: 1 }).own(14, P0, { small: 1 });
    const r = sell(t, P0, 11);
    expect(r.ok && r.events).toEqual([
      { e: "BuildingChanged", idx: 11, small: 0, large: false, bankSmall: 6, bankLarge: 2, reason: "sell" },
      { e: "MoneyTransferred", from: "bank", to: P0, amount: 50, reason: "building:sell" },
    ]);
  });

  it("selling a large with stock gives 4 small and one half refund", () => {
    const t = Table.game({ players: 2 }).own(1, P0, { large: true }).own(3, P0, { large: true });
    const r = sell(t, P0, 1, "large");
    expect(r.ok && r.events).toEqual([
      { e: "BuildingChanged", idx: 1, small: 4, large: false, bankSmall: 4, bankLarge: 1, reason: "sell" },
      { e: "MoneyTransferred", from: "bank", to: P0, amount: 25, reason: "building:sell" },
    ]);
  });

  it("shortage break: a large drops to what the bank has, refund per level lost, group may stay uneven", () => {
    // p1 takes 6 of the 8 small: bank has 2 small.
    const t = Table.game({ players: 2 }).own(1, P0, { large: true }).own(3, P0, { large: true }).own(6, P1, { small: 2 }).own(7, P1, { small: 2 }).own(8, P1, { small: 2 });
    expect(t.state.bank.small).toBe(2);
    const r = sell(t, P0, 1, "large");
    expect(r.ok && r.events).toEqual([
      { e: "BuildingChanged", idx: 1, small: 2, large: false, bankSmall: 0, bankLarge: 1, reason: "shortageBreak" },
      { e: "MoneyTransferred", from: "bank", to: P0, amount: 75, reason: "building:shortageBreak" },
    ]);
    expect(levels(t, [1, 3])).toEqual([2, 5]);
    // Only the highest may be sold, and with no small left it drops to 0.
    expect(codeOf(sell(t, P0, 1))).toBe("UNEVEN_BUILD");
    const r2 = sell(t, P0, 3, "large");
    expect(r2.ok && r2.events[1]).toEqual({ e: "MoneyTransferred", from: "bank", to: P0, amount: 125, reason: "building:shortageBreak" });
    expect(levels(t, [1, 3])).toEqual([2, 0]);
    // Building only on the lowest brings it back to even.
    expect(codeOf(build(t, P0, 1))).toBe("UNEVEN_BUILD");
    expect(codeOf(sell(t, P1, 6))).toBe("ok");
    expect(codeOf(build(t, P0, 3))).toBe("ok");
    expect(levels(t, [1, 3])).toEqual([2, 1]);
  });

  it("stock is conserved through build, large, sale and break", () => {
    const t = Table.game({ players: 2 }).own(1, P0).own(3, P0);
    const total = () => {
      let small = t.state.bank.small;
      let large = t.state.bank.large;
      for (const p of Object.values(t.state.properties)) {
        small += p.small;
        large += p.large ? 1 : 0;
      }
      return { small, large };
    };
    for (const [who, idx, size, kind] of [
      [P0, 1, "small", "b"], [P0, 3, "small", "b"], [P0, 1, "small", "b"], [P0, 3, "small", "b"],
      [P0, 1, "small", "b"], [P0, 3, "small", "b"], [P0, 1, "small", "b"], [P0, 3, "small", "b"],
      [P0, 1, "large", "b"], [P0, 3, "large", "b"], [P0, 1, "large", "s"], [P0, 3, "large", "s"], [P0, 1, "small", "s"],
    ] as const) {
      expect(codeOf(kind === "b" ? build(t, who, idx, size) : sell(t, who, idx, size))).toBe("ok");
      expect(total()).toEqual({ small: 8, large: 2 });
    }
  });
});

describe("no-check helpers", () => {
  it("sellOneLevel with no buildings does nothing", () => {
    const t = Table.game({ players: 2 }).own(1, P0);
    expect(step(t, (tx) => sellOneLevel(tx, 1, "liquidation"))).toEqual([]);
    expect(step(t, (tx) => sellOneLevel(tx, 5, "liquidation"))).toEqual([]);
  });

  it("sellOneLevel keeps the liquidation reason", () => {
    const t = Table.game({ players: 2 }).own(1, P0, { small: 2 }).own(3, P0, { small: 2 });
    const evs = step(t, (tx) => sellOneLevel(tx, 1, "liquidation"));
    expect(evs[0]).toMatchObject({ e: "BuildingChanged", small: 1, reason: "liquidation" });
  });

  it.each([
    { refund: true, cash: 1500 + 25 * 5 + 25 * 3 + 50 * 1 },
    { refund: false, cash: 1500 },
  ])("clearBuildingsOf refund=$refund", ({ refund, cash }) => {
    const t = Table.game({ players: 2 }).own(1, P0, { large: true }).own(3, P0, { small: 3 }).own(5, P0).own(11, P0, { small: 1 });
    const evs = step(t, (tx) => clearBuildingsOf(tx, P0, refund));
    expect(evs.filter((e) => e.e === "BuildingChanged").map((e) => e.e === "BuildingChanged" && e.idx)).toEqual([1, 3, 11]);
    expect(evs.every((e) => e.e !== "BuildingChanged" || e.reason === "bankruptcy")).toBe(true);
    expect(t.state.bank).toMatchObject({ small: 8, large: 2 });
    expect(t.player(P0).cash).toBe(cash);
  });
});

describe("legalBuilding", () => {
  it("lists exactly the accepted commands", () => {
    const t = Table.game({ players: 2 }).own(1, P0, { small: 1 }).own(3, P0).own(5, P0).own(6, P0, { small: 2 }).own(7, P0, { small: 2 }).own(8, P0, { small: 2 });
    const cmds = legalBuilding(t.state, t.player(P0), t.now);
    expect(cmds).toEqual([
      { type: "SellBuilding", idx: 1, size: "small" },
      { type: "Build", idx: 3, size: "small" },
      { type: "Build", idx: 6, size: "small" },
      { type: "SellBuilding", idx: 6, size: "small" },
      { type: "Build", idx: 7, size: "small" },
      { type: "SellBuilding", idx: 7, size: "small" },
      { type: "Build", idx: 8, size: "small" },
      { type: "SellBuilding", idx: 8, size: "small" },
    ]);
    const snapshot = t.state;
    for (const c of cmds) {
      t.state = snapshot;
      expect(codeOf(c.type === "Build" ? build(t, P0, c.idx, c.size) : sell(t, P0, (c as { idx: number }).idx, (c as { size: "small" | "large" }).size))).toBe("ok");
    }
  });
  it("nothing in the lobby", () => {
    const t = Table.lobby();
    expect(legalBuilding(t.state, t.player(P0), t.now)).toEqual([]);
  });
});
