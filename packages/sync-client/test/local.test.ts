import { createTestRng, legalActions, projectFor, stateHash, type Command, type GameEvent } from "@game/engine";
import type { AckMsg, NoticeMsg } from "@game/protocol";
import { describe, expect, it } from "vitest";
import { LocalTransport, type GameTransport } from "../src";
// The engine's own test board and rules (sync-client may not import @game/content).
import { testContent } from "../../engine/test/fixtures/rules";

const T0 = 1_800_000_000_000;

function table(names = ["Ada", "Bo", "Cy"], seed = 11) {
  let now = T0;
  const local = LocalTransport.create({ content: testContent(), names, rulesChoice: { preset: "test" }, seed, now: () => now, autoTimers: false });
  const views = local.players.map((p) => local.seat(p));
  const spec = local.spectator();
  return {
    local,
    views,
    spec,
    advance(ms: number) {
      now += ms;
      local.fireDue();
    },
    get now() {
      return now;
    },
  };
}

async function ok(v: GameTransport, cmd: Command): Promise<AckMsg> {
  const a = await v.send(cmd).ack;
  if (!a.ok) throw new Error(`${cmd.type}: ${a.error.code} ${a.error.msg}`);
  return a;
}

async function start(t: ReturnType<typeof table>) {
  for (const v of t.views.slice(1)) await ok(v, { type: "SetReady", ready: true });
  await ok(t.views[0]!, { type: "HostStart" });
}

/** Seeded random legal play over every seat; idle time jumps 1 s and fires due deadlines. */
async function playRandom(t: ReturnType<typeof table>, seed: number, steps: number) {
  const rng = createTestRng(seed);
  const skip = new Set(["HostPause", "HostResume", "HostKick", "HostLock", "HostReissueSeat", "HostTransfer", "HostSetRules", "DeclareBankruptcy", "VoteEndGame"]);
  let accepted = 0;
  for (let i = 0; i < steps; i++) {
    const choices = t.local.players
      .map((p, seat) => ({ seat, cmds: legalActions(t.local.fullState, p, t.now).filter((c) => !skip.has(c.type)) }))
      .filter((c) => c.cmds.length > 0);
    if (choices.length === 0) {
      t.advance(1_000);
      continue;
    }
    const pick = choices[rng.int(choices.length)]!;
    const a = await t.views[pick.seat]!.send(pick.cmds[rng.int(pick.cmds.length)]!).ack;
    if (a.ok) accepted++;
  }
  return accepted;
}

describe("LocalTransport", () => {
  it("seats every name, connected, with a GameTransport per seat", () => {
    const t = table();
    expect(t.local.players).toHaveLength(3);
    expect(t.local.fullState.players.map((p) => [p.name, p.conn.connected])).toEqual([
      ["Ada", true],
      ["Bo", true],
      ["Cy", true],
    ]);
    expect(t.views.map((v) => v.you)).toEqual(t.local.players.map((playerId, seat) => ({ kind: "player", seat, playerId, isHost: seat === 0 })));
    expect(t.spec.you).toEqual({ kind: "spectator" });
    expect(t.views[0]!.status).toBe("live");
    expect(t.local.fullState.seedCommitment).toBe("local");
    expect(() => t.spec.send({ type: "SetReady", ready: true })).toThrow(/spectators/);
  });

  it("random play: every view folds its own events to the server projection", async () => {
    const t = table(["Ada", "Bo", "Cy", "Di"]);
    const errors: Error[] = [];
    for (const v of [...t.views, t.spec]) v.onError((e) => errors.push(e));
    await start(t);
    expect(t.local.fullState.phase.t).toBe("awaitRoll");
    const accepted = await playRandom(t, 5, 300);
    expect(accepted).toBeGreaterThan(100);
    t.local.players.forEach((p, seat) => {
      expect(stateHash(projectFor(t.views[seat]!.state!, p))).toBe(stateHash(projectFor(t.local.fullState, p)));
      expect(t.views[seat]!.seq).toBe(t.local.seq);
    });
    expect(stateHash(t.spec.state!)).toBe(stateHash(projectFor(t.local.fullState, "spectator")));
    expect(errors).toEqual([]);
  });

  it("is deterministic for a seed", async () => {
    const run = async () => {
      const t = table(["Ada", "Bo", "Cy"], 99);
      await start(t);
      await playRandom(t, 3, 120);
      return t.local.log.map((e) => e.events.map((x) => x.e).join(","));
    };
    const a = await run();
    expect(a.length).toBeGreaterThan(20);
    expect(await run()).toEqual(a);
  });

  it("acks after the state change; rule errors come back as acks", async () => {
    const t = table();
    const order: string[] = [];
    t.views[1]!.onState(() => order.push("state"));
    const { ack } = t.views[1]!.send({ type: "SetReady", ready: true });
    void ack.then(() => order.push("ack"));
    const a = await ack;
    expect(a).toMatchObject({ ok: true, seq: t.local.seq });
    expect(order).toEqual(["state", "ack"]);
    expect(await t.views[1]!.send({ type: "Roll", stepId: 0 }).ack).toMatchObject({ ok: false, error: { code: "ILLEGAL_PHASE" } });
  });

  it("deadlines fire through Timeout when due", async () => {
    const t = table(["Ada", "Bo"]);
    await start(t);
    const s = t.local.fullState;
    const due = s.turn.deadlineAt!;
    const seen: GameEvent[] = [];
    t.spec.onState((_s, info) => seen.push(...(info.events ?? [])));
    t.advance(due - t.now - 1);
    expect(seen.some((e) => e.e === "AutoAction")).toBe(false);
    t.advance(1);
    expect(seen.find((e) => e.e === "AutoAction")).toMatchObject({ player: s.turn.player, afkStrikes: 1 });
  });

  it("holds a command sent while paused until the game resumes", async () => {
    const t = table();
    await start(t);
    await ok(t.views[0]!, { type: "HostPause" });
    const { ack } = t.views[1]!.send({ type: "VoteEndGame", yes: true });
    let done = false;
    void ack.then(() => (done = true));
    await new Promise((r) => setTimeout(r, 10));
    expect(done).toBe(false);
    await ok(t.views[0]!, { type: "HostResume" });
    expect(await ack).toMatchObject({ ok: true });
    expect(t.local.fullState.endVote?.yes).toEqual([t.local.players[1]]);
  });

  it("a lobby kick sends the kicked notice and frees the seat", async () => {
    const t = table();
    const notices: NoticeMsg[] = [];
    t.views[2]!.onNotice((n) => notices.push(n));
    const gone = t.local.players[2]!;
    await ok(t.views[0]!, { type: "HostKick", player: gone });
    expect(notices).toEqual([{ kind: "kicked" }]);
    expect(t.local.players).not.toContain(gone);
    const again = t.local.addPlayer("Dee");
    expect(t.local.players).toContain(again);
  });

  it("closing ends every view; later sends throw", async () => {
    const t = table();
    t.local.close();
    expect(t.views.every((v) => v.status === "closed")).toBe(true);
    expect(() => t.views[0]!.send({ type: "SetReady", ready: false })).toThrow();
  });
});

describe("LocalTransport save and restore (hot-seat reload)", () => {
  it("carries on after a reload: same state, deadlines shifted by the time away, play continues", async () => {
    const t = table(["Ada", "Bo", "Cy", "Di"], 5);
    await start(t);
    await playRandom(t, 3, 60);
    const saved = JSON.parse(JSON.stringify(t.local.save())) as unknown;
    const before = t.local.fullState;
    const turnDeadline = before.turn.deadlineAt;
    t.local.close();

    const later = t.now + 10 * 60_000;
    const back = LocalTransport.restore({ content: testContent(), now: () => later, autoTimers: false }, saved as never);
    expect(back.seq).toBeGreaterThan(t.local.seq - 1);
    expect(back.seed).toBe(5);
    const s = back.fullState;
    // Nothing timed out for the reload: only TimersRebased was added.
    expect(back.log.flatMap((e) => e.events.map((x) => x.e))).toEqual(["TimersRebased"]);
    expect(s.players.map((p) => [p.id, p.cash, p.position])).toEqual(before.players.map((p) => [p.id, p.cash, p.position]));
    if (turnDeadline !== null) expect(s.turn.deadlineAt).toBe(turnDeadline + 10 * 60_000);
    expect(back.fireDue()).toBe(0);

    // Seats work again, and their views agree with the server view.
    const views = back.players.map((p) => back.seat(p));
    const turnSeat = s.players.findIndex((p) => p.id === s.turn.player);
    const cmds = legalActions(s, s.turn.player!, later);
    if (cmds.length > 0) await ok(views[turnSeat]!, cmds[0]!);
    for (const [i, v] of views.entries()) expect(stateHash(projectFor(v.state!, back.players[i]!))).toBe(stateHash(projectFor(back.fullState, back.players[i]!)));
  });

  it("refuses something that is not a save", () => {
    expect(() => LocalTransport.restore({ content: testContent() }, { v: 2 } as never)).toThrow(/not a hot-seat save/);
  });
});
