import { ENGINE_VERSION, projectFor, type GameEvent, type GameState } from "@game/engine";
import { Close, Limits, PROTOCOL_VERSION } from "@game/protocol";
import { describe, expect, it } from "vitest";
import { RecordingConn } from "../../src/runtime/fakes";
import { ackFor, cmd, evNames, makeWorld, newGame, pidAt, player, spectator, startGame } from "./world";

describe("RoomRuntime sessions", () => {
  it("supersede rules: new clientId wins, superseded clientId refused, takeover allowed", async () => {
    const w = makeWorld();
    const { rt, tokens } = await newGame(w, 2);
    const [, other] = startGame(rt, tokens);
    const a = player(rt, tokens[0]!, { clientId: "tab-a-xxxx" });
    const presence = () => evNames(other!).filter((e) => e === "ConnectionChanged").length;
    const p0 = presence();

    const b = player(rt, tokens[0]!, { clientId: "tab-b-xxxx" });
    expect(a.of("notice")).toEqual([{ kind: "superseded" }]);
    expect(a.closedWith).toBe(Close.Superseded);
    expect(b.last("welcome")?.you).toEqual({ kind: "player", seat: 0, playerId: pidAt(rt, 0), isHost: true });
    expect(presence()).toBe(p0); // the binding moved without a presence change

    // The old tab auto-rejoins: refused.
    const a2 = player(rt, tokens[0]!, { clientId: "tab-a-xxxx" });
    expect(a2.of("welcome")).toEqual([]);
    expect(a2.closedWith).toBe(Close.Superseded);
    expect(b.closedWith).toBeNull();

    // "Play here" in tab a: takeover wins, tab b is superseded.
    const a3 = player(rt, tokens[0]!, { clientId: "tab-a-xxxx", takeover: true });
    expect(a3.of("welcome")).toHaveLength(1);
    expect(b.closedWith).toBe(Close.Superseded);
    const b2 = player(rt, tokens[0]!, { clientId: "tab-b-xxxx" });
    expect(b2.closedWith).toBe(Close.Superseded);

    // The same tab on a new socket replaces its old socket quietly.
    const a4 = player(rt, tokens[0]!, { clientId: "tab-a-xxxx" });
    expect(a3.closedWith).toBe(Close.Replaced);
    expect(a3.of("notice")).toEqual([]);
    expect(a4.of("welcome")).toHaveLength(1);
    const id = cmd(rt, a4, { type: "VoteEndGame", yes: true });
    expect(ackFor(a4, id)).toMatchObject({ ok: true });
    expect(presence()).toBe(p0);
  });

  it("protocol mismatch gets a notice and 4101; bad hello 4104; bad token 4105", async () => {
    const w = makeWorld();
    const { rt } = await newGame(w, 1);
    const c1 = new RecordingConn("x1");
    rt.open(c1);
    rt.message(c1, "hello", { protocolVersion: 99, engineVersion: ENGINE_VERSION, clientId: "whatever-1" });
    expect(c1.of("notice")).toEqual([{ kind: "protocolMismatch", serverProtocol: PROTOCOL_VERSION, serverEngine: ENGINE_VERSION }]);
    expect(c1.closedWith).toBe(Close.ProtocolMismatch);

    const c2 = new RecordingConn("x2");
    rt.open(c2);
    rt.message(c2, "hello", { protocolVersion: PROTOCOL_VERSION, engineVersion: ENGINE_VERSION, clientId: "whatever-2" });
    expect(c2.closedWith).toBe(Close.PolicyViolation);

    const c3 = player(rt, "AAAAAAAAAAAAAAAAAAAAAA");
    expect(c3.closedWith).toBe(Close.AuthFailed);
    const c4 = spectator(rt);
    expect(c4.closedWith).toBeNull();
    const c5 = new RecordingConn("x5");
    rt.open(c5);
    rt.message(c5, "hello", { protocolVersion: PROTOCOL_VERSION, engineVersion: ENGINE_VERSION, clientId: "whatever-5", spectatorTicket: rt.issueTicket().slice(0, -2) + "xx" });
    expect(c5.closedWith).toBe(Close.AuthFailed);
  });

  it("no hello within 5 s closes with 4106; messages before hello close with 4104; ping works unbound", async () => {
    const w = makeWorld();
    const { rt } = await newGame(w, 1);
    const idle = new RecordingConn("idle");
    rt.open(idle);
    rt.message(idle, "ping", { t0: 123 });
    expect(idle.last("pong")).toEqual({ t0: 123, serverNow: rt.roomNow() });
    w.sched.advance(Limits.HELLO_TIMEOUT_MS - 1);
    expect(idle.closedWith).toBeNull();
    w.sched.advance(1);
    expect(idle.closedWith).toBe(Close.HelloTimeout);

    const early = new RecordingConn("early");
    rt.open(early);
    rt.message(early, "sync", { fromSeq: 0 });
    expect(early.closedWith).toBe(Close.PolicyViolation);
  });

  it("spectator cmd closes the socket with 4104; spectator cap closes with 4107", async () => {
    const w = makeWorld({ maxSpectators: 2 });
    const { rt, gameId } = await newGame(w, 1);
    const s1 = spectator(rt);
    spectator(rt);
    const s3 = spectator(rt);
    expect(s3.closedWith).toBe(Close.RoomFull);
    const seq = rt.seq;
    rt.message(s1, "cmd", { cmdId: "spectator-cmd-1", cmd: { type: "SetReady", ready: true } });
    expect(s1.closedWith).toBe(Close.PolicyViolation);
    expect(s1.of("ack")).toEqual([]);
    expect(rt.seq).toBe(seq);
    expect(w.db.findRejected(gameId, "spectator-cmd-1")).toBeNull();
    expect(rt.spectatorCount()).toBe(1);
  });

  it("catch-up: ring, journal, and snapshot over 500", async () => {
    const w = makeWorld({ cmdBurst: 1e9, ringSize: 100 });
    const { rt, tokens } = await newGame(w, 2);
    const [p0] = startGame(rt, tokens);
    const states = new Map<number, GameState>();
    for (let i = 0; i < 320; i++) {
      cmd(rt, p0!, { type: i % 2 === 0 ? "HostPause" : "HostResume" });
      states.set(rt.seq, projectFor(rt.debugState().state, pidAt(rt, 1)));
    }
    const head = rt.seq;
    expect(head).toBeGreaterThan(320);
    const welcomeFor = (lastSeq: number | undefined) => player(rt, tokens[1]!, lastSeq === undefined ? {} : { lastSeq }).last("welcome")!;

    // Inside the ring.
    const ring = welcomeFor(head - 50);
    expect(ring.events!.map((b) => b.seq)).toEqual(Array.from({ length: 50 }, (_, i) => head - 49 + i));
    expect(ring.hash).toBe(rt.viewerHash(pidAt(rt, 1)));
    // Older than the ring: from the journal, same shape (cause kept).
    const old = welcomeFor(head - 300);
    expect(old.events!.map((b) => b.seq)).toEqual(Array.from({ length: 300 }, (_, i) => head - 299 + i));
    expect(old.events![0]!.cause).toMatchObject({ by: 0 });
    // Folding the batches onto the old state reaches the head hash.
    const { fold, stateHash } = await import("@game/engine");
    const rebuilt = old.events!.reduce((s, b) => fold(s, b.events as GameEvent[]), states.get(head - 300)!);
    expect(stateHash(projectFor(rebuilt, pidAt(rt, 1)))).toBe(old.hash);
    // Up to date: empty batch list.
    expect(welcomeFor(head).events).toEqual([]);
    // Snapshots: no lastSeq, a future lastSeq, and lastSeq 0.
    for (const ls of [undefined, 0, head + 5]) {
      const wv = welcomeFor(ls);
      expect(wv.snapshot).toEqual(projectFor(rt.debugState().state, pidAt(rt, 1)));
      expect(wv.events).toBeUndefined();
    }

    // More than 500 behind: snapshot.
    for (let i = 0; i < 300; i++) cmd(rt, p0!, { type: i % 2 === 0 ? "HostPause" : "HostResume" });
    expect(welcomeFor(rt.seq - Limits.SNAPSHOT_THRESHOLD - 1).snapshot).toBeDefined();
    expect(welcomeFor(rt.seq - Limits.SNAPSHOT_THRESHOLD).events).toHaveLength(Limits.SNAPSHOT_THRESHOLD);

    // sync: fromSeq 0 is a snapshot; requests inside 250 ms are merged into one answer.
    const c = player(rt, tokens[1]!, { lastSeq: rt.seq });
    c.clear();
    rt.message(c, "sync", { fromSeq: 0 });
    expect(c.last("welcome")!.snapshot).toBeDefined();
    rt.message(c, "sync", { fromSeq: rt.seq - 3 });
    rt.message(c, "sync", { fromSeq: rt.seq - 5 });
    expect(c.of("welcome")).toHaveLength(1);
    w.sched.advance(Limits.SYNC_MIN_INTERVAL_MS);
    expect(c.of("welcome")).toHaveLength(2);
    expect(c.last("welcome")!.events!.map((b) => b.seq)[0]).toBe(rt.seq - 5);
  });
});
