import { boardSel, type GameEvent } from "@game/engine";
import { Close } from "@game/protocol";
import { describe, expect, it } from "vitest";
import { verifySeedReveal } from "../../src/crypto/hmacRng";
import { RoomRuntime } from "../../src/runtime/RoomRuntime";
import {
  ackFor,
  cmd,
  eventsOf,
  legalAt,
  makeWorld,
  newGame,
  ok,
  pidAt,
  playUntil,
  player,
  restartWorld,
  rollNow,
  spectator,
  startGame,
  stateOf,
  turnConn,
} from "./world";

const ownsSomething = (s: ReturnType<typeof stateOf>) => Object.values(s.properties).some((p) => p.owner !== null);

describe("RoomRuntime command pipeline", () => {
  it("broadcast is redacted per viewer (private trades) and acks follow the ev", async () => {
    const w = makeWorld();
    const { rt, tokens } = await newGame(w, 3);
    const conns = startGame(rt, tokens, { privateTrades: true });
    const spec = spectator(rt);
    const s = playUntil(w, rt, conns, ownsSomething);
    const owner = Object.values(s.properties).find((p) => p.owner !== null)!.owner!;
    const ownerSeat = boardSel.findPlayer(s, owner)!.seat;
    // Someone else proposes the canned trade for the owner's property.
    const fromSeat = [0, 1, 2].find((seat) => seat !== ownerSeat)!;
    const thirdSeat = [0, 1, 2].find((seat) => seat !== ownerSeat && seat !== fromSeat)!;
    const offer = legalAt(rt, fromSeat).find((c) => c.type === "ProposeTrade" && c.to === owner)!;
    expect(offer).toBeDefined();
    const id = cmd(rt, conns[fromSeat]!, offer);

    const seq = rt.seq;
    const evAt = (c: (typeof conns)[number]) => c.of("ev").find((e) => e.seq === seq)!;
    expect(evAt(conns[fromSeat]!).events[0]).toMatchObject({ e: "TradeUpdated", trade: { from: pidAt(rt, fromSeat), to: owner } });
    expect(evAt(conns[ownerSeat]!).events[0]).toMatchObject({ e: "TradeUpdated" });
    expect(evAt(conns[thirdSeat]!).events[0]).toEqual({ e: "TradeActivity", tradeId: expect.stringMatching(/^T\d+$/), status: "open" });
    expect(evAt(spec).events[0]).toEqual(evAt(conns[thirdSeat]!).events[0]);
    expect(evAt(conns[fromSeat]!).cause).toEqual({ cmdId: id, by: fromSeat });

    // The ack comes after the ev on the sender's socket, and only there.
    const sender = conns[fromSeat]!;
    const iEv = sender.sent.findIndex((m) => m.type === "ev" && m.msg.seq === seq);
    const iAck = sender.sent.findIndex((m) => m.type === "ack" && m.msg.cmdId === id);
    expect(iEv).toBeGreaterThanOrEqual(0);
    expect(iAck).toBeGreaterThan(iEv);
    expect(conns[thirdSeat]!.of("ack").some((a) => a.cmdId === id)).toBe(false);

    // A checkpoint ev (TurnStarted) carries each viewer's own hash.
    playUntil(w, rt, conns, (st) => st.phase.t !== "postRoll" && st.turn.player !== s.turn.player);
    const last = (c: typeof spec) => c.of("ev").filter((e) => e.hash !== undefined).at(-1)!;
    for (const seat of [0, 1, 2]) expect(last(conns[seat]!).hash).toBe(rt.viewerHash(pidAt(rt, seat)));
    expect(last(spec).hash).toBe(rt.viewerHash("spectator"));
    // While the private trade is open, its parties and the third player see different states.
    if (Object.keys(stateOf(rt).trades).length > 0) expect(rt.viewerHash(pidAt(rt, fromSeat))).not.toBe(rt.viewerHash(pidAt(rt, thirdSeat)));
  });

  it("commit failure acks INTERNAL and leaves state unchanged", async () => {
    const w = makeWorld();
    const { rt, tokens } = await newGame(w, 2);
    const conns = startGame(rt, tokens);
    const s0 = stateOf(rt);
    if (s0.phase.t === "awaitRoll") w.sched.advance(Math.max(0, s0.phase.opensAt - rt.roomNow()));
    const before = rt.debugState();
    const p = turnConn(rt, conns);
    const evCount = p.of("ev").length;
    w.db.failNextCommit = true;
    const id = cmd(rt, p, { type: "Roll", stepId: before.state.stepId });
    expect(ackFor(p, id)).toMatchObject({ ok: false, error: { code: "INTERNAL" } });
    expect(rt.debugState()).toEqual(before);
    expect(p.of("ev").length).toBe(evCount);

    // The same cmdId re-sent later goes through once.
    cmd(rt, p, { type: "Roll", stepId: before.state.stepId }, id);
    expect(ackFor(p, id)).toEqual({ cmdId: id, ok: true, seq: before.seq + 1 });
    expect(rt.debugState().rngCounter).toBeGreaterThan(before.rngCounter);
  });

  it("accepted and rejected retries are idempotent across a restart", async () => {
    const w = makeWorld();
    const { rt, tokens, gameId } = await newGame(w, 2);
    const conns = startGame(rt, tokens);
    const st = stateOf(rt);
    if (st.phase.t === "awaitRoll") w.sched.advance(Math.max(0, st.phase.opensAt - rt.roomNow()));
    const stepId = stateOf(rt).stepId;
    const turn = turnConn(rt, conns);
    const other = conns.find((c) => c !== turn)!;
    const bad = cmd(rt, other, { type: "Roll", stepId }); // not their turn
    const good = cmd(rt, turn, { type: "Roll", stepId });
    expect(ackFor(other, bad)).toMatchObject({ ok: false, error: { code: "NOT_YOUR_TURN" } });
    const okAck = ackFor(turn, good)!;
    expect(okAck).toMatchObject({ ok: true });

    // Same session: the LRU answers, nothing new is journaled.
    const seq = rt.seq;
    cmd(rt, turn, { type: "Roll", stepId }, good);
    cmd(rt, other, { type: "Roll", stepId }, bad);
    expect(rt.seq).toBe(seq);
    expect(ackFor(turn, good)).toEqual(okAck);
    expect(ackFor(other, bad)).toMatchObject({ ok: false, error: { code: "NOT_YOUR_TURN" } });
    // The journal names the actor by playerId.
    expect(w.db.journal.get(gameId)!.find((r) => r.cmdId === good)!.actor).toBe(stateOf(rt).turn.player);

    // Restart: no LRU, the journal and rejected_cmds answer.
    const w2 = restartWorld(w);
    const rt2 = RoomRuntime.restore(w2.deps, gameId);
    const head = rt2.seq;
    const turnSeat = conns.indexOf(turn);
    const q0 = player(rt2, tokens[turnSeat]!);
    const q1 = player(rt2, tokens[1 - turnSeat]!);
    cmd(rt2, q1, { type: "Roll", stepId }, bad);
    cmd(rt2, q0, { type: "Roll", stepId }, good);
    expect(ackFor(q1, bad)).toMatchObject({ ok: false, error: { code: "NOT_YOUR_TURN" } });
    expect(ackFor(q0, good)).toEqual(okAck);
    // Presence and the restore rebase may add rows, but not the dedupe hits.
    expect(w.db.journal.get(gameId)!.filter((r) => r.cmdId === good)).toHaveLength(1);
    expect(w.db.journal.get(gameId)!.slice(head).every((r) => r.cmdId === null)).toBe(true);

    // A cmdId owned by another player is BAD_CMD and is not stored.
    cmd(rt2, q1, { type: "VoteEndGame", yes: true }, good);
    expect(ackFor(q1, good)).toMatchObject({ ok: false, error: { code: "BAD_CMD" } });
    expect(w.db.findRejected(gameId, good)).toBeNull();
  });

  it("transient errors are not stored", async () => {
    const w = makeWorld({ cmdBurst: 5, cmdRatePerSec: 1 });
    const { rt, tokens, gameId } = await newGame(w, 2);
    const [p0, p1] = startGame(rt, tokens);

    w.sched.advance(5_000); // refill the small bucket after the start
    ok(rt, p0!, { type: "HostPause" });
    const paused = cmd(rt, p1!, { type: "VoteEndGame", yes: true });
    expect(ackFor(p1!, paused)).toMatchObject({ ok: false, error: { code: "PAUSED" } });
    w.sched.advance(5_000);
    ok(rt, p0!, { type: "HostResume" });
    cmd(rt, p1!, { type: "VoteEndGame", yes: true }, paused);
    expect(ackFor(p1!, paused)).toMatchObject({ ok: true });

    // Bucket of 5: the 6th in a burst is RATE_LIMITED and the socket stays open.
    w.sched.advance(5_000);
    const ids = Array.from({ length: 6 }, () => cmd(rt, p1!, { type: "SetReady", ready: true }));
    expect(ackFor(p1!, ids[5]!)).toMatchObject({ ok: false, error: { code: "RATE_LIMITED" } });
    expect(p1!.closedWith).toBeNull();
    w.sched.advance(1_000);
    const after = cmd(rt, p1!, { type: "VoteEndGame", yes: false });
    expect(ackFor(p1!, after)).toMatchObject({ ok: true });

    // Bad payload: BAD_CMD with the cmdId echoed.
    rt.message(p1!, "cmd", { cmdId: "bad-cmd-123", cmd: { type: "Nope" } });
    expect(ackFor(p1!, "bad-cmd-123")).toMatchObject({ ok: false, error: { code: "BAD_CMD" } });

    // Draining: RETRY_LATER.
    w.sched.advance(10_000);
    await rt.drain(5);
    const late = cmd(rt, p0!, { type: "EndTurn", stepId: stateOf(rt).stepId });
    expect(ackFor(p0!, late)).toMatchObject({ ok: false, error: { code: "RETRY_LATER" } });
    expect(p0!.of("notice")).toContainEqual({ kind: "restarting", etaSec: 5 });

    for (const id of [paused, ids[5]!, "bad-cmd-123", late]) expect(w.db.findRejected(gameId, id)).toBeNull();
  });

  it("claimSeat maps engine errors (full, locked, started, bad name) and writes the seat with its journal row", async () => {
    const w = makeWorld();
    const { rt, tokens, gameId } = await newGame(w, 11);
    await expect(rt.claimSeat("x".repeat(30))).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const { seat, seatToken } = await rt.claimSeat("twelfth");
    expect(seat).toBe(11);
    expect(rt.seatForToken(seatToken)).toBe(11);
    expect(w.db.seats(gameId).map((s) => s.seat)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(w.db.seats(gameId)[11]!.playerId).toBe(pidAt(rt, 11));
    await expect(rt.claimSeat("thirteenth")).rejects.toMatchObject({ code: "ROOM_FULL" });

    const host = player(rt, tokens[0]!);
    ok(rt, host, { type: "HostKick", player: pidAt(rt, 11) });
    ok(rt, host, { type: "HostLock", locked: true });
    await expect(rt.claimSeat("late")).rejects.toMatchObject({ code: "ROOM_LOCKED" });
    ok(rt, host, { type: "HostLock", locked: false });
    const again = await rt.claimSeat("again");
    expect(again.seat).toBe(11);
    startGame(rt, tokens.concat(again.seatToken));
    await expect(rt.claimSeat("later")).rejects.toMatchObject({ code: "GAME_STARTED" });
  });

  it("lobby kick deletes the seat row with the journal row, tells the socket and closes it with 4102", async () => {
    const w = makeWorld();
    const { rt, tokens, gameId } = await newGame(w, 3);
    const host = player(rt, tokens[0]!);
    const victim = player(rt, tokens[2]!);
    const kicked = pidAt(rt, 2);
    const seq = ok(rt, host, { type: "HostKick", player: kicked });
    expect(w.db.journal.get(gameId)!.at(-1)).toMatchObject({ seq, actor: pidAt(rt, 0) });
    expect(w.db.seats(gameId).map((s) => s.seat)).toEqual([0, 1]);
    expect(victim.of("notice")).toContainEqual({ kind: "kicked" });
    expect(victim.closedWith).toBe(Close.Kicked);
    expect(rt.seatForToken(tokens[2]!)).toBeNull();
    expect(rt.playerIdAt(2)).toBeNull();
    expect(stateOf(rt).players.map((p) => p.id)).not.toContain(kicked);
    // The old token no longer binds.
    const back = player(rt, tokens[2]!);
    expect(back.closedWith).toBe(Close.AuthFailed);
    // The free seat goes to the next join, with a new playerId.
    const next = await rt.claimSeat("newcomer");
    expect(next.seat).toBe(2);
    expect(rt.playerIdAt(2)).not.toBe(kicked);
  });

  it("HostReissueSeat: the new token is only in the host's ack, the old socket closes with 4105, a retry is STALE", async () => {
    const w = makeWorld();
    const { rt, tokens, gameId } = await newGame(w, 2);
    const host = player(rt, tokens[0]!);
    const p1 = player(rt, tokens[1]!);
    const id = cmd(rt, host, { type: "HostReissueSeat", seat: 1 });
    const a = ackFor(host, id)!;
    expect(a).toMatchObject({ ok: true, seatToken: expect.stringMatching(/^[\w-]{22}$/) });
    const token = (a as { seatToken: string }).seatToken;
    expect(p1.closedWith).toBe(Close.AuthFailed);
    expect(rt.seatForToken(tokens[1]!)).toBeNull();
    expect(rt.seatForToken(token)).toBe(1);
    // Never journaled or broadcast.
    expect(JSON.stringify(w.db.journal.get(gameId))).not.toContain(token);
    expect(JSON.stringify(host.of("ev"))).not.toContain(token);
    expect(host.of("ev").at(-1)!.events).toContainEqual({ e: "SeatTokenRotated", seat: 1 });
    // A lost ack cannot be answered again: the host must send a new command.
    cmd(rt, host, { type: "HostReissueSeat", seat: 1 }, id);
    expect(ackFor(host, id)).toEqual({ cmdId: id, ok: false, error: { code: "STALE", msg: "reissue again" } });
    // The new token binds.
    const fresh = player(rt, token);
    expect(fresh.last("welcome")).toMatchObject({ you: { kind: "player", seat: 1, playerId: pidAt(rt, 1) } });
  });

  it("GameEnded reveals seed and salt that match the commitment; the room is finished", async () => {
    const w = makeWorld();
    const { rt, tokens, gameId } = await newGame(w, 2);
    const [p0, p1] = startGame(rt, tokens);
    ok(rt, p0!, { type: "VoteEndGame", yes: true });
    ok(rt, p1!, { type: "VoteEndGame", yes: true });
    const ended = eventsOf(p0!).find((e) => e.e === "GameEnded") as Extract<GameEvent, { e: "GameEnded" }>;
    expect(ended).toMatchObject({ reason: "vote" });
    const room = w.db.getRoom(gameId)!;
    expect(room).toMatchObject({ status: "finished", seedReveal: ended.seedReveal, endedAt: expect.any(Number) });
    expect(room.seedCommitment).toBe(stateOf(rt).seedCommitment);
    expect(verifySeedReveal(room.seedCommitment!, ended.seedReveal)).toBe(true);
    expect(rt.status).toBe("finished");
    // Rolls are not possible any more.
    const id = rollNow(w, rt, [p0!, p1!]);
    expect(ackFor(p0!, id) ?? ackFor(p1!, id)).toMatchObject({ ok: false, error: { code: "ILLEGAL_PHASE" } });
  });
});
