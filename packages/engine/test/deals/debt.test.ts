// Group C: charges, debts, raising funds, liquidation, debt timeouts, frozen deadlines, concession.
import { describe, expect, it } from "vitest";
import { nextDeadlines, type Debt, type DebtCreditor, type GameEvent } from "../../src";
import { charge, debtTimeout, freezeDebtsOf, legalDebt, liquidateUpTo, settleDebts, unfreezeDebtsOf } from "../../src/deals/debt";
import { T0, Table, pid } from "../fixtures";
import { within } from "../fixtures/deals";

const RAISE = 60_000;
const RECONNECT = 180_000;

function debt(id: string, debtor: string, creditors: DebtCreditor[], deadlineAt: number | null = T0 + RAISE): Debt {
  const total = creditors.reduce((n, c) => n + c.amount, 0);
  return deadlineAt === null
    ? { id, debtor, creditors, total, reason: "test", hardDeadlineAt: T0 + RAISE + RECONNECT, deadlineAt, frozenRemainingMs: RAISE }
    : { id, debtor, creditors, total, reason: "test", hardDeadlineAt: T0 + RAISE + RECONNECT, deadlineAt };
}
const open = (d: Debt): GameEvent => ({ e: "DebtOpened", debt: d });
const debtsIn = (t: Table) => t.state.pending.flatMap((it) => (it.kind === "debt" ? [it.debt] : []));

describe("charge", () => {
  const cases: {
    name: string;
    cash: number;
    setup?: GameEvent[];
    creditors: DebtCreditor[];
    expectEvents: (string | object)[];
  }[] = [
    {
      name: "pays each creditor in order when cash covers it, skipping zeros",
      cash: 100,
      creditors: [{ to: pid(2), amount: 30 }, { to: "bank", amount: 0 }, { to: "jackpot", amount: 20 }],
      expectEvents: [
        { e: "MoneyTransferred", from: pid(1), to: pid(2), amount: 30, reason: "rent" },
        { e: "MoneyTransferred", from: pid(1), to: "jackpot", amount: 20, reason: "rent" },
      ],
    },
    {
      name: "opens a debt when short of cash (nothing paid inside charge)",
      cash: 10,
      creditors: [{ to: pid(2), amount: 30 }],
      expectEvents: [{ e: "DebtOpened", debt: { id: "D1", debtor: pid(1), creditors: [{ to: pid(2), amount: 30 }], total: 30, reason: "rent", deadlineAt: T0 + RAISE, hardDeadlineAt: T0 + RAISE + RECONNECT } }],
    },
    {
      name: "opens a new debt when already in debt, even with cash",
      cash: 500,
      setup: [open(debt("D7", pid(1), [{ to: "bank", amount: 900 }]))],
      creditors: [{ to: pid(2), amount: 30 }],
      expectEvents: [{ e: "DebtOpened", debt: { id: "D8", debtor: pid(1), creditors: [{ to: pid(2), amount: 30 }], total: 30, reason: "rent", deadlineAt: T0 + RAISE, hardDeadlineAt: T0 + RAISE + RECONNECT } }],
    },
    {
      name: "a disconnected debtor's debt is frozen at once",
      cash: 0,
      setup: [{ e: "ConnectionChanged", player: pid(1), connected: false, at: T0, removeAt: T0 + 180_000 }],
      creditors: [{ to: "bank", amount: 30 }],
      expectEvents: [
        { e: "DebtOpened", debt: { id: "D1", debtor: pid(1), creditors: [{ to: "bank", amount: 30 }], total: 30, reason: "rent", deadlineAt: null, frozenRemainingMs: RAISE, hardDeadlineAt: T0 + RAISE + RECONNECT } },
      ],
    },
    {
      name: "a creditor who is out of the game is paid to the bank",
      cash: 100,
      setup: [{ e: "PlayerBankrupt", player: pid(2), to: "bank" }],
      creditors: [{ to: pid(2), amount: 30 }],
      expectEvents: [{ e: "MoneyTransferred", from: pid(1), to: "bank", amount: 30, reason: "rent" }],
    },
    { name: "nothing to pay: no events", cash: 0, creditors: [{ to: "bank", amount: 0 }], expectEvents: [] },
  ];
  it.each(cases)("$name", ({ cash, setup, creditors, expectEvents }) => {
    const t = Table.game({ players: 3 }).setCash(pid(1), cash).apply(setup ?? []);
    const evs = within(t, (tx) => charge(tx, pid(1), creditors, "rent"));
    expect(evs).toEqual(expectEvents);
  });

  it("rejects a non-integer amount as a bug", () => {
    const t = Table.game({ players: 2 });
    expect(() => within(t, (tx) => charge(tx, pid(1), [{ to: "bank", amount: 1.5 }], "x"))).toThrow(/bad charge/);
  });
});

describe("settleDebts", () => {
  const splits: { mode: "seatOrder" | "proRata"; cash: number; owed: number[]; paid: number[]; left: number[] }[] = [
    { mode: "seatOrder", cash: 100, owed: [50, 50, 50], paid: [50, 50, 0], left: [0, 0, 50] },
    { mode: "seatOrder", cash: 70, owed: [50, 50, 50], paid: [50, 20, 0], left: [0, 30, 50] },
    { mode: "proRata", cash: 100, owed: [50, 50, 50], paid: [34, 33, 33], left: [16, 17, 17] },
    { mode: "proRata", cash: 10, owed: [7, 3, 5], paid: [5, 2, 3], left: [2, 1, 2] },
    { mode: "proRata", cash: 2, owed: [1, 1, 1], paid: [1, 1, 0], left: [0, 0, 1] },
    { mode: "proRata", cash: 500, owed: [10, 20, 30], paid: [10, 20, 30], left: [0, 0, 0] },
  ];
  it.each(splits)("$mode: cash $cash over $owed pays $paid", ({ mode, cash, owed, paid, left }) => {
    const t = Table.game({ players: 4, rules: { multiCreditorSplit: mode } });
    const creditors = owed.map((amount, i) => ({ to: pid(i + 1), amount }));
    t.setCash(pid(0), 0).apply([open(debt("D1", pid(0), creditors))]).setCash(pid(0), cash);
    const before = [1, 2, 3].map((s) => t.player(pid(s)).cash);
    const evs = within(t, (tx) => settleDebts(tx));
    expect([1, 2, 3].map((s, i) => t.player(pid(s)).cash - before[i]!)).toEqual(paid);
    expect(evs.filter((e) => e.e === "MoneyTransferred").every((e) => e.e === "MoneyTransferred" && e.reason === "debt:D1")).toBe(true);
    const rest = left.map((amount, i) => ({ to: pid(i + 1), amount })).filter((c) => c.amount > 0);
    if (rest.length === 0) {
      expect(evs.at(-1)).toEqual({ e: "DebtSettled", debtId: "D1", outcome: "paid" });
      expect(debtsIn(t)).toEqual([]);
    } else {
      expect(debtsIn(t)[0]!.creditors).toEqual(rest);
      expect(debtsIn(t)[0]!.total).toBe(owed.reduce((a, b) => a + b, 0));
    }
    expect(t.player(pid(0)).cash).toBe(Math.max(0, cash - owed.reduce((a, b) => a + b, 0)));
    // Idempotent: nothing left to pay, nothing happens.
    expect(within(t, (tx) => settleDebts(tx))).toEqual([]);
  });

  it("pays the top debt first", () => {
    const t = Table.game({ players: 3 }).setCash(pid(1), 0);
    t.apply([open(debt("D1", pid(1), [{ to: pid(0), amount: 40 }])), open(debt("D2", pid(1), [{ to: pid(2), amount: 40 }]))]).setCash(pid(1), 50);
    within(t, (tx) => settleDebts(tx));
    expect(debtsIn(t).map((d) => [d.id, d.creditors])).toEqual([["D1", [{ to: pid(0), amount: 30 }]]]);
    expect(t.player(pid(2)).cash).toBe(1540);
  });

  it("turns credits of players out of the game into one bank entry at the first bank position", () => {
    const t = Table.game({ players: 4 }).setCash(pid(0), 0);
    t.apply([
      open(debt("D1", pid(0), [{ to: pid(2), amount: 20 }, { to: "jackpot", amount: 5 }, { to: "bank", amount: 10 }, { to: pid(3), amount: 30 }, { to: pid(1), amount: 1 }])),
      { e: "PlayerBankrupt", player: pid(2), to: "bank" },
      { e: "PlayerBankrupt", player: pid(3), to: "bank" },
    ]);
    const evs = within(t, (tx) => settleDebts(tx));
    expect(evs).toEqual([
      { e: "DebtUpdated", debt: { ...debt("D1", pid(0), []), total: 66, creditors: [{ to: "bank", amount: 60 }, { to: "jackpot", amount: 5 }, { to: pid(1), amount: 1 }] } },
    ]);
  });

  it("raising funds while in debt pays the debt in the same command", () => {
    const t = Table.game({ players: 3 }).own(1, pid(0)).setCash(pid(0), 0);
    t.apply([open(debt("D1", pid(0), [{ to: pid(2), amount: 50 }]))]);
    t.ok(pid(1), { type: "ProposeTrade", to: pid(0), give: { cash: 80, properties: [], releasePasses: [] }, get: { cash: 0, properties: [1], releasePasses: [] } });
    const evs = t.ok(pid(0), { type: "AcceptTrade", tradeId: "T2", revision: 1 });
    expect(evs).toContainEqual({ e: "MoneyTransferred", from: pid(0), to: pid(2), amount: 50, reason: "debt:D1" });
    expect(evs).toContainEqual({ e: "DebtSettled", debtId: "D1", outcome: "paid" });
    expect(t.player(pid(0)).cash).toBe(30);
  });
});

describe("liquidateUpTo", () => {
  it("sells the highest level first (ties lowest idx) and stops at the amount", () => {
    const t = Table.game({ players: 2 }).own(1, pid(0), { small: 2 }).own(3, pid(0), { small: 2 }).setCash(pid(0), 0);
    const evs = within(t, (tx) => liquidateUpTo(tx, pid(0), 60));
    expect(evs.filter((e) => e.e === "BuildingChanged").map((e) => e.e === "BuildingChanged" && [e.idx, e.small, e.reason])).toEqual([
      [1, 1, "liquidation"],
      [3, 1, "liquidation"],
      [1, 0, "liquidation"],
    ]);
    expect(t.player(pid(0)).cash).toBe(75);
    expect(t.state.properties[3]!.small).toBe(1);
  });

  it("then mortgages the cheapest free property, never one in a built group", () => {
    const t = Table.game({ players: 2 }).own(5, pid(0)).own(9, pid(0)).own(6, pid(0)).own(7, pid(0), { small: 1 }).own(21, pid(0)).setCash(pid(0), 0);
    const evs = within(t, (tx) => liquidateUpTo(tx, pid(0), 100));
    // Sell the one building (25); then 6 and 7 (price 100) are the cheapest, lowest idx first.
    const steps = evs.flatMap((e) => (e.e === "BuildingChanged" ? [`sell ${e.idx}`] : e.e === "MortgageChanged" ? [`mortgage ${e.idx}`] : []));
    expect(steps).toEqual(["sell 7", "mortgage 6", "mortgage 7"]);
    expect(t.player(pid(0)).cash).toBe(125);
    within(t, (tx) => liquidateUpTo(tx, pid(0), 10_000));
    expect([5, 6, 7, 9, 21].map((i) => t.state.properties[i]!.mortgaged)).toEqual([true, true, true, true, true]);
  });

  it("does nothing when cash already covers the amount", () => {
    const t = Table.game({ players: 2 }).own(1, pid(0), { small: 1 });
    expect(within(t, (tx) => liquidateUpTo(tx, pid(0), 100))).toEqual([]);
  });
});

describe("debt timeout", () => {
  const timeoutFor = (t: Table, id: string) => {
    const d = nextDeadlines(t.state).find((x) => x.kind === "debt" && x.ref === id)!;
    t.now = d.at;
    return t.ok("system", { type: "Timeout", timerToken: d.timerToken });
  };

  it("liquidates up to the amount owed and pays; no bankruptcy when that covers it", () => {
    const t = Table.game({ players: 3 }).own(5, pid(1)).own(9, pid(1)).setCash(pid(1), 0);
    t.apply([open(debt("D1", pid(1), [{ to: pid(2), amount: 90 }]))]);
    const evs = timeoutFor(t, "D1");
    expect(evs[0]).toMatchObject({ e: "AutoAction", player: pid(1), action: "Liquidate", afkStrikes: 1 });
    expect(evs).toContainEqual({ e: "DebtSettled", debtId: "D1", outcome: "paid" });
    expect(t.state.properties[9]!.mortgaged && t.state.properties[5]!.mortgaged).toBe(true);
    expect(t.player(pid(1))).toMatchObject({ status: "active", cash: 85 });
  });

  it("bankrupts to the sole player creditor only when selling everything is not enough", () => {
    const t = Table.game({ players: 3 }).own(9, pid(1)).setCash(pid(1), 0);
    t.apply([open(debt("D1", pid(1), [{ to: pid(2), amount: 200 }]))]);
    const evs = timeoutFor(t, "D1");
    expect(evs).toContainEqual({ e: "DebtSettled", debtId: "D1", outcome: "bankrupt" });
    expect(evs).toContainEqual({ e: "PlayerBankrupt", player: pid(1), to: pid(2) });
    expect(t.state.properties[9]!.owner).toBe(pid(2));
    expect(t.player(pid(2)).cash).toBe(1500 + 75);
  });

  it("raises enough for every debt of the same debtor above the one that is due", () => {
    const t = Table.game({ players: 3 }).own(5, pid(1)).own(9, pid(1)).setCash(pid(1), 0);
    t.apply([open(debt("D1", pid(1), [{ to: "bank", amount: 50 }])), open(debt("D2", pid(1), [{ to: pid(2), amount: 60 }], T0 + 90_000))]);
    timeoutFor(t, "D1");
    expect(debtsIn(t)).toEqual([]);
    expect(t.player(pid(1)).status).toBe("active");
  });

  it("a frozen debt waits for the debtor (D2): the reconnect timer removes them first", () => {
    const t = Table.game({ players: 3 }).own(9, pid(1)).setCash(pid(1), 0);
    t.apply([
      { e: "ConnectionChanged", player: pid(1), connected: false, at: T0, removeAt: T0 + RECONNECT },
      open(debt("D1", pid(1), [{ to: pid(2), amount: 50 }], null)),
    ]);
    const ds = nextDeadlines(t.state);
    expect(ds.find((x) => x.kind === "debt")!.at).toBe(T0 + RAISE + RECONNECT);
    expect(ds[0]).toMatchObject({ kind: "removal", ref: pid(1), at: T0 + RECONNECT });
    // Nothing is sold while they are away, even long after the raise-funds time.
    t.now = T0 + RECONNECT - 1;
    expect(t.state.properties[9]!.owner).toBe(pid(1));
    t.now = T0 + RECONNECT;
    const evs = t.ok("system", { type: "Timeout", timerToken: ds[0]!.timerToken });
    expect(evs).toContainEqual(expect.objectContaining({ e: "PlayerRemoved", player: pid(1), reason: "reconnectTimeout" }));
  });

  it("a frozen debt still falls due at its hard deadline", () => {
    const t = Table.game({ players: 3 }).own(9, pid(1)).setCash(pid(1), 0);
    t.apply([open(debt("D1", pid(1), [{ to: pid(2), amount: 50 }], null))]);
    t.now = T0 + RAISE + RECONNECT;
    expect(timeoutFor(t, "D1")).toContainEqual({ e: "DebtSettled", debtId: "D1", outcome: "paid" });
  });

  it("debtTimeout on a debt that is gone does nothing", () => {
    const t = Table.game({ players: 2 });
    expect(within(t, (tx) => debtTimeout(tx, "D9"))).toEqual([]);
  });
});

describe("freeze and unfreeze", () => {
  it("freezes the remaining time and restores it (at least RESUME_MIN_MS) from the deadline base", () => {
    const t = Table.game({ players: 3 }).setCash(pid(1), 0);
    t.apply([open(debt("D1", pid(1), [{ to: "bank", amount: 50 }])), open(debt("D2", pid(1), [{ to: "bank", amount: 5 }], T0 + 2_000))]);
    expect(within(t, (tx) => freezeDebtsOf(tx, pid(1)), T0 + 20_000)).toEqual([
      { e: "DeadlineChanged", ref: "D2", deadlineAt: null, frozenRemainingMs: 0 },
      { e: "DeadlineChanged", ref: "D1", deadlineAt: null, frozenRemainingMs: 40_000 },
    ]);
    expect(within(t, (tx) => freezeDebtsOf(tx, pid(1)), T0 + 21_000)).toEqual([]);
    expect(within(t, (tx) => unfreezeDebtsOf(tx, pid(1)), T0 + 50_000)).toEqual([
      { e: "DeadlineChanged", ref: "D2", deadlineAt: T0 + 55_000 },
      { e: "DeadlineChanged", ref: "D1", deadlineAt: T0 + 90_000 },
    ]);
    expect(debtsIn(t).find((d) => d.id === "D1")).not.toHaveProperty("frozenRemainingMs");
    expect(JSON.parse(JSON.stringify(t.state))).toStrictEqual(t.state);
  });

  it("while paused, deadlines count from the pause start", () => {
    const t = Table.game({ players: 3 }).setCash(pid(1), 0);
    t.apply([open(debt("D1", pid(1), [{ to: "bank", amount: 50 }], null)), { e: "GamePaused", reason: "host", at: T0 + 10_000 }]);
    expect(within(t, (tx) => unfreezeDebtsOf(tx, pid(1)), T0 + 30_000)).toEqual([{ e: "DeadlineChanged", ref: "D1", deadlineAt: T0 + 70_000 }]);
  });
});

describe("DeclareBankruptcy", () => {
  it("STALE for a settled debt, INVALID for someone else's", () => {
    const t = Table.game({ players: 3 }).setCash(pid(2), 0);
    t.apply([open(debt("D1", pid(2), [{ to: "bank", amount: 50 }]))]);
    expect(t.run(pid(1), { type: "DeclareBankruptcy", debtId: "D5" })).toMatchObject({ ok: false, error: { code: "STALE" } });
    expect(t.run(pid(1), { type: "DeclareBankruptcy", debtId: "D1" })).toMatchObject({ ok: false, error: { code: "INVALID" } });
  });

  const cases = [
    { name: "insolvent: to the sole creditor", owns: [] as number[], owedTo: pid(2), amount: 500, to: pid(2) },
    { name: "solvent (could sell enough): to the bank", owns: [5, 9], owedTo: pid(2), amount: 100, to: "bank" },
    { name: "insolvent, owed to the bank: to the bank", owns: [], owedTo: "bank", amount: 500, to: "bank" },
  ];
  it.each(cases)("$name", ({ owns, owedTo, amount, to }) => {
    const t = Table.game({ players: 3 }).setCash(pid(1), 0);
    for (const i of owns) t.own(i, pid(1));
    t.apply([open(debt("D1", pid(1), [{ to: owedTo, amount }]))]);
    const evs = t.ok(pid(1), { type: "DeclareBankruptcy", debtId: "D1" });
    expect(evs).toContainEqual({ e: "PlayerBankrupt", player: pid(1), to });
  });

  it("concede without a debt goes to the bank", () => {
    const t = Table.game({ players: 3 }).own(1, pid(1));
    expect(t.ok(pid(1), { type: "DeclareBankruptcy" })).toContainEqual({ e: "PlayerBankrupt", player: pid(1), to: "bank" });
    expect(t.state.properties[1]!.owner).toBeNull();
    expect(t.run(pid(1), { type: "DeclareBankruptcy" })).toMatchObject({ ok: false, error: { code: "ILLEGAL_PHASE" } });
  });

  it("legalDebt offers the top debt only", () => {
    const t = Table.game({ players: 3 }).setCash(pid(1), 0);
    expect(legalDebt(t.state, t.player(pid(1)), t.now)).toEqual([]);
    t.apply([open(debt("D1", pid(1), [{ to: "bank", amount: 5 }])), open(debt("D2", pid(1), [{ to: "bank", amount: 5 }]))]);
    expect(legalDebt(t.state, t.player(pid(1)), t.now)).toEqual([{ type: "DeclareBankruptcy", debtId: "D2" }]);
    expect(t.run(pid(1), legalDebt(t.state, t.player(pid(1)), t.now)[0]!).ok).toBe(true);
  });
});
