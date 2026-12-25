// Group B: rent (§5.7), table-driven.
import { describe, expect, it } from "vitest";
import { rentFor, type RentOpts } from "../../src/economy/rent";
import { Table, pid } from "../fixtures";

const P0 = pid(0);
const P1 = pid(1);

type Setup = (t: Table) => void;
interface Row {
  name: string;
  setup: Setup;
  idx: number;
  opts?: RentOpts;
  rent: number;
}

const rows: Row[] = [
  { name: "unowned street", setup: () => {}, idx: 1, rent: 0 },
  { name: "street, base rent", setup: (t) => t.own(1, P1), idx: 1, rent: 2 },
  { name: "street, full set doubles base", setup: (t) => t.own(1, P1).own(3, P1), idx: 3, rent: 8 },
  { name: "street, set with another member mortgaged still doubles", setup: (t) => t.own(1, P1).own(3, P1, { mortgaged: true }), idx: 1, rent: 4 },
  { name: "street, mortgaged pays nothing", setup: (t) => t.own(1, P1).own(3, P1, { mortgaged: true }), idx: 3, rent: 0 },
  { name: "street, 1 small", setup: (t) => t.own(1, P1, { small: 1 }).own(3, P1), idx: 1, rent: 10 },
  { name: "street, 2 small", setup: (t) => t.own(1, P1, { small: 2 }).own(3, P1), idx: 1, rent: 30 },
  { name: "street, 3 small", setup: (t) => t.own(1, P1, { small: 3 }).own(3, P1), idx: 1, rent: 90 },
  { name: "street, 4 small", setup: (t) => t.own(1, P1, { small: 4 }).own(3, P1), idx: 1, rent: 160 },
  { name: "street, large", setup: (t) => t.own(1, P1, { large: true }).own(3, P1), idx: 1, rent: 250 },
  { name: "own street", setup: (t) => t.own(1, P0), idx: 1, rent: 0 },
  { name: "partial group of three", setup: (t) => t.own(6, P1).own(7, P1), idx: 6, rent: 6 },
  { name: "transit, one owned", setup: (t) => t.own(5, P1), idx: 5, rent: 25 },
  { name: "transit, two owned", setup: (t) => t.own(5, P1).own(15, P1), idx: 5, rent: 50 },
  { name: "transit, other one mortgaged still counts", setup: (t) => t.own(5, P1).own(15, P1, { mortgaged: true }), idx: 5, rent: 50 },
  { name: "transit, card multiplier", setup: (t) => t.own(5, P1).own(15, P1), idx: 15, opts: { multiplier: 2 }, rent: 100 },
  { name: "transit, owners split", setup: (t) => t.own(5, P1).own(15, pid(2)), idx: 5, rent: 25 },
  { name: "utility, one owned", setup: (t) => t.own(9, P1), idx: 9, opts: { diceTotal: 7 }, rent: 28 },
  { name: "utility, two owned", setup: (t) => t.own(9, P1).own(21, P1), idx: 9, opts: { diceTotal: 7 }, rent: 70 },
  { name: "utility, card multiplier on the count curve", setup: (t) => t.own(9, P1), idx: 9, opts: { diceTotal: 7, multiplier: 2 }, rent: 56 },
  { name: "utility, flat (card reroll)", setup: (t) => t.own(9, P1).own(21, P1), idx: 21, opts: { diceTotal: 5, multiplier: 10, flatUtility: true }, rent: 50 },
  {
    name: "utility, last dice by default (boost face ignored)",
    setup: (t) => t.own(9, P1).apply([{ e: "DiceRolled", player: P0, dice: { d1: 3, d2: 4, boost: 3 }, isDouble: false, throwSeed: 1, purpose: "move" }]),
    idx: 9,
    rent: 28,
  },
  { name: "utility, no dice yet", setup: (t) => t.own(9, P1), idx: 9, rent: 0 },
  { name: "utility, mortgaged", setup: (t) => t.own(9, P1, { mortgaged: true }), idx: 9, opts: { diceTotal: 7 }, rent: 0 },
  { name: "not a property", setup: () => {}, idx: 2, rent: 0 },
  {
    name: "owner detained, rent while detained on",
    setup: (t) => t.own(1, P1).apply([{ e: "SentToCell", player: P1, reason: "space" }]),
    idx: 1,
    rent: 2,
  },
  {
    name: "owner not active",
    setup: (t) => t.own(1, P1).apply([{ e: "PlayerBankrupt", player: P1, to: "bank" }]),
    idx: 1,
    rent: 0,
  },
];

describe("rentFor", () => {
  it.each(rows)("$name", (r) => {
    const t = Table.game({ players: 3 });
    r.setup(t);
    expect(rentFor(t.state, r.idx, P0, r.opts)).toBe(r.rent);
  });

  it("owner detained with rentWhileDetained off pays nothing", () => {
    const t = Table.game({ players: 2, rules: { rentWhileDetained: false } }).own(1, P1);
    t.apply([{ e: "SentToCell", player: P1, reason: "space" }]);
    expect(rentFor(t.state, 1, P0)).toBe(0);
    t.apply([{ e: "LeftCell", player: P1, via: "fine" }]);
    expect(rentFor(t.state, 1, P0)).toBe(2);
  });

  it("set multiplier comes from the rules", () => {
    const t = Table.game({ players: 2, rules: { unimprovedSetMultiplier: 3 } }).own(1, P1).own(3, P1);
    expect(rentFor(t.state, 1, P0)).toBe(6);
  });

  it("is 0 in the lobby", () => {
    expect(rentFor(Table.lobby().state, 1, P0)).toBe(0);
  });
});
