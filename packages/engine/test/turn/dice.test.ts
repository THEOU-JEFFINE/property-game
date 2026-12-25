// Group A: dice, doubles, triple doubles, boost die (stage2-design §5.3, §3.4).
import { describe, expect, it } from "vitest";
import type { BoostFace } from "../../src";
import { bonusTarget, shuttleOptions } from "../../src/turn/boost";
import { rollDice } from "../../src/turn/roll";
import { Tx } from "../../src/tx";
import { TEST_BOARD, Table, pid, scriptedRng } from "../fixtures";
import { names, only, roll } from "../fixtures/turn";

describe("rollDice", () => {
  it.each([
    { withBoost: false, vals: [2, 5, 77], dice: { d1: 3, d2: 6 }, seed: 77 },
    { withBoost: true, vals: [3, 3, 3, 9], dice: { d1: 4, d2: 4, boost: "shuttle" }, seed: 9 },
    { withBoost: true, vals: [0, 1, 0, 5], dice: { d1: 1, d2: 2, boost: 1 }, seed: 5 },
  ])("draws d1, d2, boost, throwSeed in order ($dice)", ({ withBoost, vals, dice, seed }) => {
    const t = Table.game();
    const bounds: number[] = [];
    const rng = scriptedRng(vals);
    const spy = { int: (n: number) => (bounds.push(n), rng.int(n)) };
    const tx = new Tx(t.state, t.secret, { now: t.now, rng: spy, content: t.content });
    expect(rollDice(tx, pid(0), "move", withBoost)).toEqual(dice);
    expect(bounds).toEqual(withBoost ? [6, 6, 6, 2 ** 31] : [6, 6, 2 ** 31]);
    expect(tx.events).toEqual([{ e: "DiceRolled", player: pid(0), dice, isDouble: dice.d1 === dice.d2, throwSeed: seed, purpose: "move" }]);
  });

  it("records lastDice for move rolls", () => {
    const t = Table.game();
    roll(t, 2, 1);
    expect(t.state.lastDice).toEqual({ d1: 2, d2: 1 });
  });
});

describe("doubles", () => {
  it("a double rolls again; a non-double goes to postRoll", () => {
    const t = Table.game();
    roll(t, 5, 5); // 10: visiting
    expect(t.state.turn).toMatchObject({ doubles: 1, rollAgain: true });
    expect(t.state.phase.t).toBe("awaitRoll");
    t.now = (t.state.phase as { opensAt: number }).opensAt;
    roll(t, 1, 5); // 16: free
    expect(t.state.turn).toMatchObject({ doubles: 1, rollAgain: false });
    expect(t.state.phase.t).toBe("postRoll");
  });

  it("the third double goes to the cell without moving", () => {
    const t = Table.game();
    roll(t, 5, 5); // 10
    t.now = t.state.turn.deadlineAt! - t.state.rules.timers.rollMs;
    roll(t, 3, 3); // 16
    t.now = t.state.turn.deadlineAt! - t.state.rules.timers.rollMs;
    const evs = roll(t, 1, 1);
    expect(names(evs)).not.toContain("TokenMoved");
    expect(only(evs, "SentToCell")[0]).toMatchObject({ reason: "tripleDoubles" });
    expect(t.player(pid(0))).toMatchObject({ position: 10, cell: { detained: true, attempts: 0 } });
    expect(t.state.turn).toMatchObject({ doubles: 3, rollAgain: false });
    expect(t.state.phase).toEqual({ t: "postRoll", player: pid(0) });
  });

  it("without tripleDoublesToCell there is no limit", () => {
    const t = Table.game({ rules: { tripleDoublesToCell: false } });
    for (const [d, at] of [
      [5, 10],
      [3, 16],
      [4, 0],
      [2, 4],
    ] as const) {
      t.now = t.state.turn.deadlineAt! - t.state.rules.timers.rollMs;
      roll(t, d, d);
      expect(t.player(pid(0)).position).toBe(at);
    }
    expect(t.state.turn.doubles).toBe(4);
    expect(t.player(pid(0)).cell.detained).toBe(false);
  });
});

describe("boost die", () => {
  it.each([
    { face: 1 as BoostFace, steps: 4 },
    { face: 2 as BoostFace, steps: 5 },
    { face: 3 as BoostFace, steps: 6 },
  ])("face $face adds to the walk", ({ face, steps }) => {
    const t = Table.game({ rules: { boostDie: true } });
    roll(t, 1, 2, face);
    expect(t.player(pid(0)).position).toBe(steps);
  });

  it("the boost face never makes a double", () => {
    const t = Table.game({ rules: { boostDie: true } });
    const evs = roll(t, 1, 2, 1);
    expect(only(evs, "DiceRolled")[0]!.isDouble).toBe(false);
    expect(t.state.turn.rollAgain).toBe(false);
  });

  it("is not rolled without the rule", () => {
    const t = Table.game();
    const evs = roll(t, 1, 2);
    expect(only(evs, "DiceRolled")[0]!.dice).toEqual({ d1: 1, d2: 2 });
  });

  it.each([
    { d1: 1, d2: 3, options: [1, 3, 4] },
    { d1: 2, d2: 2, options: [2, 4] },
    { d1: 6, d2: 1, options: [1, 6, 7] },
  ])("shuttle options for $d1 and $d2", ({ d1, d2, options }) => {
    expect(shuttleOptions({ d1, d2, boost: "shuttle" })).toEqual(options);
  });

  it("shuttle: choose steps, an option not offered is INVALID", () => {
    const t = Table.game({ rules: { boostDie: true } });
    roll(t, 1, 3, "shuttle");
    expect(t.state.phase).toEqual({ t: "shuttleChoice", player: pid(0), options: [1, 3, 4] });
    expect(t.run(pid(0), { type: "ChooseShuttle", stepId: t.stepId, steps: 2 })).toMatchObject({ ok: false, error: { code: "INVALID" } });
    expect(t.run(pid(1), { type: "ChooseShuttle", stepId: t.stepId, steps: 3 })).toMatchObject({ ok: false, error: { code: "NOT_YOUR_TURN" } });
    t.ok(pid(0), { type: "ChooseShuttle", stepId: t.stepId, steps: 3 });
    expect(t.player(pid(0)).position).toBe(3);
    expect(t.state.phase).toMatchObject({ t: "buyDecision", idx: 3 });
  });

  it("shuttle on a double still rolls again", () => {
    const t = Table.game({ rules: { boostDie: true } });
    roll(t, 2, 2, "shuttle");
    t.ok(pid(0), { type: "ChooseShuttle", stepId: t.stepId, steps: 4 }); // 4: tax, pays
    expect(t.state.phase.t).toBe("awaitRoll");
  });

  it("bonus: after the landing, move to the nearest unowned property", () => {
    const t = Table.game({ rules: { boostDie: true } });
    const evs = roll(t, 4, 6, "bonus"); // 10: visiting, then bonus to 11
    expect(only(evs, "TokenMoved").map((e) => e.to)).toEqual([10, 11]);
    expect(t.state.turn.bonusPending).toBe(false);
    expect(t.state.phase).toMatchObject({ t: "buyDecision", idx: 11 });
  });

  it("bonus waits for a buy decision, then moves", () => {
    const t = Table.game({ rules: { boostDie: true } });
    roll(t, 1, 2, "bonus"); // 3: unowned
    expect(t.state.turn.bonusPending).toBe(true);
    const evs = t.ok(pid(0), { type: "Buy", stepId: t.stepId });
    expect(only(evs, "TokenMoved")[0]).toMatchObject({ from: 3, to: 5 });
    expect(t.state.phase).toMatchObject({ t: "buyDecision", idx: 5 });
  });

  it("bonus with no target clears the flag and ends the move", () => {
    const t = Table.game({ rules: { boostDie: true } });
    for (const s of TEST_BOARD.spaces) if (s.kind === "street" || s.kind === "transit" || s.kind === "utility") t.own(s.idx, pid(0));
    const evs = roll(t, 4, 6, "bonus");
    expect(only(evs, "TokenMoved")).toHaveLength(1);
    expect(only(evs, "TurnUpdated").at(-1)).toMatchObject({ bonusPending: false });
    expect(t.state.phase.t).toBe("postRoll");
  });

  it("bonus passing start pays salary", () => {
    const t = Table.game({ rules: { boostDie: true } });
    for (const s of TEST_BOARD.spaces) if ((s.kind === "street" || s.kind === "transit" || s.kind === "utility") && s.idx > 1) t.own(s.idx, pid(0));
    t.moveTo(pid(0), 14);
    const evs = roll(t, 1, 1, "bonus"); // 16 free, double; bonus to 1
    expect(only(evs, "TokenMoved").at(-1)).toMatchObject({ from: 16, to: 1 });
    expect(only(evs, "SalaryPaid")).toHaveLength(1);
    expect(t.state.phase).toMatchObject({ t: "buyDecision", idx: 1 });
  });
});

describe("bonusTarget", () => {
  const props = TEST_BOARD.spaces.filter((s) => s.kind === "street" || s.kind === "transit" || s.kind === "utility").map((s) => s.idx);
  it.each([
    { name: "nearest unowned", setup: (t: Table) => t.own(11, pid(1)), from: 10, want: 13 },
    { name: "unowned beats an opponent's", setup: (t: Table) => t.own(11, pid(1)).own(13, pid(1)), from: 10, want: 14 },
    {
      name: "then the nearest opponent property",
      setup: (t: Table) => {
        for (const i of props) t.own(i, i === 17 ? pid(2) : pid(0));
      },
      from: 10,
      want: 17,
    },
    {
      name: "skips mortgaged and own",
      setup: (t: Table) => {
        for (const i of props) t.own(i, i === 11 ? pid(1) : i === 13 ? pid(1) : pid(0), { mortgaged: i === 11 });
      },
      from: 10,
      want: 13,
    },
    {
      name: "skips an owner who is out",
      setup: (t: Table) => {
        for (const i of props) t.own(i, i === 11 ? pid(1) : i === 14 ? pid(2) : pid(0));
        t.apply([{ e: "PlayerBankrupt", player: pid(1), to: "bank" }]);
      },
      from: 10,
      want: 14,
    },
    {
      name: "wraps past start",
      setup: (t: Table) => {
        for (const i of props) if (i !== 1) t.own(i, pid(0));
      },
      from: 20,
      want: 1,
    },
    {
      name: "not the space it stands on",
      setup: (t: Table) => {
        for (const i of props) if (i !== 11) t.own(i, pid(0));
      },
      from: 11,
      want: null,
    },
    {
      name: "none",
      setup: (t: Table) => {
        for (const i of props) t.own(i, pid(0));
      },
      from: 0,
      want: null,
    },
  ])("$name", ({ setup, from, want }) => {
    const t = Table.game();
    setup(t);
    expect(bonusTarget(t.state, TEST_BOARD, from, pid(0))).toBe(want);
  });
});
