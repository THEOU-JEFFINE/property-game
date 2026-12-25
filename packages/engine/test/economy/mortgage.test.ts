// Group B: mortgages (§5.11): values, interest rounding, locks.
import { describe, expect, it } from "vitest";
import type { PropertySpace } from "../../src";
import { decideMortgage, decideUnmortgage, legalMortgage, mortgageNow, mortgageValue, transferFee, unmortgageCost } from "../../src/economy/mortgage";
import { T0, TEST_BOARD, Table, pid, testRules } from "../fixtures";
import { codeOf, handle, step } from "../fixtures/economy";

const P0 = pid(0);
const P1 = pid(1);
const space = (idx: number) => TEST_BOARD.spaces[idx] as PropertySpace;

describe("mortgage values", () => {
  it.each([
    { idx: 1, pct: 10, value: 30, cost: 33, fee: 3 },
    { idx: 9, pct: 10, value: 75, cost: 83, fee: 8 }, // 7.5 rounds up
    { idx: 11, pct: 10, value: 70, cost: 77, fee: 7 },
    { idx: 9, pct: 15, value: 75, cost: 87, fee: 12 }, // 11.25 rounds up
    { idx: 5, pct: 0, value: 100, cost: 100, fee: 0 },
  ])("idx $idx at $pct%", ({ idx, pct, value, cost, fee }) => {
    const rules = testRules({ mortgageInterestPct: pct });
    expect(mortgageValue(space(idx))).toBe(value);
    expect(unmortgageCost(rules, space(idx))).toBe(cost);
    expect(transferFee(rules, space(idx))).toBe(fee);
  });
});

/** Lock an owned property as if it were part of an open mortgage transfer (or an auction lot). */
const lock = (t: Table, idx: number, kind: "auction" | "mortgageTransfer") =>
  t.apply(
    kind === "mortgageTransfer"
      ? [{ e: "MortgageTransferOpened", player: P0, props: [idx], deadlineAt: T0 + 15_000 }]
      : [{ e: "AuctionStarted", auction: { id: "A9", lot: { kind: "property", idx }, eligible: [P0], passed: [], high: null, bids: [], startedAt: T0, endsAt: T0 + 1, hardEndAt: T0 + 2 } }],
  );

describe("Mortgage", () => {
  it.each([
    { name: "ok", setup: (t: Table) => t.own(1, P0), idx: 1, code: "ok" },
    { name: "transit ok", setup: (t: Table) => t.own(5, P0), idx: 5, code: "ok" },
    { name: "not a property", setup: () => {}, idx: 2, code: "INVALID" },
    { name: "unowned", setup: () => {}, idx: 1, code: "INVALID" },
    { name: "someone else's", setup: (t: Table) => t.own(1, P1), idx: 1, code: "INVALID" },
    { name: "already mortgaged", setup: (t: Table) => t.own(1, P0, { mortgaged: true }), idx: 1, code: "INVALID" },
    { name: "locked", setup: (t: Table) => lock(t.own(1, P0), 1, "auction"), idx: 1, code: "ASSET_LOCKED" },
    { name: "buildings on it", setup: (t: Table) => t.own(1, P0, { small: 1 }).own(3, P0), idx: 1, code: "INVALID" },
    { name: "buildings elsewhere in the group", setup: (t: Table) => t.own(1, P0, { small: 1 }).own(3, P0), idx: 3, code: "INVALID" },
  ])("$name: $code", ({ setup, idx, code }) => {
    const t = Table.game({ players: 2 });
    setup(t);
    expect(codeOf(handle(t, decideMortgage, P0, { type: "Mortgage", idx }))).toBe(code);
  });

  it("bank pays the mortgage value", () => {
    const t = Table.game({ players: 2 }).own(9, P0);
    const r = handle(t, decideMortgage, P0, { type: "Mortgage", idx: 9 });
    expect(r.ok && r.events).toEqual([
      { e: "MortgageChanged", idx: 9, mortgaged: true, amount: 75 },
      { e: "MoneyTransferred", from: "bank", to: P0, amount: 75, reason: "mortgage" },
    ]);
    expect(t.player(P0).cash).toBe(1575);
    expect(t.state.properties[9]!.mortgaged).toBe(true);
  });

  it("is ILLEGAL_PHASE in the lobby", () => {
    expect(codeOf(handle(Table.lobby(), decideMortgage, P0, { type: "Mortgage", idx: 1 }))).toBe("ILLEGAL_PHASE");
  });
});

describe("Unmortgage", () => {
  it.each([
    { name: "ok", setup: (t: Table) => t.own(1, P0, { mortgaged: true }), code: "ok" },
    { name: "not mortgaged", setup: (t: Table) => t.own(1, P0), code: "INVALID" },
    { name: "someone else's", setup: (t: Table) => t.own(1, P1, { mortgaged: true }), code: "INVALID" },
    { name: "locked by a mortgage transfer", setup: (t: Table) => lock(t.own(1, P0, { mortgaged: true }), 1, "mortgageTransfer"), code: "ASSET_LOCKED" },
    { name: "short of cash", setup: (t: Table) => t.own(1, P0, { mortgaged: true }).setCash(P0, 32), code: "INSUFFICIENT_FUNDS" },
    { name: "exact cash", setup: (t: Table) => t.own(1, P0, { mortgaged: true }).setCash(P0, 33), code: "ok" },
  ])("$name: $code", ({ setup, code }) => {
    const t = Table.game({ players: 2 });
    setup(t);
    expect(codeOf(handle(t, decideUnmortgage, P0, { type: "Unmortgage", idx: 1 }))).toBe(code);
  });

  it("pays value plus interest", () => {
    const t = Table.game({ players: 2 }).own(9, P0, { mortgaged: true });
    const r = handle(t, decideUnmortgage, P0, { type: "Unmortgage", idx: 9 });
    expect(r.ok && r.events).toEqual([
      { e: "MoneyTransferred", from: P0, to: "bank", amount: 83, reason: "unmortgage" },
      { e: "MortgageChanged", idx: 9, mortgaged: false, amount: 83 },
    ]);
    expect(t.player(P0).cash).toBe(1500 - 83);
  });
});

describe("mortgageNow and legalMortgage", () => {
  it("mortgageNow skips a mortgaged or unowned property", () => {
    const t = Table.game({ players: 2 }).own(1, P0, { mortgaged: true });
    expect(step(t, (tx) => mortgageNow(tx, 1, "liquidation"))).toEqual([]);
    expect(step(t, (tx) => mortgageNow(tx, 3, "liquidation"))).toEqual([]);
  });

  it("lists exactly the accepted commands", () => {
    const t = Table.game({ players: 2 }).own(1, P0, { small: 1 }).own(3, P0).own(5, P0).own(9, P0, { mortgaged: true }).own(21, P0, { mortgaged: true });
    lock(t, 21, "mortgageTransfer");
    const cmds = legalMortgage(t.state, t.player(P0), t.now);
    expect(cmds).toEqual([
      { type: "Mortgage", idx: 5 },
      { type: "Unmortgage", idx: 9 },
    ]);
    for (const c of cmds) {
      const copy = Table.game({ players: 2 });
      copy.state = t.state;
      const r = c.type === "Mortgage" ? handle(copy, decideMortgage, P0, c) : handle(copy, decideUnmortgage, P0, c as { type: "Unmortgage"; idx: number });
      expect(codeOf(r)).toBe("ok");
    }
  });

  it("nothing in the lobby", () => {
    const t = Table.lobby();
    expect(legalMortgage(t.state, t.player(P0), t.now)).toEqual([]);
  });
});
