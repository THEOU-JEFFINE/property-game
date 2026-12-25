// Group B: taxes, jackpot and net worth (§5.12, §5.13).
import { describe, expect, it } from "vitest";
import type { HouseRules, Space } from "../../src";
import { liquidationValue, netWorth, netWorths } from "../../src/economy/networth";
import { collectJackpot, sinkFor, taxFor } from "../../src/economy/tax";
import { testRules, Table, pid } from "../fixtures";
import { step } from "../fixtures/economy";

const P0 = pid(0);
type Tax = Extract<Space, { kind: "tax" }>;

describe("taxFor", () => {
  const pct: Tax = { kind: "tax", idx: 4, amount: 200, pctOfNetWorth: 10 };
  const flat: Tax = { kind: "tax", idx: 18, amount: 100 };
  it.each([
    { name: "fixed amount", space: flat, cash: 1500, tax: 100 },
    { name: "fixed amount even when poor", space: flat, cash: 30, tax: 100 },
    { name: "pct cheaper than the amount", space: pct, cash: 1500, tax: 150 },
    { name: "amount cheaper than the pct", space: pct, cash: 5000, tax: 200 },
    { name: "pct rounds down", space: pct, cash: 1239, tax: 123 },
    { name: "pct of zero", space: pct, cash: 0, tax: 0 },
  ])("$name", ({ space, cash, tax }) => {
    const t = Table.game({ players: 2 }).setCash(P0, cash);
    expect(taxFor(t.state, P0, space)).toBe(tax);
  });

  it("pct counts properties and buildings", () => {
    // cash 1000 + street 1 (60) + 2 small x 50 = 1160 -> 116
    const t = Table.game({ players: 2 }).setCash(P0, 1000).own(1, P0, { small: 2 });
    expect(taxFor(t.state, P0, pct)).toBe(116);
  });
});

describe("sinkFor", () => {
  const cases: [HouseRules["jackpot"], "tax" | "fine" | "card", "bank" | "jackpot"][] = [
    ["off", "tax", "bank"],
    ["off", "fine", "bank"],
    ["off", "card", "bank"],
    ["taxesAndFines", "tax", "jackpot"],
    ["taxesAndFines", "fine", "jackpot"],
    ["taxesAndFines", "card", "bank"],
    ["taxesFinesAndFixed", "tax", "jackpot"],
    ["taxesFinesAndFixed", "fine", "jackpot"],
    ["taxesFinesAndFixed", "card", "jackpot"],
  ];
  it.each(cases)("jackpot %s, %s goes to %s", (jackpot, kind, sink) => {
    expect(sinkFor(testRules({ jackpot }), kind)).toBe(sink);
  });
});

describe("collectJackpot", () => {
  it("pays the whole jackpot", () => {
    const t = Table.game({ players: 2, rules: { jackpot: "taxesAndFines" } });
    t.apply([{ e: "MoneyTransferred", from: pid(1), to: "jackpot", amount: 300, reason: "tax" }]);
    const evs = step(t, (tx) => collectJackpot(tx, P0));
    expect(evs).toEqual([{ e: "MoneyTransferred", from: "jackpot", to: P0, amount: 300, reason: "jackpot" }]);
    expect(t.state.bank.jackpot).toBe(0);
    expect(t.player(P0).cash).toBe(1800);
  });
  it("empty jackpot: no events", () => {
    const t = Table.game({ players: 2 });
    expect(step(t, (tx) => collectJackpot(tx, P0))).toEqual([]);
  });
});

describe("net worth", () => {
  it.each([
    { name: "cash only", setup: () => {}, nw: 1500, lv: 1500 },
    { name: "unmortgaged street", setup: (t: Table) => t.own(1, P0), nw: 1560, lv: 1530 },
    { name: "mortgaged street", setup: (t: Table) => t.own(1, P0, { mortgaged: true }), nw: 1530, lv: 1500 },
    // 2 small at buildCost 50: net worth +100, liquidation +2 x 25
    { name: "street with 2 small", setup: (t: Table) => t.own(1, P0, { small: 2 }), nw: 1660, lv: 1580 },
    // large counts 5 levels
    { name: "street with large", setup: (t: Table) => t.own(1, P0, { large: true }), nw: 1810, lv: 1655 },
    { name: "transit and utility", setup: (t: Table) => t.own(5, P0).own(9, P0, { mortgaged: true }), nw: 1500 + 200 + 75, lv: 1500 + 100 },
  ])("$name", ({ setup, nw, lv }) => {
    const t = Table.game({ players: 2 });
    setup(t);
    expect(netWorth(t.state, P0)).toBe(nw);
    expect(liquidationValue(t.state, P0)).toBe(lv);
  });

  it("netWorths covers every player, any status", () => {
    const t = Table.game({ players: 3 }).own(1, pid(1));
    t.apply([{ e: "PlayerBankrupt", player: pid(2), to: "bank" }]);
    expect(netWorths(t.state)).toEqual({ p0: 1500, p1: 1560, p2: 1500 });
  });

  it("unknown player is worth 0", () => {
    const t = Table.game({ players: 2 });
    expect(netWorth(t.state, "ghost")).toBe(0);
    expect(liquidationValue(t.state, "ghost")).toBe(0);
  });
});
