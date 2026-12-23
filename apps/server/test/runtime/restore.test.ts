import { Limits } from "@game/protocol";
import { describe, expect, it } from "vitest";
import { RoomRuntime } from "../../src/runtime/RoomRuntime";
import { ackFor, cmd, eventsOf, makeWorld, newGame, player, restartWorld, startGame, type World } from "./world";

/** Plays a few turns with rolls, draws and a trade. */
async function playSome(w: World) {
  const g = await newGame(w, 3, { turnMs: 60_000 });
  const conns = startGame(g.rt, g.tokens);
  for (let turn = 0; turn < 4; turn++) {
    const s = g.rt.debugState().state;
    const me = conns[s.activeSeat]!;
    cmd(g.rt, me, { type: "Roll", stepId: s.stepId });
    cmd(g.rt, me, { type: "Draw" });
    w.sched.advance(1_000);
    cmd(g.rt, me, { type: "EndTurn", stepId: g.rt.debugState().state.stepId });
  }
  cmd(g.rt, conns[1]!, { type: "ProposeTrade", to: 2, offer: 1, ask: 0 });
  cmd(g.rt, conns[0]!, { type: "Draw" });
  return { ...g, conns };
}

describe("RoomRuntime restore", () => {
  for (const variant of ["snapshot", "no snapshot", "corrupt snapshot"] as const) {
    it(`restore equals the pre-crash state (${variant})`, async () => {
      const w = makeWorld();
      const { rt, gameId } = await playSome(w);
      expect(w.db.snapshots.get(gameId)!.length).toBeGreaterThan(0); // TurnEnded snapshots
      if (variant === "no snapshot") w.db.snapshots.delete(gameId);
      if (variant === "corrupt snapshot") w.db.snapshots.get(gameId)!.at(-1)!.publicHash = "0000000000000000";
      const before = rt.debugState();

      // Crash (no dispose), then a new process on the same DB.
      const w2 = restartWorld(w);
      const rt2 = RoomRuntime.restore(w2.deps, gameId);
      const after = rt2.debugState();
      const rebase = after.seq - before.seq;
      expect(rebase).toBe(1); // the RebaseTimers row
      const delta = (w.db.journal.get(gameId)!.at(-1)!.eventsJson.match(/"deltaMs":(\d+)/) ?? [])[1];
      expect(after.state).toEqual({ ...before.state, timer: { ...before.state.timer!, dueAt: before.state.timer!.dueAt + Number(delta) } });
      expect(after.secret).toEqual(before.secret);
      expect(after.rngCounter).toBe(before.rngCounter);
    });
  }

  it("restore rebases timers by downtime + 15 s", async () => {
    const w = makeWorld();
    const { rt, tokens, gameId } = await newGame(w, 2, { turnMs: 30_000 });
    startGame(rt, tokens);
    const due = rt.debugState().state.timer!.dueAt;
    w.sched.advance(10_000); // quiet, then the crash (heartbeats at 5 s and 10 s)
    const crashedAt = rt.roomNow();
    expect(w.db.getRoom(gameId)!.updatedAt).toBe(crashedAt);
    w.clock.monoNow += 50_000; // 50 s of downtime
    w.clock.wallNow += 50_000;

    const w2 = restartWorld(w);
    const rt2 = RoomRuntime.restore(w2.deps, gameId);
    const now = rt2.roomNow();
    // Downtime is measured from the last heartbeat, not the last event: 50 s, not 60 s.
    const deltaMs = 50_000 + Limits.REBASE_GRACE_MS;
    expect(now - crashedAt).toBe(50_000);
    const row = w.db.journal.get(gameId)!.at(-1)!;
    expect(row.actor).toBe("system");
    expect(JSON.parse(row.cmdJson)).toEqual({ type: "RebaseTimers", deltaMs });
    expect(JSON.parse(row.eventsJson)).toEqual([{ e: "TimersRebased", deltaMs }]);
    const newDue = rt2.debugState().state.timer!.dueAt;
    expect(newDue).toBe(due + deltaMs);
    expect(newDue - now).toBe(20_000 + Limits.REBASE_GRACE_MS); // the 20 s that were left, plus 15 s

    // The timer that fell due during the downtime does not fire at once.
    const p = player(rt2, tokens[0]!);
    player(rt2, tokens[1]!);
    const seq = rt2.seq;
    w2.sched.advance(newDue - now - 1);
    expect(rt2.seq).toBe(seq);
    w2.sched.advance(1);
    expect(eventsOf(p).map((e) => e.e)).toContain("TurnEnded");
  });

  it("restore keeps seats connected for the restore grace, then disconnects the missing ones", async () => {
    const w = makeWorld();
    const { rt, tokens, gameId } = await newGame(w, 2, { turnMs: 600_000 });
    startGame(rt, tokens);
    const w2 = restartWorld(w);
    const rt2 = RoomRuntime.restore(w2.deps, gameId);
    const p0 = player(rt2, tokens[0]!);
    w2.sched.advance(Limits.RESTORE_GRACE_MS - 1);
    expect(rt2.debugState().state.seats.map((s) => s.connected)).toEqual([true, true]);
    w2.sched.advance(1);
    expect(rt2.debugState().state.seats.map((s) => s.connected)).toEqual([true, false]);
    expect(eventsOf(p0).at(-1)).toEqual({ e: "ConnectionChanged", seat: 1, connected: false });
  });

  it("a journal gap fails the restore", async () => {
    const w = makeWorld();
    const { rt, tokens, gameId } = await newGame(w, 2);
    const [p0] = startGame(rt, tokens);
    const id = cmd(rt, p0!, { type: "Draw" });
    expect(ackFor(p0!, id)!.ok).toBe(true);
    w.db.snapshots.delete(gameId);
    const rows = w.db.journal.get(gameId)!;
    rows.splice(2, 1);
    expect(() => RoomRuntime.restore(restartWorld(w).deps, gameId)).toThrow(/gap/);
  });
});
