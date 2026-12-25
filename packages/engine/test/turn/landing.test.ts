// Group A: landing dispatch per space kind, taxes, jackpot (stage2-design §5.4, §5.12).
import { describe, expect, it } from "vitest";
import { spaceHandlers } from "../../src/turn/landing";
import { Table, pid } from "../fixtures";
import { names, only, roll } from "../fixtures/turn";

const paidBy = (evs: ReturnType<typeof roll>, p: string) => only(evs, "MoneyTransferred").filter((e) => e.from === p);

describe("landing", () => {
  it("has a handler for every space kind", () => {
    expect(Object.keys(spaceHandlers).sort()).toEqual(["card", "free", "goToCell", "holdingCell", "start", "street", "tax", "transit", "utility"]);
  });

  it.each([
    { name: "start: nothing", from: 20, d: [1, 3], at: 0 },
    { name: "holding cell: just visiting", from: 6, d: [1, 3], at: 10 },
    { name: "free, jackpot off: nothing", from: 12, d: [1, 3], at: 16 },
  ])("$name", ({ from, d, at }) => {
    const t = Table.game().moveTo(pid(0), from);
    const evs = roll(t, d[0]!, d[1]!);
    expect(t.player(pid(0))).toMatchObject({ position: at, cell: { detained: false } });
    expect(paidBy(evs, pid(0))).toEqual([]);
    expect(t.state.phase.t).toBe("postRoll");
  });

  it("unowned property: buyDecision with the decide deadline", () => {
    const t = Table.game();
    roll(t, 1, 2);
    expect(t.state.phase).toEqual({ t: "buyDecision", player: pid(0), idx: 3 });
    expect(t.state.turn.deadlineAt).toBe(t.now + t.state.rules.timers.decideMs);
  });

  it.each([
    { name: "another owner: rent", setup: (t: Table) => t.own(3, pid(1)), rent: [4] },
    { name: "the full set doubles base rent", setup: (t: Table) => t.own(3, pid(1)).own(1, pid(1)), rent: [8] },
    { name: "buildings", setup: (t: Table) => t.own(3, pid(1), { small: 2 }), rent: [60] },
    { name: "own property: nothing", setup: (t: Table) => t.own(3, pid(0)), rent: [] },
    { name: "mortgaged: nothing", setup: (t: Table) => t.own(3, pid(1), { mortgaged: true }), rent: [] },
    {
      name: "owner out of the game: nothing",
      setup: (t: Table) => t.own(3, pid(1)).apply([{ e: "PlayerBankrupt", player: pid(1), to: "bank" }]),
      rent: [],
    },
  ])("street, $name", ({ setup, rent }) => {
    const t = setup(Table.game());
    const evs = roll(t, 1, 2);
    expect(paidBy(evs, pid(0)).map((e) => e.amount)).toEqual(rent);
    if (rent.length) expect(paidBy(evs, pid(0))[0]).toMatchObject({ to: pid(1), reason: "rent" });
    expect(t.state.phase.t).toBe("postRoll");
  });

  it.each([
    { owned: [5], rent: 25 },
    { owned: [5, 15], rent: 50 },
  ])("transit by count owned ($owned)", ({ owned, rent }) => {
    const t = Table.game();
    for (const i of owned) t.own(i, pid(1));
    const evs = roll(t, 2, 3);
    expect(paidBy(evs, pid(0)).map((e) => e.amount)).toEqual([rent]);
  });

  it.each([
    { owned: [9], rent: 4 * 9 },
    { owned: [9, 21], rent: 10 * 9 },
  ])("utility: dice x multiplier by count ($owned)", ({ owned, rent }) => {
    const t = Table.game();
    for (const i of owned) t.own(i, pid(1));
    const evs = roll(t, 4, 5);
    expect(paidBy(evs, pid(0)).map((e) => e.amount)).toEqual([rent]);
  });

  it("rent the lander cannot pay: a debt; the landing finishes when the debt is paid", () => {
    const t = Table.game().own(3, pid(1), { large: true }).own(17, pid(0)).setCash(pid(0), 100);
    roll(t, 1, 2); // rent 450
    expect(t.state.phase).toMatchObject({ t: "resolvingLanding", idx: 3 });
    expect(t.state.pending).toHaveLength(1);
    expect(t.run(pid(0), { type: "EndTurn", stepId: t.stepId })).toMatchObject({ ok: false, error: { code: "ILLEGAL_PHASE" } });
    t.setCash(pid(0), 350);
    // Mortgaging the other street raises the rest; finalize pays the debt and continues the landing.
    const evs = t.ok(pid(0), { type: "Mortgage", idx: 17 });
    expect(names(evs)).toContain("DebtSettled");
    expect(t.state.pending).toEqual([]);
    expect(t.state.phase).toEqual({ t: "postRoll", player: pid(0) });
    expect(t.state.turn.deadlineAt).not.toBeNull();
  });

  it.each([
    { name: "percentage is cheaper", from: 0, d: [1, 3], cash: 1500, tax: 150 },
    { name: "fixed is cheaper", from: 0, d: [1, 3], cash: 3000, tax: 200 },
    { name: "percentage rounds down", from: 0, d: [1, 3], cash: 1239, tax: 123 },
    { name: "fixed only", from: 14, d: [1, 3], cash: 1500, tax: 100 },
  ])("tax: $name", ({ from, d, cash, tax }) => {
    const t = Table.game().moveTo(pid(0), from).setCash(pid(0), cash);
    const evs = roll(t, d[0]!, d[1]!);
    expect(paidBy(evs, pid(0))).toEqual([{ e: "MoneyTransferred", from: pid(0), to: "bank", amount: tax, reason: "tax" }]);
  });

  it.each([
    { jackpot: "off" as const, to: "bank", pot: 0 },
    { jackpot: "taxesAndFines" as const, to: "jackpot", pot: 100 },
    { jackpot: "taxesFinesAndFixed" as const, to: "jackpot", pot: 100 },
  ])("tax goes to $to with jackpot $jackpot", ({ jackpot, to, pot }) => {
    const t = Table.game({ rules: { jackpot } }).moveTo(pid(0), 14);
    const evs = roll(t, 1, 3);
    expect(paidBy(evs, pid(0))[0]).toMatchObject({ to });
    expect(t.state.bank.jackpot).toBe(pot);
  });

  it("free space pays out the whole jackpot when it is on", () => {
    const t = Table.game({ rules: { jackpot: "taxesAndFines" } }).moveTo(pid(1), 14);
    t.apply([{ e: "MoneyTransferred", from: pid(1), to: "jackpot", amount: 120, reason: "tax" }]);
    t.moveTo(pid(0), 12);
    const evs = roll(t, 1, 3);
    expect(only(evs, "MoneyTransferred")).toEqual([{ e: "MoneyTransferred", from: "jackpot", to: pid(0), amount: 120, reason: "jackpot" }]);
    expect(t.state.bank.jackpot).toBe(0);
  });

  it("free space with an empty jackpot: nothing", () => {
    const t = Table.game({ rules: { jackpot: "taxesAndFines" } }).moveTo(pid(0), 12);
    const evs = roll(t, 1, 3);
    expect(only(evs, "MoneyTransferred")).toEqual([]);
  });
});
