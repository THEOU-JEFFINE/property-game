import { describe, expect, it } from "vitest";
import {
  canonicalJson,
  createTestRng,
  decide,
  fnv1a64,
  HAND_LIMIT,
  isHashCheckpoint,
  legalActions,
  nextTimer,
  projectFor,
  redactFor,
  stateHash,
} from "../src";
import { deepFreeze, Table } from "./helpers";

describe("hash", () => {
  it("FNV-1a 64 matches the reference vectors", () => {
    expect(fnv1a64("")).toBe("cbf29ce484222325");
    expect(fnv1a64("a")).toBe("af63dc4c8601ec8c");
    expect(fnv1a64("foobar")).toBe("85944171f73967e8");
    expect(fnv1a64("h\u00e9llo \u20ac\u{1F600}")).toBe("438dc4a236db320d"); // 2, 3 and 4 byte UTF-8
  });

  it("canonical JSON sorts keys and drops undefined", () => {
    expect(canonicalJson({ b: 1, a: [1, { d: undefined, c: "x" }] })).toBe('{"a":[1,{"c":"x"}],"b":1}');
    expect(stateHash({ a: 1, b: 2 })).toBe(stateHash({ b: 2, a: 1 }));
    expect(() => canonicalJson({ a: NaN })).toThrow();
  });
});

describe("rng", () => {
  it("test rng is seeded and in range", () => {
    const a = createTestRng(7);
    const b = createTestRng(7);
    const xs = Array.from({ length: 200 }, () => a.int(6));
    expect(xs).toEqual(Array.from({ length: 200 }, () => b.int(6)));
    expect(xs.every((x) => x >= 0 && x < 6)).toBe(true);
    expect(new Set(xs).size).toBe(6);
  });
});

describe("toy rules", () => {
  it("is deterministic for the same seed and inputs", () => {
    const play = () => {
      const t = new Table(42).start(3);
      for (let i = 0; i < 30; i++) {
        const seat = t.state.activeSeat;
        t.run({ actor: seat, cmd: { type: "Roll", stepId: t.state.stepId } });
        t.run({ actor: seat, cmd: { type: "Draw" } });
        t.run({ actor: seat, cmd: { type: "EndTurn", stepId: t.state.stepId } });
      }
      return { log: JSON.stringify(t.log), hash: stateHash(t.state), secret: JSON.stringify(t.secret) };
    };
    expect(play()).toEqual(play());
  });

  it("decide never mutates state or secret, and returns the same secret when unchanged", () => {
    const t = new Table().start(2);
    deepFreeze(t.state);
    deepFreeze(t.secret);
    const res = decide(t.state, t.secret, { actor: 0, cmd: { type: "Roll", stepId: t.state.stepId } }, { now: t.now, rng: t.rng });
    expect(res.ok && res.secret).toBe(t.secret);
    const draw = decide(t.state, t.secret, { actor: 1, cmd: { type: "Draw" } }, { now: t.now, rng: t.rng });
    expect(draw.ok && draw.secret).not.toBe(t.secret);
  });

  it("enforces turn order, stepId and host rules", () => {
    const t = new Table().start(2);
    expect(t.run({ actor: 1, cmd: { type: "Roll", stepId: t.state.stepId } })).toMatchObject({ ok: false, error: { code: "NOT_YOUR_TURN" } });
    expect(t.run({ actor: 0, cmd: { type: "Roll", stepId: t.state.stepId - 1 } })).toMatchObject({ ok: false, error: { code: "STALE" } });
    t.ok({ actor: 0, cmd: { type: "Roll", stepId: t.state.stepId } });
    expect(t.run({ actor: 0, cmd: { type: "Roll", stepId: t.state.stepId } })).toMatchObject({ ok: false, error: { code: "ILLEGAL_PHASE" } });
    expect(t.run({ actor: 1, cmd: { type: "Pause" } })).toMatchObject({ ok: false, error: { code: "NOT_HOST" } });
    expect(t.run({ actor: 5, cmd: { type: "Draw" } })).toMatchObject({ ok: false, error: { code: "NOT_SEATED" } });
    expect(t.run({ actor: "system", cmd: { type: "AddPlayer", name: "late" } })).toMatchObject({ ok: false, error: { code: "ILLEGAL_PHASE" } });
    const score = t.state.seats[0]!.score;
    expect(score).toBeGreaterThanOrEqual(2);
    t.ok({ actor: 0, cmd: { type: "EndTurn", stepId: t.state.stepId } });
    expect(t.state.activeSeat).toBe(1);
    expect(t.state.round).toBe(1);
    t.ok({ actor: 1, cmd: { type: "EndTurn", stepId: t.state.stepId } });
    expect(t.state.activeSeat).toBe(0);
    expect(t.state.round).toBe(2);
  });

  it("lobby: seats fill in order, capped by maxSeats", () => {
    const t = new Table();
    for (let i = 0; i < 12; i++) expect(t.ok({ actor: "system", cmd: { type: "AddPlayer", name: `p${i}` } })).toEqual([{ e: "PlayerJoined", seat: i, name: `p${i}` }]);
    expect(t.run({ actor: "system", cmd: { type: "AddPlayer", name: "x" } })).toMatchObject({ ok: false, error: { code: "LIMIT_REACHED" } });
    expect(legalActions(t.state, 0)).toEqual([{ type: "Start" }]);
    expect(legalActions(t.state, 3)).toEqual([]);
  });
});

describe("turn timer", () => {
  it("a Timeout with the current token ends the turn; a stale token does nothing", () => {
    const t = new Table(1, 10_000).start(2);
    const first = nextTimer(t.state)!;
    expect(first.dueAt).toBe(t.now + 10_000);

    t.now += 10_000;
    const ev = t.ok({ actor: "system", cmd: { type: "Timeout", timerToken: first.timerToken } });
    expect(ev.map((e) => e.e)).toEqual(["TurnEnded", "TurnStarted", "TimerArmed"]);
    expect(ev[0]).toMatchObject({ reason: "timeout", seat: 0 });
    expect(t.state.activeSeat).toBe(1);
    expect(nextTimer(t.state)!.timerToken).not.toBe(first.timerToken);

    const before = t.state;
    t.now += 60_000;
    expect(t.ok({ actor: "system", cmd: { type: "Timeout", timerToken: first.timerToken } })).toEqual([]);
    expect(t.state).toBe(before);
  });

  it("a Timeout that arrives before dueAt is ignored (scheduler re-arms)", () => {
    const t = new Table(1, 10_000).start(1);
    const timer = nextTimer(t.state)!;
    t.now += 9_999;
    expect(t.ok({ actor: "system", cmd: { type: "Timeout", timerToken: timer.timerToken } })).toEqual([]);
  });

  it("pause freezes the timer and resume shifts it by the paused time", () => {
    const t = new Table(1, 10_000).start(2);
    const timer = nextTimer(t.state)!;
    t.now += 4_000;
    t.ok({ actor: 0, cmd: { type: "Pause" } });
    expect(nextTimer(t.state)).toBeNull();
    expect(t.run({ actor: 0, cmd: { type: "Roll", stepId: t.state.stepId } })).toMatchObject({ ok: false, error: { code: "PAUSED" } });
    t.now += 60_000;
    expect(t.ok({ actor: "system", cmd: { type: "Timeout", timerToken: timer.timerToken } })).toEqual([]);
    expect(t.ok({ actor: 0, cmd: { type: "Resume" } })).toEqual([{ e: "GameResumed", deltaMs: 60_000 }]);
    expect(nextTimer(t.state)).toEqual({ timerToken: timer.timerToken, dueAt: timer.dueAt + 60_000 });
  });

  it("no-humans suspend is only lifted by Unsuspend, not by the host", () => {
    const t = new Table().start(2);
    t.ok({ actor: "system", cmd: { type: "Suspend" } });
    expect(t.run({ actor: 0, cmd: { type: "Resume" } })).toMatchObject({ ok: false, error: { code: "PAUSED" } });
    t.now += 5_000;
    expect(t.ok({ actor: "system", cmd: { type: "Unsuspend" } })).toEqual([{ e: "GameResumed", deltaMs: 5_000 }]);
    expect(t.ok({ actor: "system", cmd: { type: "Unsuspend" } })).toEqual([]);
  });

  it("RebaseTimers shifts the deadline, and is a no-op while paused or without a timer", () => {
    const t = new Table(1, 10_000).start(1);
    const due = nextTimer(t.state)!.dueAt;
    t.ok({ actor: "system", cmd: { type: "RebaseTimers", deltaMs: 20_000 } });
    expect(nextTimer(t.state)!.dueAt).toBe(due + 20_000);
    t.ok({ actor: 0, cmd: { type: "Pause" } });
    expect(t.ok({ actor: "system", cmd: { type: "RebaseTimers", deltaMs: 20_000 } })).toEqual([]);
    const lobby = new Table();
    expect(lobby.ok({ actor: "system", cmd: { type: "RebaseTimers", deltaMs: 5 } })).toEqual([]);
  });
});

describe("trades", () => {
  it("accept moves score; a wrong revision or closed trade is STALE", () => {
    const t = new Table(3).start(2);
    t.ok({ actor: 0, cmd: { type: "Roll", stepId: t.state.stepId } });
    const s0 = t.state.seats[0]!.score;
    t.ok({ actor: 0, cmd: { type: "ProposeTrade", to: 1, offer: 2, ask: 0 } });
    const id = Object.keys(t.state.trades)[0]!;
    expect(t.run({ actor: 1, cmd: { type: "AcceptTrade", tradeId: id, revision: 2 } })).toMatchObject({ ok: false, error: { code: "STALE" } });
    expect(t.run({ actor: 0, cmd: { type: "AcceptTrade", tradeId: id, revision: 1 } })).toMatchObject({ ok: false, error: { code: "INVALID_TRADE" } });
    t.ok({ actor: 1, cmd: { type: "AcceptTrade", tradeId: id, revision: 1 } });
    expect(t.state.seats[0]!.score).toBe(s0 - 2);
    expect(t.state.seats[1]!.score).toBe(2);
    expect(t.state.trades).toEqual({});
    expect(t.run({ actor: 1, cmd: { type: "AcceptTrade", tradeId: id, revision: 1 } })).toMatchObject({ ok: false, error: { code: "STALE" } });
  });

  it("a disconnect voids the seat's open trades; offline partners are refused", () => {
    const t = new Table().start(3);
    t.ok({ actor: 1, cmd: { type: "ProposeTrade", to: 2, offer: 0, ask: 1 } });
    t.ok({ actor: 0, cmd: { type: "ProposeTrade", to: 1, offer: 0, ask: 1 } });
    t.ok({ actor: 0, cmd: { type: "ProposeTrade", to: 2, offer: 0, ask: 1 } });
    const ev = t.ok({ actor: "system", cmd: { type: "PlayerConnection", seat: 1, connected: false } });
    expect(ev).toEqual([
      { e: "ConnectionChanged", seat: 1, connected: false },
      { e: "TradeResolved", tradeId: "T1", status: "void" },
      { e: "TradeResolved", tradeId: "T2", status: "void" },
    ]);
    expect(Object.keys(t.state.trades)).toEqual(["T3"]);
    expect(t.run({ actor: 0, cmd: { type: "ProposeTrade", to: 1, offer: 0, ask: 1 } })).toMatchObject({ ok: false, error: { code: "INVALID_TRADE" } });
  });
});

describe("hidden information", () => {
  it("a drawn card is visible to its owner only; the hand size is public", () => {
    const t = new Table(9).start(3);
    const [ev] = t.ok({ actor: 1, cmd: { type: "Draw" } });
    expect(ev).toMatchObject({ e: "CardDrawn", seat: 1 });
    const card = (ev as { card: number }).card;
    expect(card).toBeGreaterThanOrEqual(1);
    expect(redactFor([ev!], 1)).toEqual([ev]);
    expect(redactFor([ev!], 0)).toEqual([{ e: "CardDrawn", seat: 1, card: null }]);
    expect(redactFor([ev!], "spectator")).toEqual([{ e: "CardDrawn", seat: 1, card: null }]);
    expect(projectFor(t.state, 1).hands).toEqual({ "1": [card] });
    expect(projectFor(t.state, 0).hands).toEqual({});
    expect(projectFor(t.state, "spectator").hands).toEqual({});
    expect(projectFor(t.state, 0).seats[1]!.handSize).toBe(1);
    expect(stateHash(projectFor(t.state, 1))).not.toBe(stateHash(projectFor(t.state, 0)));
  });

  it("hand is capped and the deck refills from the rng", () => {
    const t = new Table().start(1);
    for (let i = 0; i < HAND_LIMIT; i++) t.ok({ actor: 0, cmd: { type: "Draw" } });
    expect(t.run({ actor: 0, cmd: { type: "Draw" } })).toMatchObject({ ok: false, error: { code: "LIMIT_REACHED" } });
    expect(t.state.hands["0"]).toHaveLength(HAND_LIMIT);
  });

  it("the secret never appears in state", () => {
    const t = new Table().start(2);
    t.ok({ actor: 0, cmd: { type: "Draw" } });
    expect(JSON.stringify(t.state)).not.toContain("deck");
    expect(t.secret.deck.length).toBeGreaterThan(0);
  });

  it("hash checkpoints: every 25 seqs and on TurnStarted", () => {
    expect(isHashCheckpoint(25, [])).toBe(true);
    expect(isHashCheckpoint(26, [])).toBe(false);
    expect(isHashCheckpoint(7, [{ e: "TurnStarted", seat: 0, round: 1, stepId: 1 }])).toBe(true);
  });
});
