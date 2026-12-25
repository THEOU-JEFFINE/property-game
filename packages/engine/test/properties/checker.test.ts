// Group D: the invariant checker catches each broken invariant (so a silent checker cannot pass).
import { describe, expect, it } from "vitest";
import type { DecideInput, GameEvent, GameState } from "../../src";
import * as testing from "../../src/testing/driver";
import { T0, Table, pid, testContent } from "../fixtures";

const SYS: DecideInput = { actor: "system", cmd: { type: "SuspendNoHumans" } };

/** A checker that has seen the game start (so it knows the money minted). */
function started(players = 3): { t: Table; chk: testing.InvariantChecker; check: (s: GameState, o?: Partial<testing.DriverStep>) => string[] } {
  const t = Table.game({ players });
  const chk = new testing.InvariantChecker({ content: testContent(), seed: 1 });
  const gs: GameEvent = { e: "GameStarted", order: t.state.players.map((p) => p.id), board: t.state.board!, rules: t.state.rules, rulesHash: t.state.rulesHash, seedCommitment: "c0", startedAt: T0, endAt: null };
  const step = (s: GameState, o: Partial<testing.DriverStep> = {}): testing.DriverStep => ({
    before: s,
    now: t.now,
    input: SYS,
    result: { ok: true, events: [], secret: t.secret },
    shortageBroken: new Set(),
    secret: t.secret,
    ...o,
  });
  expect(chk.check(t.state, step(t.state, { result: { ok: true, events: [gs], secret: t.secret } }))).toEqual([]);
  return { t, chk, check: (s, o) => chk.check(s, step(s, o)) };
}

const withPlayer = (s: GameState, i: number, patch: Partial<GameState["players"][number]>): GameState => ({
  ...s,
  players: s.players.map((p, j) => (j === i ? { ...p, ...patch } : p)),
});

describe("InvariantChecker", () => {
  it("a healthy game has no violations", () => {
    const { t, check } = started();
    expect(check(t.state)).toEqual([]);
  });

  it.each([
    { inv: "1", why: "money appears from nowhere", mutate: (s: GameState) => withPlayer(s, 0, { cash: s.players[0]!.cash + 1 }) },
    { inv: "4", why: "negative cash", mutate: (s: GameState) => withPlayer(withPlayer(s, 0, { cash: -5 }), 1, { cash: s.players[1]!.cash + s.players[0]!.cash + 5 }) },
    { inv: "2", why: "a building out of thin air", mutate: (s: GameState) => ({ ...s, properties: { ...s.properties, 1: { ...s.properties[1]!, owner: pid(0), small: 1 } } }) },
    { inv: "8", why: "an undefined key", mutate: (s: GameState) => ({ ...s, lastDice: { d1: 1, d2: 2, boost: undefined } }) },
    { inv: "11", why: "nobody connected and not paused", mutate: (s: GameState) => ({ ...s, players: s.players.map((p) => ({ ...p, conn: { ...p.conn, connected: false } })) }) },
    { inv: "5", why: "a turn phase without a deadline", mutate: (s: GameState) => ({ ...s, turn: { ...s.turn, deadlineAt: null } }) },
    { inv: "5", why: "a noHumans pause while someone is here", mutate: (s: GameState) => ({ ...s, pause: { reason: "noHumans" as const, since: T0 } }) },
  ])("invariant $inv: $why", ({ inv, mutate }) => {
    const { t, check } = started();
    const out = check(mutate(t.state));
    expect(out.some((m) => m.startsWith(`${inv}:`)), out.join("; ")).toBe(true);
  });

  it("invariant 3: uneven building, unless the group is shortage-broken", () => {
    const { t, check } = started();
    t.own(6, pid(0), { small: 2 }).own(7, pid(0)).own(8, pid(0));
    expect(check(t.state).some((m) => m.startsWith("3:"))).toBe(true);
    expect(check(t.state, { shortageBroken: new Set(["g2"]) }).some((m) => m.startsWith("3:"))).toBe(false);
  });

  it("invariant 7: a due Timeout that does nothing", () => {
    const { t, check } = started();
    const input: DecideInput = { actor: "system", cmd: { type: "Timeout", timerToken: "turn:1:1" } };
    expect(check(t.state, { input })[0]).toMatch(/^7:/);
    expect(check(t.state, { input, result: { ok: false, error: { code: "STALE", msg: "x" } } })[0]).toMatch(/^7:/);
  });

  it("invariant 6: a rejected command the driver took from legalActions", () => {
    const { t, check } = started();
    const out = check(t.state, { input: { actor: pid(0), cmd: { type: "EndTurn", stepId: 1 } }, result: { ok: false, error: { code: "ILLEGAL_PHASE", msg: "x" } } });
    expect(out[0]).toMatch(/^6:/);
  });

  it("invariant 9 on sent events: a secret key, or a seed reveal before gameOver", () => {
    const { t, check } = started();
    const leak = { e: "DeckShuffled", deck: "deckA", count: 1, deckOrder: ["a01"] } as unknown as GameEvent;
    expect(check(t.state, { result: { ok: true, events: [leak], secret: t.secret } })).toContain("9: secret key in event DeckShuffled");
    const early = { e: "GameEnded", reason: "vote", standings: [], seedReveal: { seedHex: "00", saltHex: "11" } } as unknown as GameEvent;
    expect(check(t.state, { result: { ok: true, events: [early], secret: t.secret } })).toContain("9: seed reveal before the game is over");
  });

  it("invariant 10 (convergence): a viewer whose folded events do not give the server state", () => {
    const t = Table.game({ players: 3 });
    const chk = new testing.InvariantChecker({ content: testContent(), seed: 1, legalEvery: 0, viewsEvery: 1, converge: true });
    const before = t.state;
    const r = t.run(pid(0), { type: "Roll", stepId: t.stepId });
    const ok = chk.check(t.state, { before, now: t.now, input: { actor: pid(0), cmd: { type: "Roll", stepId: 1 } }, result: r, shortageBroken: new Set(), secret: t.secret });
    expect(ok.filter((m) => m.startsWith("10"))).toEqual([]);
    // Server state moved on without events reaching the viewers.
    const moved = withPlayer(t.state, 0, { position: (t.player(pid(0)).position + 1) % 24 });
    const bad = chk.check(moved, { before: t.state, now: t.now, input: SYS, result: { ok: true, events: [], secret: t.secret }, shortageBroken: new Set(), secret: t.secret });
    expect(bad.some((m) => m.startsWith("10 (convergence)"))).toBe(true);
  });

  it("jsonUnsafePath finds undefined, NaN and Infinity", () => {
    expect(testing.jsonUnsafePath({ a: [1, { b: undefined }] })).toBe("$.a[1].b");
    expect(testing.jsonUnsafePath({ x: Number.NaN })).toBe("$.x");
    expect(testing.jsonUnsafePath({ x: [Infinity] })).toBe("$.x[0]");
    expect(testing.jsonUnsafePath({ x: null, y: "s", z: [1, 2] })).toBeNull();
  });

  it("deepEqual compares plain data", () => {
    expect(testing.deepEqual({ a: [1, { b: "x" }], c: null }, { c: null, a: [1, { b: "x" }] })).toBe(true);
    expect(testing.deepEqual({ a: 1 }, { a: 1, b: undefined })).toBe(false);
    expect(testing.deepEqual([1, 2], { 0: 1, 1: 2 })).toBe(false);
    expect(testing.deepEqual({ a: [1] }, { a: [2] })).toBe(false);
    expect(testing.deepEqual(null, {})).toBe(false);
  });
});
