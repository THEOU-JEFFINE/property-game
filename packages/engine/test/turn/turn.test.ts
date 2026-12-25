// Group A: turn order, rounds, pacing, auto-actions, turn budget (stage2-design §5.1, §3.5).
import { describe, expect, it } from "vitest";
import { defaultAnimBudgetMs, legalActions, nextDeadlines, type GameEvent } from "../../src";
import { sendToCell } from "../../src/turn/cell";
import { autoTurnAction, endTurn, legalTurn, startTurn } from "../../src/turn/turn";
import { Tx } from "../../src/tx";
import { T0, Table, pid } from "../fixtures";
import { fireNext, names, only, roll } from "../fixtures/turn";

/** Put the turn player straight into postRoll (folded, no rules). */
function toPostRoll(t: Table): Table {
  const p = t.state.turn.player!;
  return t.apply([{ e: "PhaseChanged", phase: { t: "postRoll", player: p }, stepId: t.stepId + 1, deadlineAt: t.now + 5_000 }]);
}

function endTurnOk(t: Table): GameEvent[] {
  toPostRoll(t);
  return t.ok(t.state.turn.player!, { type: "EndTurn", stepId: t.stepId });
}

/** A game whose first player is at `firstSeat` (folded GameStarted + TurnStarted). */
function gameFrom(firstSeat: number, players = 4): Table {
  const t = Table.game({ players });
  // Replace the fixture's first turn: a fresh TurnStarted only sets firstSeat when turn.player is null.
  t.state = { ...t.state, turn: { ...t.state.turn, player: null } };
  return t.apply([
    { e: "TurnStarted", player: pid(firstSeat), round: 1, opensAt: T0, budgetAt: T0 + 45_000 },
    { e: "PhaseChanged", phase: { t: "awaitRoll", player: pid(firstSeat), opensAt: T0 }, stepId: t.stepId + 1, deadlineAt: T0 + 15_000 },
  ]);
}

describe("turn order", () => {
  it.each([
    { name: "plain seat order", out: [] as { p: number; how: "bankrupt" | "left" }[], order: [1, 2, 3, 0, 1] },
    { name: "skips a bankrupt seat", out: [{ p: 2, how: "bankrupt" as const }], order: [1, 3, 0, 1, 3] },
    { name: "skips a removed seat", out: [{ p: 1, how: "left" as const }], order: [2, 3, 0, 2, 3] },
    { name: "skips two seats", out: [{ p: 1, how: "left" as const }, { p: 3, how: "bankrupt" as const }], order: [2, 0, 2, 0] },
  ])("$name", ({ out, order }) => {
    const t = Table.game({ players: 4 });
    for (const o of out) {
      if (o.how === "bankrupt") t.apply([{ e: "PlayerBankrupt", player: pid(o.p), to: "bank" }]);
      else t.apply([{ e: "PlayerRemoved", player: pid(o.p), reason: "kicked" }]);
    }
    const seen: number[] = [];
    for (let i = 0; i < order.length; i++) {
      const evs = endTurnOk(t);
      const ts = only(evs, "TurnStarted")[0]!;
      seen.push(Number(ts.player.slice(1)));
      expect(t.state.phase).toMatchObject({ t: "awaitRoll", player: ts.player });
    }
    expect(seen).toEqual(order);
  });

  it("seat gaps from a lobby kick are skipped", () => {
    const g = Table.game({ players: 4 });
    // Seat 1 was freed in the lobby: drop it from the started fixture.
    g.state = { ...g.state, players: g.state.players.filter((p) => p.id !== pid(1)) };
    expect(names(endTurnOk(g))).toContain("TurnStarted");
    expect(g.state.turn.player).toBe(pid(2));
  });

  it("a lone active player plays again", () => {
    const t = Table.game({ players: 2 });
    t.apply([{ e: "PlayerBankrupt", player: pid(1), to: "bank" }]);
    endTurnOk(t);
    expect(t.state.turn).toMatchObject({ player: pid(0), round: 2 });
  });

  it("endTurn with nobody active does nothing", () => {
    const t = Table.game({ players: 2 });
    t.apply([
      { e: "PlayerBankrupt", player: pid(0), to: "bank" },
      { e: "PlayerBankrupt", player: pid(1), to: "bank" },
    ]);
    const tx = new Tx(t.state, t.secret, { now: t.now, rng: t.rng, content: t.content });
    endTurn(tx);
    expect(tx.events).toEqual([]);
  });
});

describe("rounds", () => {
  it.each([
    { first: 0, players: 4, rounds: [1, 1, 1, 2, 2, 2, 2, 3] },
    { first: 2, players: 4, rounds: [1, 1, 1, 2, 2, 2, 2, 3] },
    { first: 3, players: 4, rounds: [1, 1, 1, 2, 2, 2, 2, 3] },
  ])("count from the first player's seat ($first)", ({ first, players, rounds }) => {
    const t = gameFrom(first, players);
    expect(t.state.turn.firstSeat).toBe(first);
    const seen: number[] = [];
    for (let i = 0; i < rounds.length; i++) {
      endTurnOk(t);
      seen.push(t.state.turn.round);
    }
    expect(seen).toEqual(rounds);
  });

  it("a bankrupt first player still anchors the round", () => {
    const t = gameFrom(1, 4);
    endTurnOk(t); // p2, round 1
    t.apply([{ e: "PlayerBankrupt", player: pid(1), to: "bank" }]);
    endTurnOk(t); // p3
    endTurnOk(t); // p0
    expect(t.state.turn).toMatchObject({ player: pid(0), round: 1 });
    endTurnOk(t); // p2 wraps past seat 1
    expect(t.state.turn).toMatchObject({ player: pid(2), round: 2 });
  });
});

describe("startTurn", () => {
  it("opensAt counts the animation budget of the events so far; budgetAt adds turnBudgetMs", () => {
    const t = Table.game();
    const tx = new Tx(t.state, t.secret, { now: t.now, rng: t.rng, content: t.content });
    tx.emit({ e: "SalaryPaid", player: pid(0), amount: 200 }, { e: "TokenMoved", player: pid(0), from: 0, to: 3, path: [1, 2, 3], mode: "walk" });
    const budget = defaultAnimBudgetMs(tx.events);
    startTurn(tx, pid(1), 1);
    const ts = only(tx.events, "TurnStarted")[0]!;
    expect(ts.opensAt).toBe(T0 + budget);
    expect(ts.budgetAt).toBe(T0 + budget + t.state.rules.timers.turnBudgetMs);
    expect(tx.state.phase).toEqual({ t: "awaitRoll", player: pid(1), opensAt: T0 + budget });
    expect(tx.state.turn.deadlineAt).toBe(T0 + budget + t.state.rules.timers.rollMs);
  });

  it("the budget is capped and a custom animBudgetMs is used", () => {
    const t = Table.game();
    const tx = new Tx(t.state, t.secret, { now: t.now, rng: t.rng, content: t.content, animBudgetMs: () => 99_999 });
    startTurn(tx, pid(1), 1);
    expect(only(tx.events, "TurnStarted")[0]!.opensAt).toBe(T0 + 4_000);
  });

  it("a detained player starts in cellDecision", () => {
    const t = Table.game();
    t.apply([{ e: "SentToCell", player: pid(1), reason: "space" }]);
    endTurnOk(t);
    expect(t.state.phase).toMatchObject({ t: "cellDecision", player: pid(1) });
  });

  it("resets doubles, rollAgain and bonusPending", () => {
    const t = Table.game();
    t.apply([{ e: "TurnUpdated", doubles: 2, rollAgain: true, bonusPending: true }]);
    endTurnOk(t);
    expect(t.state.turn).toMatchObject({ doubles: 0, rollAgain: false, bonusPending: false });
  });

  it("starts with a null deadline while the stack is not empty", () => {
    const t = Table.game();
    t.apply([{ e: "DebtOpened", debt: { id: "D1", debtor: pid(2), creditors: [{ to: "bank", amount: 10 }], total: 10, reason: "test", hardDeadlineAt: T0 + 150_000, deadlineAt: T0 + 60_000 } }]);
    const tx = new Tx(t.state, t.secret, { now: t.now, rng: t.rng, content: t.content });
    startTurn(tx, pid(1), 1);
    expect(tx.state.turn.deadlineAt).toBeNull();
  });
});

describe("turn command checks", () => {
  it.each([
    { name: "not your turn", actor: 1, step: 0, code: "NOT_YOUR_TURN" },
    { name: "stale step", actor: 0, step: -1, code: "STALE" },
    { name: "wrong phase", actor: 0, step: 0, code: "ILLEGAL_PHASE", cmd: "EndTurn" as const },
  ])("$name -> $code", ({ actor, step, code, cmd }) => {
    const t = Table.game();
    const res = t.run(pid(actor), { type: cmd ?? "Roll", stepId: t.stepId + step });
    expect(res).toMatchObject({ ok: false, error: { code } });
  });

  it("turn commands are ILLEGAL_PHASE while the stack is not empty", () => {
    const t = Table.game();
    t.apply([{ e: "DebtOpened", debt: { id: "D1", debtor: pid(2), creditors: [{ to: "bank", amount: 10 }], total: 10, reason: "test", hardDeadlineAt: T0 + 150_000, deadlineAt: T0 + 60_000 } }]);
    expect(t.run(pid(0), { type: "Roll", stepId: t.stepId })).toMatchObject({ ok: false, error: { code: "ILLEGAL_PHASE" } });
  });

  it("Roll in the lobby is ILLEGAL_PHASE", () => {
    const t = Table.lobby();
    expect(t.run(pid(0), { type: "Roll", stepId: t.stepId })).toMatchObject({ ok: false, error: { code: "ILLEGAL_PHASE" } });
  });
});

describe("pacing floor", () => {
  it("Roll before opensAt is NOT_YET, at opensAt it is accepted", () => {
    const t = Table.game();
    t.apply([{ e: "PhaseChanged", phase: { t: "awaitRoll", player: pid(0), opensAt: T0 + 2_000 }, stepId: t.stepId + 1, deadlineAt: T0 + 17_000 }]);
    expect(t.run(pid(0), { type: "Roll", stepId: t.stepId })).toMatchObject({ ok: false, error: { code: "NOT_YET" } });
    expect(legalTurn(t.state, t.player(pid(0)), t.now)).toEqual([]);
    t.now = T0 + 2_000;
    expect(legalTurn(t.state, t.player(pid(0)), t.now)).toEqual([{ type: "Roll", stepId: t.stepId }]);
    roll(t, 1, 3);
    expect(t.player(pid(0)).position).toBe(4);
  });

  it("after doubles, awaitRoll opens after the events of that roll", () => {
    const t = Table.game();
    const evs = roll(t, 5, 5); // 10: holding cell, just visiting
    const pc = only(evs, "PhaseChanged").at(-1)!;
    const before = evs.slice(0, evs.indexOf(pc));
    expect(pc.phase).toEqual({ t: "awaitRoll", player: pid(0), opensAt: T0 + defaultAnimBudgetMs(before) });
    expect(pc.deadlineAt).toBe(T0 + defaultAnimBudgetMs(before) + t.state.rules.timers.rollMs);
    expect(t.run(pid(0), { type: "Roll", stepId: t.stepId })).toMatchObject({ ok: false, error: { code: "NOT_YET" } });
  });
});

describe("turn auto-actions", () => {
  it("awaitRoll deadline rolls, with a strike", () => {
    const t = Table.game();
    t.rng.push(0, 2, 0); // 1 + 3 = 4
    const evs = fireNext(t);
    expect(only(evs, "AutoAction")[0]).toMatchObject({ player: pid(0), action: "Roll", afkStrikes: 1 });
    expect(only(evs, "DiceRolled")[0]).toMatchObject({ purpose: "move" });
    expect(t.player(pid(0)).position).toBe(4);
  });

  it("cellDecision deadline makes a cell attempt", () => {
    const t = Table.game();
    t.apply([
      { e: "SentToCell", player: pid(0), reason: "space" },
      { e: "PhaseChanged", phase: { t: "cellDecision", player: pid(0), opensAt: T0 }, stepId: t.stepId + 1, deadlineAt: T0 + 15_000 },
    ]);
    t.rng.push(0, 2, 0);
    const evs = fireNext(t);
    expect(only(evs, "AutoAction")[0]).toMatchObject({ action: "Roll" });
    expect(only(evs, "CellAttempt")[0]).toMatchObject({ attempts: 1 });
    expect(t.state.phase.t).toBe("postRoll");
  });

  it("shuttleChoice deadline walks the largest option", () => {
    const t = Table.game({ rules: { boostDie: true } });
    roll(t, 1, 3, "shuttle");
    expect(t.state.phase).toMatchObject({ t: "shuttleChoice", options: [1, 3, 4] });
    const evs = fireNext(t);
    expect(only(evs, "AutoAction")[0]).toMatchObject({ action: "ChooseShuttle" });
    expect(t.player(pid(0)).position).toBe(4);
  });

  it("buyDecision deadline declines (auction when auctionOnDecline)", () => {
    const t = Table.game();
    roll(t, 1, 2); // 3: unowned street
    expect(t.state.phase).toMatchObject({ t: "buyDecision", idx: 3 });
    const evs = fireNext(t);
    expect(only(evs, "AutoAction")[0]).toMatchObject({ action: "Decline" });
    expect(t.state.properties[3]!.owner).toBeNull();
    expect(names(evs)).toContain("AuctionStarted");
  });

  it("postRoll deadline ends the turn", () => {
    const t = Table.game();
    roll(t, 1, 3); // 4: tax
    expect(t.state.phase.t).toBe("postRoll");
    const evs = fireNext(t);
    expect(only(evs, "AutoAction")[0]).toMatchObject({ action: "EndTurn" });
    expect(t.state.turn.player).toBe(pid(1));
  });

  it("strikes add up across auto-actions and reset when the player acts", () => {
    const t = Table.game({ players: 2 });
    t.rng.push(0, 2, 0);
    fireNext(t); // roll
    fireNext(t); // end turn
    expect(t.player(pid(0)).conn.afkStrikes).toBe(2);
    t.now = t.state.turn.opensAt;
    roll(t, 1, 3); // p1 acts
    endTurnOk(t);
    roll(t, 1, 2);
    expect(t.player(pid(0)).conn.afkStrikes).toBe(0);
  });
});

describe("turn budget", () => {
  it("postRoll ends at budgetAt when there is time left", () => {
    const t = Table.game();
    roll(t, 1, 3);
    expect(t.state.turn.deadlineAt).toBe(t.state.turn.budgetAt);
  });

  it("postRoll gets at least 5 s after a late roll", () => {
    const t = Table.game();
    t.now = t.state.turn.budgetAt + 1_000;
    // The roll deadline would have fired; give the roll a fresh window so the command is in time.
    roll(t, 1, 3);
    expect(t.state.turn.deadlineAt).toBe(t.now + 5_000);
  });

  it("EndTurn is legal only in postRoll", () => {
    const t = Table.game();
    expect(legalActions(t.state, pid(0), t.now)).toContainEqual({ type: "Roll", stepId: t.stepId });
    expect(t.run(pid(0), { type: "EndTurn", stepId: t.stepId })).toMatchObject({ ok: false, error: { code: "ILLEGAL_PHASE" } });
    roll(t, 1, 3);
    expect(legalTurn(t.state, t.player(pid(0)), t.now)).toEqual([{ type: "EndTurn", stepId: t.stepId }]);
    expect(legalTurn(t.state, t.player(pid(1)), t.now)).toEqual([]);
    expect(nextDeadlines(t.state).some((d) => d.kind === "turn")).toBe(true);
  });
});

describe("edges", () => {
  const txOf = (t: Table) => new Tx(t.state, t.secret, { now: t.now, rng: t.rng, content: t.content });

  it("legalTurn offers nothing in buyDecision or resolvingLanding", () => {
    const t = Table.game();
    roll(t, 1, 2);
    expect(legalTurn(t.state, t.player(pid(0)), t.now)).toEqual([]);
    t.apply([{ e: "PhaseChanged", phase: { t: "resolvingLanding", player: pid(0), idx: 3 }, stepId: t.stepId + 1, deadlineAt: null }]);
    expect(legalTurn(t.state, t.player(pid(0)), t.now)).toEqual([]);
  });

  it("a turn auto-action outside a turn phase is a bug", () => {
    const t = Table.game();
    t.apply([{ e: "PhaseChanged", phase: { t: "resolvingLanding", player: pid(0), idx: 3 }, stepId: t.stepId + 1, deadlineAt: null }]);
    expect(() => autoTurnAction(txOf(t))).toThrow(/turn deadline/);
  });

  it("sending a player who is not the turn player leaves the phase alone", () => {
    const t = Table.game();
    const tx = txOf(t);
    sendToCell(tx, pid(2), "card");
    expect(names(tx.events)).toEqual(["SentToCell"]);
    expect(tx.state.phase.t).toBe("awaitRoll");
  });
});
