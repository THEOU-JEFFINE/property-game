// Group D: lobby (stage2-design §6): seats, profiles, ready, rules, lock, start.
import { describe, expect, it } from "vitest";
import { DEFAULT_COLORS, DEFAULT_TOKENS, legalActions, rulesHashOf, type ContentPort, type HouseRules } from "../../src";
import { initialsOf } from "../../src/table/lobby";
import { T0, TEST_BOARD, Table, pid, testRules } from "../fixtures";
import { code, evNames, ofType } from "../fixtures/table";

/** Rules that depend on the player count: 4+ players get more cash; preset "small" only resolves for up to 3. */
function countContent(): ContentPort {
  const base = testRules();
  return {
    resolveRules(choice, n) {
      if (choice.preset === "small" && n > 3) return { ok: false, msg: "small is for 2-3 players" };
      if (choice.preset === "noBoard") return { ok: true, rules: { ...base, board: "missing" } };
      if (!["test", "auto", "small"].includes(choice.preset)) return { ok: false, msg: `unknown preset ${choice.preset}` };
      const rules: HouseRules = { ...base, startingCash: n >= 4 ? 2000 : 1500, ...(choice.overrides as Partial<HouseRules> | undefined) };
      return { ok: true, rules };
    },
    board: (id) => (id === TEST_BOARD.id ? TEST_BOARD : null),
  };
}

/** Empty lobby, then n AddPlayer through decide. */
function joined(n: number, content?: ContentPort): Table {
  const t = Table.lobby({ players: 0 });
  if (content) t.content = content;
  for (let i = 0; i < n; i++) t.ok("system", { type: "AddPlayer", playerId: pid(i), name: `Player ${i}` });
  return t;
}

const allReady = (t: Table): void => {
  for (const p of t.state.players) if (p.seat !== t.state.hostSeat && !p.ready) t.ok(p.id, { type: "SetReady", ready: true });
};

describe("AddPlayer", () => {
  it("gives the lowest free seat, first free colour and token, and PlayerJoined at now", () => {
    const t = joined(3);
    expect(t.state.players.map((p) => [p.seat, p.color, p.tokenStyle])).toEqual([0, 1, 2].map((i) => [i, DEFAULT_COLORS[i], DEFAULT_TOKENS[i]]));
    expect(t.state.players[0]!.conn).toEqual({ connected: false, since: T0, afkStrikes: 0, removeAt: null });
    // Kick seat 1: the next join takes seat 1 and the freed colour and token.
    t.ok(pid(0), { type: "HostKick", player: pid(1) });
    const evs = t.ok("system", { type: "AddPlayer", playerId: "late", name: "  Late Comer  " });
    expect(ofType(evs, "PlayerJoined")[0]!.player).toEqual({ id: "late", seat: 1, name: "Late Comer", color: DEFAULT_COLORS[1], tokenStyle: DEFAULT_TOKENS[1], initials: "LC" });
  });

  it("skips colours and tokens another player picked", () => {
    const t = joined(1);
    t.ok(pid(0), { type: "SetProfile", color: DEFAULT_COLORS[1], tokenStyle: DEFAULT_TOKENS[1] });
    t.ok("system", { type: "AddPlayer", playerId: pid(1), name: "B" });
    expect(t.player(pid(1))).toMatchObject({ color: DEFAULT_COLORS[0], tokenStyle: DEFAULT_TOKENS[0] });
  });

  it.each([
    { name: "Ada Lovelace", seat: 0, out: "AL" },
    { name: "ada", seat: 0, out: "AD" },
    { name: "x", seat: 0, out: "X" },
    { name: "Jean-Luc  Picard Jr", seat: 0, out: "JP" },
    { name: "  r2 d2 ", seat: 0, out: "RD" },
    { name: "李雷", seat: 7, out: "P7" },
    { name: "!! ??", seat: 11, out: "P11" },
  ])("initials of $name", ({ name, seat, out }) => {
    expect(initialsOf(name, seat)).toBe(out);
  });

  it.each([
    { why: "not in the lobby", setup: (t: Table) => void t.apply([{ e: "PhaseChanged", phase: { t: "postRoll", player: pid(0) }, stepId: 1, deadlineAt: null }]), id: "x", name: "X", out: "ILLEGAL_PHASE" },
    { why: "locked", setup: (t: Table) => void t.ok(pid(0), { type: "HostLock", locked: true }), id: "x", name: "X", out: "LOCKED" },
    { why: "duplicate id", setup: () => {}, id: pid(1), name: "X", out: "INVALID" },
    { why: "reserved id", setup: () => {}, id: "system", name: "X", out: "INVALID" },
    { why: "empty name", setup: () => {}, id: "x", name: "   ", out: "INVALID" },
    { why: "long name", setup: () => {}, id: "x", name: "y".repeat(25), out: "INVALID" },
    { why: "control character", setup: () => {}, id: "x", name: "a\u0007b", out: "INVALID" },
  ])("rejects: $why", ({ setup, id, name, out }) => {
    const t = joined(2);
    setup(t);
    expect(code(t, "system", { type: "AddPlayer", playerId: id, name })).toBe(out);
  });

  it("refuses a 13th player with LIMIT_REACHED", () => {
    const t = joined(12);
    expect(t.state.players.map((p) => p.seat)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(code(t, "system", { type: "AddPlayer", playerId: "x", name: "X" })).toBe("LIMIT_REACHED");
  });

  it("re-resolves the rules for the new count (RulesChanged only when they change)", () => {
    const t = joined(3, countContent());
    expect(t.state.rules.startingCash).toBe(1500);
    const evs = t.ok("system", { type: "AddPlayer", playerId: pid(3), name: "D" });
    expect(evNames(evs)).toEqual(["PlayerJoined", "RulesChanged"]);
    expect(t.state.rules.startingCash).toBe(2000);
    expect(t.state.rulesHash).toBe(rulesHashOf(t.state.rules));
    expect(evNames(t.ok("system", { type: "AddPlayer", playerId: pid(4), name: "E" }))).toEqual(["PlayerJoined"]);
  });

  it("keeps the old rules when the choice does not resolve for the new count; HostStart reports INVALID", () => {
    const t = joined(2, countContent());
    t.ok(pid(0), { type: "HostSetRules", preset: "small" });
    t.ok("system", { type: "AddPlayer", playerId: pid(2), name: "C" });
    const hash = t.state.rulesHash;
    expect(evNames(t.ok("system", { type: "AddPlayer", playerId: pid(3), name: "D" }))).toEqual(["PlayerJoined"]);
    expect(t.state.rulesHash).toBe(hash);
    allReady(t);
    const r = t.run(pid(0), { type: "HostStart" });
    expect(r).toMatchObject({ ok: false, error: { code: "INVALID", msg: "small is for 2-3 players" } });
    // A lobby kick re-resolves too: back to 3 players, the choice works again.
    t.ok(pid(0), { type: "HostKick", player: pid(3) });
    expect(t.run(pid(0), { type: "HostStart" }).ok).toBe(true);
  });
});

describe("SetProfile and SetReady", () => {
  it.each([
    { why: "no field", cmd: {}, out: "INVALID" },
    { why: "colour of another player", cmd: { color: DEFAULT_COLORS[1] }, out: "INVALID" },
    { why: "token of another player", cmd: { tokenStyle: DEFAULT_TOKENS[1] }, out: "INVALID" },
    { why: "bad colour", cmd: { color: "red" }, out: "INVALID" },
    { why: "bad token", cmd: { tokenStyle: "Big Token" }, out: "INVALID" },
    { why: "bad initials", cmd: { initials: "abcd" }, out: "INVALID" },
    { why: "empty name", cmd: { name: " " }, out: "INVALID" },
    { why: "own colour again", cmd: { color: DEFAULT_COLORS[0] }, out: "ok" },
    { why: "free colour", cmd: { color: "#123456" }, out: "ok" },
  ])("$why: $out", ({ cmd, out }) => {
    const t = joined(2);
    expect(code(t, pid(0), { type: "SetProfile", ...cmd })).toBe(out);
  });

  it("sends the full profile; a new name re-derives initials unless they are given", () => {
    const t = joined(2);
    let ev = ofType(t.ok(pid(1), { type: "SetProfile", name: " Grace Hopper " }), "ProfileChanged")[0]!;
    expect(ev.player).toEqual({ id: pid(1), seat: 1, name: "Grace Hopper", color: DEFAULT_COLORS[1], tokenStyle: DEFAULT_TOKENS[1], initials: "GH" });
    ev = ofType(t.ok(pid(1), { type: "SetProfile", name: "Grace", initials: "GMH" }), "ProfileChanged")[0]!;
    expect(ev.player.initials).toBe("GMH");
    ev = ofType(t.ok(pid(1), { type: "SetProfile", tokenStyle: "rocket" }), "ProfileChanged")[0]!;
    expect(ev.player).toMatchObject({ name: "Grace", initials: "GMH", tokenStyle: "rocket" });
  });

  it("SetReady toggles; the same value is INVALID", () => {
    const t = joined(2);
    expect(evNames(t.ok(pid(1), { type: "SetReady", ready: true }))).toEqual(["ReadyChanged"]);
    expect(t.player(pid(1)).ready).toBe(true);
    expect(code(t, pid(1), { type: "SetReady", ready: true })).toBe("INVALID");
  });

  it("lobby-only commands are ILLEGAL_PHASE in game", () => {
    const t = Table.game({ players: 2 });
    for (const cmd of [{ type: "SetReady", ready: true }, { type: "SetProfile", name: "X" }, { type: "HostLock", locked: false }, { type: "HostStart" }, { type: "HostSetRules", preset: "test" }] as const) {
      expect(code(t, pid(0), cmd), cmd.type).toBe("ILLEGAL_PHASE");
    }
  });
});

describe("HostSetRules and HostLock", () => {
  it("resolves preset and overrides and journals the rules with their hash", () => {
    const t = joined(2);
    const evs = t.ok(pid(0), { type: "HostSetRules", preset: "test", overrides: { boostDie: true, timers: { rollMs: 2_000 }, afk: { reconnectMs: 60_000 } } });
    const ev = ofType(evs, "RulesChanged")[0]!;
    expect(ev.choice).toEqual({ preset: "test", overrides: { boostDie: true, timers: { rollMs: 2_000 }, afk: { reconnectMs: 60_000 } } });
    expect(ev.rules).toMatchObject({ boostDie: true, timers: { rollMs: 2_000, decideMs: 15_000 }, afk: { reconnectMs: 60_000 } });
    expect(ev.rulesHash).toBe(rulesHashOf(ev.rules));
    expect(t.state.rulesChoice).toEqual(ev.choice);
  });

  it("drops undefined keys from the choice", () => {
    const t = joined(2);
    const ev = ofType(t.ok(pid(0), { type: "HostSetRules", preset: "test", overrides: { boostDie: undefined, cellFine: 70 } }), "RulesChanged")[0]!;
    expect(ev.choice).toStrictEqual({ preset: "test", overrides: { cellFine: 70 } });
    expect(ofType(t.ok(pid(0), { type: "HostSetRules", preset: "test", overrides: undefined }), "RulesChanged")[0]!.choice).toStrictEqual({ preset: "test" });
  });

  it.each([
    { actor: 0, preset: "nope", out: "INVALID" },
    { actor: 1, preset: "test", out: "NOT_HOST" },
  ])("$preset by seat $actor: $out", ({ actor, preset, out }) => {
    const t = joined(2);
    const r = t.run(pid(actor), { type: "HostSetRules", preset });
    expect(r.ok ? "ok" : r.error.code).toBe(out);
    if (out === "INVALID" && !r.ok) expect(r.error.msg).toBe("unknown preset nope");
  });

  it("HostLock toggles, the same value is INVALID, and a locked room refuses joins", () => {
    const t = joined(2);
    expect(code(t, pid(0), { type: "HostLock", locked: false })).toBe("INVALID");
    expect(evNames(t.ok(pid(0), { type: "HostLock", locked: true }))).toEqual(["LobbyLocked"]);
    expect(code(t, "system", { type: "AddPlayer", playerId: "x", name: "X" })).toBe("LOCKED");
    t.ok(pid(0), { type: "HostLock", locked: false });
    expect(code(t, "system", { type: "AddPlayer", playerId: "x", name: "X" })).toBe("ok");
  });
});

describe("HostStart", () => {
  it.each([
    { why: "one player", n: 1, ready: true, out: "ILLEGAL_PHASE" },
    { why: "someone not ready", n: 3, ready: false, out: "NOT_YET" },
    { why: "ready (the host need not be)", n: 3, ready: true, out: "ok" },
  ])("$why: $out", ({ n, ready, out }) => {
    const t = joined(n);
    // Seat 1 is always ready; the others only when `ready`.
    for (const p of t.state.players) if (p.seat !== 0 && (ready || p.seat === 1)) t.ok(p.id, { type: "SetReady", ready: true });
    expect(code(t, pid(0), { type: "HostStart" })).toBe(out);
  });

  it("INVALID when the board is missing", () => {
    const t = joined(2, countContent());
    t.ok(pid(0), { type: "HostSetRules", preset: "noBoard" });
    allReady(t);
    expect(t.run(pid(0), { type: "HostStart" })).toMatchObject({ ok: false, error: { code: "INVALID" } });
  });

  it("starts: rules for the final count, GameStarted, shuffles, then the first player drawn after them", () => {
    const t = joined(4, countContent());
    t.ok("system", { type: "AddPlayer", playerId: pid(4), name: "E" });
    t.ok(pid(0), { type: "HostKick", player: pid(4) });
    // The kick re-resolved to 4 players (2000); force a stale value to see HostStart re-resolve.
    t.state = { ...t.state, rules: { ...t.state.rules, startingCash: 1 }, rulesHash: "stale" };
    for (let i = 0; i < 4; i++) t.ok("system", { type: "PlayerConnection", player: pid(i), connected: i !== 3 });
    allReady(t);
    t.now = T0 + 5_000;
    // deckA has 11 cards (10 swaps), deckB 6 (5 swaps): all j = 0, then the first player draw.
    t.rng.push(...Array<number>(15).fill(0), 2);
    const evs = t.ok(pid(0), { type: "HostStart" });
    expect(evNames(evs).slice(0, 6)).toEqual(["RulesChanged", "GameStarted", "ConnectionChanged", "DeckShuffled", "DeckShuffled", "TurnStarted"]);
    const gs = ofType(evs, "GameStarted")[0]!;
    expect(gs).toMatchObject({ order: [pid(0), pid(1), pid(2), pid(3)], startedAt: T0 + 5_000, endAt: null, seedCommitment: "c0", board: TEST_BOARD });
    expect(gs.rules.startingCash).toBe(2000);
    expect(gs.rulesHash).toBe(rulesHashOf(gs.rules));
    expect(ofType(evs, "ConnectionChanged")).toEqual([{ e: "ConnectionChanged", player: pid(3), connected: false, at: T0 + 5_000, removeAt: T0 + 5_000 + 180_000 }]);
    expect(ofType(evs, "TurnStarted")[0]!.player).toBe(pid(2));
    expect(t.state.turn.firstSeat).toBe(2);
    expect(t.state.phase).toMatchObject({ t: "awaitRoll", player: pid(2) });
    expect(t.state.players.map((p) => p.cash)).toEqual([2000, 2000, 2000, 2000]);
    expect(t.secret.deckOrder.deckA).toHaveLength(11);
  });

  it.each([
    { end: { mode: "timed" as const, minutes: 30 }, endAt: T0 + 30 * 60_000 },
    { end: { mode: "roundsOrTimed" as const, maxRounds: 10, minutes: 5 }, endAt: T0 + 5 * 60_000 },
    { end: { mode: "rounds" as const, maxRounds: 10 }, endAt: null },
  ])("endAt for $end.mode", ({ end, endAt }) => {
    const t = joined(2);
    t.ok(pid(0), { type: "HostSetRules", preset: "test", overrides: { end } });
    allReady(t);
    expect(ofType(t.ok(pid(0), { type: "HostStart" }), "GameStarted")[0]!.endAt).toBe(endAt);
    expect(t.state.endAt).toBe(endAt);
  });
});

describe("HostReissueSeat", () => {
  it("rotates an existing seat, INVALID for an empty one, in lobby and in game", () => {
    const t = joined(2);
    expect(t.ok(pid(0), { type: "HostReissueSeat", seat: 1 })).toEqual([{ e: "SeatTokenRotated", seat: 1 }]);
    expect(code(t, pid(0), { type: "HostReissueSeat", seat: 5 })).toBe("INVALID");
    expect(code(t, pid(1), { type: "HostReissueSeat", seat: 1 })).toBe("NOT_HOST");
    const g = Table.game({ players: 2 });
    expect(evNames(g.ok(pid(0), { type: "HostReissueSeat", seat: 0 }))).toEqual(["SeatTokenRotated"]);
  });
});

describe("legalActions in the lobby", () => {
  it("lists ready toggles, lock and start for the host; everything listed is accepted", () => {
    const t = joined(3);
    expect(legalActions(t.state, pid(1), t.now)).toEqual([{ type: "SetReady", ready: true }]);
    const host = legalActions(t.state, pid(0), t.now);
    expect(host.map((c) => c.type)).toEqual(["SetReady", "HostLock", "HostKick", "HostKick", "HostReissueSeat", "HostReissueSeat", "HostReissueSeat"]);
    allReady(t);
    t.ok("system", { type: "PlayerConnection", player: pid(2), connected: true });
    const ready = legalActions(t.state, pid(0), t.now);
    expect(ready).toContainEqual({ type: "HostStart" });
    expect(ready).toContainEqual({ type: "HostTransfer", to: pid(2) });
    for (const cmd of ready) {
      const copy = new Table(t.state, t.secret, t.content);
      copy.now = t.now;
      expect(copy.run(pid(0), cmd).ok, cmd.type).toBe(true);
    }
  });
});
