// Group A: movement and salary (stage2-design §5.2).
import { describe, expect, it } from "vitest";
import type { GameEvent } from "../../src";
import { jumpTo, walk, walkTo } from "../../src/turn/movement";
import { Tx } from "../../src/tx";
import { Table, pid } from "../fixtures";

function txAt(from: number, double = false): { t: Table; tx: Tx } {
  const t = Table.game({ rules: { doubleSalaryOnExactLanding: double } }).moveTo(pid(0), from);
  return { t, tx: new Tx(t.state, t.secret, { now: t.now, rng: t.rng, content: t.content }) };
}

const salary = (evs: readonly GameEvent[]): number[] => evs.flatMap((e) => (e.e === "SalaryPaid" ? [e.amount] : []));

describe("walk", () => {
  it.each([
    { name: "no start on the path", from: 0, n: 3, double: false, to: 3, pay: [] },
    { name: "passes start", from: 20, n: 6, double: false, to: 2, pay: [200] },
    { name: "passes start, double rule", from: 20, n: 6, double: true, to: 2, pay: [200] },
    { name: "exact landing", from: 20, n: 4, double: false, to: 0, pay: [200] },
    { name: "exact landing, double rule", from: 20, n: 4, double: true, to: 0, pay: [400] },
    { name: "walking away from start", from: 0, n: 5, double: true, to: 5, pay: [] },
    { name: "backward past start", from: 2, n: -3, double: true, to: 23, pay: [] },
    { name: "backward onto start", from: 3, n: -3, double: true, to: 0, pay: [] },
  ])("$name", ({ from, n, double, to, pay }) => {
    const { tx } = txAt(from, double);
    walk(tx, pid(0), n);
    const moved = tx.events.find((e) => e.e === "TokenMoved");
    expect(moved).toMatchObject({ from, to, mode: "walk" });
    expect(tx.player(pid(0)).position).toBe(to);
    expect(salary(tx.events)).toEqual(pay);
    expect(tx.player(pid(0)).cash).toBe(1500 + pay.reduce((a, b) => a + b, 0));
  });

  it("the path excludes the start square of the walk", () => {
    const { tx } = txAt(22);
    walk(tx, pid(0), 3);
    expect(tx.events[0]).toEqual({ e: "TokenMoved", player: pid(0), from: 22, to: 1, path: [23, 0, 1], mode: "walk" });
    const back = txAt(1).tx;
    walk(back, pid(0), -2);
    expect(back.events[0]).toMatchObject({ path: [0, 23] });
  });

  it("walk 0 emits nothing", () => {
    const { tx } = txAt(5);
    walk(tx, pid(0), 0);
    expect(tx.events).toEqual([]);
  });

  it("salary 0 emits no SalaryPaid", () => {
    const t = Table.game({ rules: { salary: 0 } }).moveTo(pid(0), 22);
    const tx = new Tx(t.state, t.secret, { now: t.now, rng: t.rng, content: t.content });
    walk(tx, pid(0), 4);
    expect(salary(tx.events)).toEqual([]);
  });
});

describe("walkTo", () => {
  it.each([
    { name: "forward, no start", from: 3, idx: 11, collect: true, double: false, pay: [] },
    { name: "wraps, collects", from: 22, idx: 11, collect: true, double: false, pay: [200] },
    { name: "wraps, no collect", from: 22, idx: 11, collect: false, double: false, pay: [] },
    { name: "to start, collect, double rule", from: 22, idx: 0, collect: true, double: true, pay: [400] },
    { name: "to start, no collect", from: 22, idx: 0, collect: false, double: true, pay: [] },
  ])("$name", ({ from, idx, collect, double, pay }) => {
    const { tx } = txAt(from, double);
    walkTo(tx, pid(0), idx, collect);
    expect(tx.player(pid(0)).position).toBe(idx);
    expect(tx.events.find((e) => e.e === "TokenMoved")).toMatchObject({ mode: "walk", from, to: idx });
    expect(salary(tx.events)).toEqual(pay);
  });

  it("to the same space: no move, no event", () => {
    const { tx } = txAt(7);
    walkTo(tx, pid(0), 7, true);
    expect(tx.events).toEqual([]);
  });
});

describe("jumpTo", () => {
  it("never pays salary", () => {
    const { tx } = txAt(22, true);
    jumpTo(tx, pid(0), 0);
    expect(tx.events).toEqual([{ e: "TokenMoved", player: pid(0), from: 22, to: 0, path: [0], mode: "jump" }]);
  });
});
