import { describe, expect, it } from "vitest";
import { RoomRuntime } from "../../src/runtime/RoomRuntime";
import { ackFor, cmd, makeWorld, newGame, player, restartWorld, spectator, startGame } from "./world";

describe("RoomRuntime command pipeline", () => {
  it("broadcast is redacted per viewer and acks follow the ev", async () => {
    const w = makeWorld();
    const { rt, tokens } = await newGame(w, 2);
    const [p0, p1] = startGame(rt, tokens);
    const spec = spectator(rt);
    const id = cmd(rt, p1!, { type: "Draw" });

    const seq = rt.seq;
    const own = p1!.of("ev").find((e) => e.seq === seq)!;
    const other = p0!.of("ev").find((e) => e.seq === seq)!;
    const watcher = spec.of("ev").find((e) => e.seq === seq)!;
    expect(own.events[0]).toMatchObject({ e: "CardDrawn", seat: 1, card: expect.any(Number) });
    expect(other.events[0]).toEqual({ e: "CardDrawn", seat: 1, card: null });
    expect(watcher.events[0]).toEqual({ e: "CardDrawn", seat: 1, card: null });
    expect(own.cause).toEqual({ cmdId: id, by: 1 });

    // The ack comes after the ev on the sender's socket.
    const iEv = p1!.sent.findIndex((s) => s.type === "ev" && s.msg.seq === seq);
    const iAck = p1!.sent.findIndex((s) => s.type === "ack" && s.msg.cmdId === id);
    expect(iEv).toBeGreaterThanOrEqual(0);
    expect(iAck).toBeGreaterThan(iEv);
    expect(p0!.of("ack").some((a) => a.cmdId === id)).toBe(false);

    // A checkpoint ev (TurnStarted) carries each viewer's own hash.
    cmd(rt, p0!, { type: "EndTurn", stepId: rt.debugState().state.stepId });
    const last = (c: typeof p0) => c!.of("ev").at(-1)!;
    expect(last(p0).hash).toBe(rt.viewerHash(0));
    expect(last(p1).hash).toBe(rt.viewerHash(1));
    expect(last(spec).hash).toBe(rt.viewerHash("spectator"));
    expect(rt.viewerHash(1)).not.toBe(rt.viewerHash(0));
  });

  it("commit failure acks INTERNAL and leaves state unchanged", async () => {
    const w = makeWorld();
    const { rt, tokens } = await newGame(w, 2);
    const [p0] = startGame(rt, tokens);
    const before = rt.debugState();
    const evCount = p0!.of("ev").length;
    w.db.failNextCommit = true;
    const id = cmd(rt, p0!, { type: "Roll", stepId: before.state.stepId });
    expect(ackFor(p0!, id)).toMatchObject({ ok: false, error: { code: "INTERNAL" } });
    expect(rt.debugState()).toEqual(before);
    expect(p0!.of("ev").length).toBe(evCount);

    // The same cmdId re-sent later goes through once.
    cmd(rt, p0!, { type: "Roll", stepId: before.state.stepId }, id);
    expect(ackFor(p0!, id)).toEqual({ cmdId: id, ok: true, seq: before.seq + 1 });
    expect(rt.debugState().rngCounter).toBeGreaterThan(before.rngCounter);
  });

  it("accepted and rejected retries are idempotent across a restart", async () => {
    const w = makeWorld();
    const { rt, tokens, gameId } = await newGame(w, 2);
    const [p0, p1] = startGame(rt, tokens);
    const stepId = rt.debugState().state.stepId;
    const bad = cmd(rt, p1!, { type: "Roll", stepId }); // not seat 1's turn
    const good = cmd(rt, p0!, { type: "Roll", stepId });
    expect(ackFor(p1!, bad)).toMatchObject({ ok: false, error: { code: "NOT_YOUR_TURN" } });
    const okAck = ackFor(p0!, good)!;
    expect(okAck).toMatchObject({ ok: true });

    // Same session: the LRU answers, nothing new is journaled.
    const seq = rt.seq;
    cmd(rt, p0!, { type: "Roll", stepId }, good);
    cmd(rt, p1!, { type: "Roll", stepId }, bad);
    expect(rt.seq).toBe(seq);
    expect(ackFor(p0!, good)).toEqual(okAck);
    expect(ackFor(p1!, bad)).toMatchObject({ ok: false, error: { code: "NOT_YOUR_TURN" } });

    // Restart: no LRU, the journal and rejected_cmds answer.
    const w2 = restartWorld(w);
    const rt2 = RoomRuntime.restore(w2.deps, gameId);
    const head = rt2.seq;
    const q0 = player(rt2, tokens[0]!);
    const q1 = player(rt2, tokens[1]!);
    cmd(rt2, q1, { type: "Roll", stepId }, bad);
    cmd(rt2, q0, { type: "Roll", stepId }, good);
    expect(ackFor(q1, bad)).toMatchObject({ ok: false, error: { code: "NOT_YOUR_TURN" } });
    expect(ackFor(q0, good)).toEqual(okAck);
    expect(rt2.seq).toBe(head);
    expect(w.db.journal.get(gameId)!.filter((r) => r.cmdId === good)).toHaveLength(1);

    // A cmdId owned by another seat is BAD_CMD and is not stored.
    cmd(rt2, q1, { type: "Draw" }, good);
    expect(ackFor(q1, good)).toMatchObject({ ok: false, error: { code: "BAD_CMD" } });
    expect(w.db.findRejected(gameId, good)).toBeNull();
  });

  it("transient errors are not stored", async () => {
    const w = makeWorld({ cmdBurst: 5, cmdRatePerSec: 1 });
    const { rt, tokens, gameId } = await newGame(w, 2);
    const [p0, p1] = startGame(rt, tokens);

    cmd(rt, p0!, { type: "Pause" });
    const paused = cmd(rt, p1!, { type: "Draw" });
    expect(ackFor(p1!, paused)).toMatchObject({ ok: false, error: { code: "PAUSED" } });
    w.sched.advance(5_000);
    cmd(rt, p0!, { type: "Resume" });
    cmd(rt, p1!, { type: "Draw" }, paused);
    expect(ackFor(p1!, paused)).toMatchObject({ ok: true });

    // Bucket of 5: the 6th in a burst is RATE_LIMITED and the socket stays open.
    const ids = Array.from({ length: 6 }, () => cmd(rt, p1!, { type: "Draw" }));
    expect(ackFor(p1!, ids[5]!)).toMatchObject({ ok: false, error: { code: "RATE_LIMITED" } });
    expect(p1!.closedWith).toBeNull();
    w.sched.advance(1_000);
    const after = cmd(rt, p1!, { type: "ProposeTrade", to: 0, offer: 0, ask: 1 });
    expect(ackFor(p1!, after)).toMatchObject({ ok: true });

    // Bad payload: BAD_CMD with the cmdId echoed.
    rt.message(p1!, "cmd", { cmdId: "bad-cmd-123", cmd: { type: "Nope" } });
    expect(ackFor(p1!, "bad-cmd-123")).toMatchObject({ ok: false, error: { code: "BAD_CMD" } });

    // Draining: RETRY_LATER.
    w.sched.advance(10_000);
    await rt.drain(5);
    const late = cmd(rt, p0!, { type: "EndTurn", stepId: rt.debugState().state.stepId });
    expect(ackFor(p0!, late)).toMatchObject({ ok: false, error: { code: "RETRY_LATER" } });
    expect(p0!.of("notice")).toContainEqual({ kind: "restarting", etaSec: 5 });

    for (const id of [paused, ids[5]!, "bad-cmd-123", late]) expect(w.db.findRejected(gameId, id)).toBeNull();
  });

  it("claimSeat maps engine errors and writes the seat with its journal row", async () => {
    const w = makeWorld();
    const { rt, tokens, gameId } = await newGame(w, 2, { maxSeats: 3 });
    const { seat, seatToken } = await rt.claimSeat("third");
    expect(seat).toBe(2);
    expect(rt.seatForToken(seatToken)).toBe(2);
    expect(w.db.seats(gameId).map((s) => s.seat)).toEqual([0, 1, 2]);
    await expect(rt.claimSeat("fourth")).rejects.toMatchObject({ code: "ROOM_FULL" });
    startGame(rt, tokens.concat(seatToken));
    await expect(rt.claimSeat("late")).rejects.toMatchObject({ code: "GAME_STARTED" });
  });
});
