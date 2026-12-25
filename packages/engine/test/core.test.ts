// Core (not group-owned) behaviour: hashing, rng, evolve basics, deadlines, views, dispatch checks.
import { describe, expect, it } from "vitest";
import {
  boardSel,
  canonicalJson,
  createTestRng,
  fnv1a64,
  initialSecret,
  isHashCheckpoint,
  nextDeadlines,
  nextTimer,
  projectFor,
  redactFor,
  stateHash,
  type GameEvent,
  type Trade,
} from "../src";
import { refreshUncovered } from "../src/flow";
import { Tx } from "../src/tx";
import { T0, TEST_BOARD, Table, pid } from "./fixtures";

describe("hash", () => {
  it("FNV-1a 64 test vectors", () => {
    expect(fnv1a64("")).toBe("cbf29ce484222325");
    expect(fnv1a64("a")).toBe("af63dc4c8601ec8c");
    expect(fnv1a64("foobar")).toBe("85944171f73967e8");
  });
  it("canonical JSON sorts keys and drops undefined", () => {
    expect(canonicalJson({ b: 1, a: [1, { d: undefined, c: 2 }] })).toBe('{"a":[1,{"c":2}],"b":1}');
    expect(() => canonicalJson({ x: Number.NaN })).toThrow();
  });
});

describe("test rng", () => {
  it("is deterministic and in range", () => {
    const a = createTestRng(7);
    const b = createTestRng(7);
    for (let i = 0; i < 200; i++) {
      const v = a.int(6);
      expect(v).toBe(b.int(6));
      expect(v >= 0 && v < 6).toBe(true);
    }
  });
});

describe("fixtures and evolve", () => {
  it("builds a started game with starting cash and properties", () => {
    const t = Table.game({ players: 3 });
    expect(t.state.phase).toEqual({ t: "awaitRoll", player: pid(0), opensAt: T0 });
    expect(t.state.players.map((p) => p.cash)).toEqual([1500, 1500, 1500]);
    expect(Object.keys(t.state.properties)).toHaveLength(15);
    expect(t.state.decks.deckA.remaining).toBe(11);
  });

  it("serialize then parse gives the same state", () => {
    const t = Table.game({ players: 2 }).own(1, pid(0), { small: 2 }).own(3, pid(0), { mortgaged: true });
    expect(JSON.parse(JSON.stringify(t.state))).toStrictEqual(t.state);
  });

  it("ignores events about unknown players, trades, debts and auctions", () => {
    const t = Table.game({ players: 2 });
    const before = stateHash(t.state);
    const evs: GameEvent[] = [
      { e: "TradeExecuted", tradeId: "T99", revision: 3 },
      { e: "DebtSettled", debtId: "D98", outcome: "paid" },
      { e: "AuctionPassed", auctionId: "A97", by: pid(1) },
      { e: "ReadyChanged", player: "ghost", ready: true },
      { e: "SalaryPaid", player: "ghost", amount: 200 },
    ];
    t.apply(evs);
    expect(stateHash(t.state)).toBe(before);
  });

  it("a non-auction interrupt pushed under a running auction goes below it", () => {
    const t = Table.game({ players: 2 });
    t.apply([
      { e: "AuctionStarted", auction: { id: "A1", lot: { kind: "property", idx: 1 }, eligible: [pid(0), pid(1)], passed: [], high: null, bids: [], startedAt: T0, endsAt: T0 + 10_000, hardEndAt: T0 + 30_000 } },
      { e: "MortgageTransferOpened", player: pid(1), props: [3], deadlineAt: T0 + 15_000 },
    ]);
    expect(t.state.pending.map((i) => i.kind)).toEqual(["mortgageTransfer", "auction"]);
    expect(t.state.properties[1]!.lockedBy).toEqual({ kind: "auction", ref: "A1" });
    expect(t.state.nextNo).toBe(2);
  });
});

describe("deadlines", () => {
  it("lists the turn deadline and trade expiries, nothing but host migration while paused", () => {
    const t = Table.game({ players: 2 });
    expect(nextTimer(t.state)).toEqual({ timerToken: `turn:1:${T0 + 15_000}`, dueAt: T0 + 15_000 });
    t.apply([{ e: "GamePaused", reason: "host", at: T0 }]);
    expect(nextDeadlines(t.state)).toEqual([]);
    // The host pauses and then drops: migration still runs, so the new host can resume.
    t.apply([{ e: "ConnectionChanged", player: pid(0), connected: false, at: T0 + 1_000, removeAt: T0 + 181_000 }]);
    expect(nextDeadlines(t.state).map((d) => [d.kind, d.at])).toEqual([["hostMigrate", T0 + 61_000]]);
  });

  it("GameResumed shifts every deadline", () => {
    const t = Table.game({ players: 2 });
    t.apply([{ e: "GamePaused", reason: "host", at: T0 }, { e: "GameResumed", deltaMs: 5_000 }]);
    expect(nextTimer(t.state)?.dueAt).toBe(T0 + 20_000);
    expect(t.state.turn.budgetAt).toBe(T0 + 50_000);
  });

  it("GameResumed gives a disconnect during the pause only the unpaused time", () => {
    const t = Table.game({ players: 3 });
    t.apply([
      { e: "GamePaused", reason: "host", at: T0 },
      { e: "ConnectionChanged", player: pid(2), connected: false, at: T0 + 40_000, removeAt: T0 + 220_000 },
      { e: "GameResumed", deltaMs: 100_000 },
    ]);
    // Resumed at T0 + 100 s: the reconnect timer starts then, not 60 s later.
    expect(t.state.players[2]!.conn).toMatchObject({ since: T0 + 100_000, removeAt: T0 + 280_000 });
  });

  it("every debt on the stack runs its clock; a frozen one is listed at its hard deadline", () => {
    const t = Table.game({ players: 3 });
    t.apply([
      { e: "ConnectionChanged", player: pid(2), connected: false, at: T0, removeAt: T0 + 180_000 },
      { e: "DebtOpened", debt: { id: "D1", debtor: pid(1), creditors: [{ to: "bank", amount: 50 }], total: 50, reason: "card", hardDeadlineAt: T0 + 150_000, deadlineAt: T0 + 60_000 } },
      { e: "DebtOpened", debt: { id: "D2", debtor: pid(2), creditors: [{ to: pid(0), amount: 50 }], total: 50, reason: "card", hardDeadlineAt: T0 + 150_000, deadlineAt: null, frozenRemainingMs: 60_000 } },
    ]);
    const ds = nextDeadlines(t.state).map((d) => `${d.kind}:${d.ref}:${d.at - T0}`);
    expect(ds).toEqual(["debt:D1:60000", "debt:D2:150000", "removal:p2:180000"]);
  });

  it("trades are listed in numeric id order", () => {
    const t = Table.game({ players: 2 });
    const tr = (id: string): Trade => ({ id, revision: 1, from: pid(0), to: pid(1), give: { cash: 0, properties: [1], releasePasses: [] }, get: { cash: 0, properties: [], releasePasses: [] }, lastActor: pid(0), status: "open", expiresAt: T0 + 120_000 });
    t.apply([{ e: "TradeUpdated", trade: tr("T10") }, { e: "TradeUpdated", trade: tr("T2") }]);
    expect(boardSel.tradeIdsInOrder(t.state)).toEqual(["T2", "T10"]);
  });

  it("nextTurnOf counts rounds from the first player's seat and skips bankrupt seats", () => {
    const t = Table.lobby({ players: 4 });
    const rules = t.state.rules;
    t.apply([
      { e: "GameStarted", order: t.state.players.map((p) => p.id), board: TEST_BOARD, rules, rulesHash: "h", seedCommitment: "c0", startedAt: T0, endAt: null },
      { e: "TurnStarted", player: pid(2), round: 1, opensAt: T0, budgetAt: T0 },
    ]);
    expect(t.state.turn.firstSeat).toBe(2);
    expect(boardSel.nextTurnOf(t.state)).toEqual({ player: pid(3), round: 1 });
    t.apply([{ e: "TurnStarted", player: pid(3), round: 1, opensAt: T0, budgetAt: T0 }]);
    expect(boardSel.nextTurnOf(t.state)).toEqual({ player: pid(0), round: 1 });
    t.apply([{ e: "PlayerBankrupt", player: pid(0), to: "bank" }, { e: "PlayerBankrupt", player: pid(1), to: "bank" }]);
    expect(boardSel.nextTurnOf(t.state)).toEqual({ player: pid(2), round: 2 });
  });

  it("host migration is listed only when someone could take over", () => {
    const t = Table.lobby({ players: 2, connected: false });
    expect(nextDeadlines(t.state)).toEqual([]);
    t.apply([{ e: "ConnectionChanged", player: pid(1), connected: true, at: T0 + 1, removeAt: null }]);
    expect(nextDeadlines(t.state).map((d) => d.kind)).toEqual(["hostMigrate"]);
  });
});

describe("refreshUncovered", () => {
  it("fills a null turn deadline even when the top key did not change", () => {
    const t = Table.game({ players: 2 });
    t.apply([{ e: "PhaseChanged", phase: { t: "postRoll", player: pid(0) }, stepId: 2, deadlineAt: null }]);
    const tx = new Tx(t.state, t.secret, { now: T0 + 1_000, rng: t.rng, content: t.content });
    refreshUncovered(tx);
    expect(tx.events).toEqual([{ e: "DeadlineChanged", ref: "turn", deadlineAt: t.state.turn.budgetAt }]);
    refreshUncovered(tx);
    expect(tx.events).toHaveLength(1);
  });
});

describe("system commands handled by the core", () => {
  it("a stale or early Timeout does nothing", () => {
    const t = Table.game({ players: 2 });
    expect(t.ok("system", { type: "Timeout", timerToken: "turn:0:1" })).toEqual([]);
    const tok = nextTimer(t.state)!.timerToken;
    expect(t.ok("system", { type: "Timeout", timerToken: tok })).toEqual([]);
  });

  it("RebaseTimers shifts deadlines; ignored while paused", () => {
    const t = Table.game({ players: 2 });
    expect(t.ok("system", { type: "RebaseTimers", deltaMs: 20_000 })).toEqual([{ e: "TimersRebased", deltaMs: 20_000 }]);
    expect(nextTimer(t.state)?.dueAt).toBe(T0 + 35_000);
    t.apply([{ e: "GamePaused", reason: "host", at: T0 }]);
    expect(t.ok("system", { type: "RebaseTimers", deltaMs: 20_000 })).toEqual([]);
  });

  it("RebaseTimers while paused with the host away moves hostMigrate and pause.since, not the total shift", () => {
    const t = Table.game({ players: 3 });
    t.apply([
      { e: "GamePaused", reason: "host", at: T0 },
      { e: "ConnectionChanged", player: pid(0), connected: false, at: T0 + 3_000, removeAt: T0 + 183_000 },
    ]);
    const turnBefore = t.state.turn.deadlineAt!;
    expect(nextTimer(t.state)).toMatchObject({ dueAt: T0 + 63_000 });
    // Server down for 10 minutes: the host keeps the full 60 s after the restore.
    expect(t.ok("system", { type: "RebaseTimers", deltaMs: 600_000 })).toEqual([{ e: "TimersRebased", deltaMs: 600_000 }]);
    expect(nextTimer(t.state)).toMatchObject({ dueAt: T0 + 663_000 });
    expect(t.state.pause?.since).toBe(T0 + 600_000);
    // The resume shifts by the pause without the downtime; deadlines end where a resume alone would put them.
    t.apply([{ e: "GameResumed", deltaMs: 10_000 }]);
    expect(t.state.turn.deadlineAt).toBe(turnBefore + 610_000);
  });

  it("no-humans suspend only when no active player is connected; it replaces a host pause", () => {
    const t = Table.game({ players: 2 });
    expect(t.ok("system", { type: "SuspendNoHumans" })).toEqual([]);
    t.apply([
      { e: "GamePaused", reason: "host", at: T0 },
      { e: "ConnectionChanged", player: pid(0), connected: false, at: T0, removeAt: null },
      { e: "ConnectionChanged", player: pid(1), connected: false, at: T0, removeAt: null },
    ]);
    t.now += 3_000;
    expect(t.ok("system", { type: "SuspendNoHumans" })).toEqual([{ e: "GamePaused", reason: "noHumans", at: T0 }]);
    expect(t.ok("system", { type: "ResumeFromSuspend" })).toEqual([]);
    t.apply([{ e: "ConnectionChanged", player: pid(1), connected: true, at: T0 + 7_000, removeAt: null }]);
    t.now = T0 + 7_000;
    expect(t.ok("system", { type: "ResumeFromSuspend" })).toEqual([{ e: "GameResumed", deltaMs: 7_000 }]);
  });
});

describe("dispatch checks", () => {
  it("unknown actor is NOT_SEATED, non-host host command is NOT_HOST, paused is PAUSED", () => {
    const t = Table.game({ players: 2 });
    expect(t.run("ghost", { type: "Roll", stepId: 1 })).toMatchObject({ ok: false, error: { code: "NOT_SEATED" } });
    expect(t.run(pid(1), { type: "HostPause" })).toMatchObject({ ok: false, error: { code: "NOT_HOST" } });
    t.apply([{ e: "GamePaused", reason: "host", at: T0 }]);
    expect(t.run(pid(0), { type: "Roll", stepId: 1 })).toMatchObject({ ok: false, error: { code: "PAUSED" } });
  });
});

describe("views", () => {
  const trade: Trade = {
    id: "T1",
    revision: 1,
    from: pid(0),
    to: pid(1),
    give: { cash: 10, properties: [], releasePasses: [] },
    get: { cash: 0, properties: [1], releasePasses: [] },
    lastActor: pid(0),
    status: "open",
    expiresAt: T0 + 120_000,
  };

  it("public trades are visible to all; private ones only to the parties, and idempotent", () => {
    const pub = Table.game({ players: 3 }).apply([{ e: "TradeUpdated", trade }]);
    expect(projectFor(pub.state, "spectator").trades).toHaveProperty("T1");
    const priv = Table.game({ players: 3, rules: { privateTrades: true } }).apply([{ e: "TradeUpdated", trade }]);
    for (const v of [pid(0), pid(1), pid(2), "spectator"] as const) {
      const once = projectFor(priv.state, v);
      expect(projectFor(once, v)).toStrictEqual(once);
      expect("T1" in once.trades).toBe(v === pid(0) || v === pid(1));
    }
  });

  it("redaction keeps the event count and the client fold converges", () => {
    const priv = Table.game({ players: 3, rules: { privateTrades: true } });
    const evs: GameEvent[] = [{ e: "TradeUpdated", trade }, { e: "TradeUpdated", trade: { ...trade, status: "withdrawn" } }];
    const server = priv.state;
    for (const v of [pid(0), pid(2), "spectator"] as const) {
      const red = redactFor(server, evs, v);
      expect(red).toHaveLength(2);
      const client = Table.game({ players: 3, rules: { privateTrades: true } });
      client.state = projectFor(server, v);
      client.apply(red);
      const after = Table.game({ players: 3, rules: { privateTrades: true } }).apply(evs);
      expect(stateHash(projectFor(client.state, v))).toBe(stateHash(projectFor(after.state, v)));
    }
  });

  it("hash checkpoints every 25 seqs and on TurnStarted", () => {
    expect(isHashCheckpoint(25, [])).toBe(true);
    expect(isHashCheckpoint(26, [])).toBe(false);
    expect(isHashCheckpoint(26, [{ e: "TurnStarted", player: "p", round: 1, opensAt: 0, budgetAt: 0 }])).toBe(true);
  });

  it("initialSecret holds the reveal", () => {
    expect(initialSecret({ seedHex: "ab", saltHex: "cd" }).seedReveal).toBe("ab.cd");
  });
});
