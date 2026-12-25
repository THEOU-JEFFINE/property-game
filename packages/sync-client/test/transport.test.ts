import { Limits, type CmdMsg, type Hello } from "@game/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ClockSync,
  ColyseusTransport,
  HashMismatchError,
  NoRoomError,
  OutboxFullError,
  TransportClosedError,
  buildRecoveryLink,
  kvStorage,
  memoryKv,
  memoryStorage,
  parseRecoveryLink,
  stripRecoveryToken,
  StorageKeys,
} from "../src";
import { CODE, FakeBackend, GAME_ID, History, TOKEN, channelHub, connected, flush, CMD } from "./fakes";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
});
afterEach(() => {
  vi.useRealTimers();
});

const seqs = (msgs: unknown[]) => msgs.map((m) => (m as { fromSeq: number }).fromSeq);

describe("sync-client", () => {
  it("connect sends hello with auth and no lastSeq, then applies the snapshot", async () => {
    const h = new History();
    const { t, link, backend } = await connected(h);
    const hello = link.of("hello")[0] as Hello;
    expect(hello).toMatchObject({ protocolVersion: 3, engineVersion: 2, seatToken: TOKEN, clientId: t.clientId });
    expect(hello.lastSeq).toBeUndefined();
    expect(backend.rejoins[0]).toEqual({ seatToken: TOKEN });
    expect(t.status).toBe("live");
    expect(t.seq).toBe(h.seq);
    expect(t.you).toEqual({ kind: "player", seat: 0, playerId: "p0", isHost: true });
    expect(t.localHash()).toBe(h.hash(h.seq, 0));
    await t.close();
  });

  it("ev ordering: drop duplicates, buffer gaps, one sync in flight", async () => {
    const h = new History();
    const { t, link } = await connected(h);
    const start = h.seq;
    const b1 = h.next();
    const b2 = h.next();
    const b3 = h.next();
    const b4 = h.next();
    const applied: number[] = [];
    t.onState((_s, info) => applied.push(info.seq));

    link.deliver("ev", b1);
    link.deliver("ev", b1); // duplicate
    expect(applied).toEqual([start + 1]);

    link.deliver("ev", b3); // gap: b2 missing
    link.deliver("ev", b4);
    expect(applied).toEqual([start + 1]);
    expect(seqs(link.of("sync"))).toEqual([start + 2]); // one sync, not two
    expect(t.status).toBe("syncing");

    // The sync reply was sent after b4 on the same socket, so it brings b2..b4.
    link.deliver("welcome", h.eventsWelcome(0, start + 2, start + 4));
    expect(applied).toEqual([start + 1, start + 2, start + 3, start + 4]);
    expect(t.seq).toBe(b4.seq);
    expect(t.status).toBe("live");
    expect(t.localHash()).toBe(h.hash(h.seq, 0));
    void b2;

    // A lost sync reply is retried after SYNC_TIMEOUT_MS.
    const b6 = (h.next(), h.next());
    link.clear();
    link.deliver("ev", b6);
    expect(seqs(link.of("sync"))).toEqual([b6.seq - 1]);
    await vi.advanceTimersByTimeAsync(Limits.SYNC_TIMEOUT_MS);
    expect(seqs(link.of("sync"))).toEqual([b6.seq - 1, b6.seq - 1]);
    await t.close();
  });

  it("outbox resend after welcome, same cmdIds, paced", async () => {
    const h = new History();
    const { t, link } = await connected(h);
    link.drop();
    expect(t.status).toBe("reconnecting");
    const ids = Array.from({ length: 25 }, () => t.send(CMD).cmdId);
    expect(link.of("cmd")).toHaveLength(0); // nothing sent while down

    link.reconnect();
    const hello = link.of("hello").at(-1) as Hello;
    expect(hello.lastSeq).toBe(h.seq); // same identity: lastSeq allowed
    expect(link.of("cmd")).toHaveLength(0); // not before the welcome

    link.deliver("welcome", h.eventsWelcome(0, h.seq + 1));
    expect(link.of("cmd")).toHaveLength(Limits.RESEND_PER_TICK);
    // An ack while pacing removes the command from the rest of the queue.
    link.deliver("ack", { cmdId: ids[12], ok: true, seq: 99 });
    await vi.advanceTimersByTimeAsync(Limits.RESEND_TICK_MS);
    expect(link.of("cmd")).toHaveLength(20);
    await vi.advanceTimersByTimeAsync(Limits.RESEND_TICK_MS);
    const sent = (link.of("cmd") as CmdMsg[]).map((c) => c.cmdId);
    expect(sent).toEqual(ids.filter((_, i) => i !== 12));

    // A welcome that answers a sync does not re-send the outbox.
    t.sync(h.seq + 1);
    link.deliver("welcome", h.eventsWelcome(0, h.seq + 1));
    await vi.advanceTimersByTimeAsync(Limits.RESEND_TICK_MS * 3);
    expect(link.of("cmd")).toHaveLength(24);
    await t.close();
  });

  it("acks: ok and rule errors remove, duplicates are ignored, transient errors retry", async () => {
    const h = new History();
    const { t, link } = await connected(h);
    const ok = t.send(CMD);
    const stale = t.send({ type: "Roll", stepId: 0 });
    const limited = t.send(CMD);
    const internal = t.send(CMD);
    const paused = t.send(CMD);
    link.clear();

    link.deliver("ack", { cmdId: ok.cmdId, ok: true, seq: 5 });
    link.deliver("ack", { cmdId: ok.cmdId, ok: true, seq: 5 }); // duplicate, ignored
    await expect(ok.ack).resolves.toEqual({ cmdId: ok.cmdId, ok: true, seq: 5 });
    link.deliver("ack", { cmdId: stale.cmdId, ok: false, error: { code: "STALE", msg: "" } });
    await expect(stale.ack).resolves.toMatchObject({ ok: false });

    link.deliver("ack", { cmdId: limited.cmdId, ok: false, error: { code: "RATE_LIMITED", msg: "" } });
    link.deliver("ack", { cmdId: paused.cmdId, ok: false, error: { code: "PAUSED", msg: "" } });
    link.deliver("ack", { cmdId: internal.cmdId, ok: false, error: { code: "INTERNAL", msg: "" } });
    expect(t.unacked).toEqual([limited.cmdId, internal.cmdId, paused.cmdId]);

    await vi.advanceTimersByTimeAsync(1000);
    expect((link.of("cmd") as CmdMsg[]).map((c) => c.cmdId)).toEqual([limited.cmdId]);
    await vi.advanceTimersByTimeAsync(1000);
    expect((link.of("cmd") as CmdMsg[]).map((c) => c.cmdId)).toEqual([limited.cmdId, internal.cmdId]);

    // INTERNAL: re-sent at most 3 times (one done above), then given up.
    for (let i = 0; i < 2; i++) {
      link.deliver("ack", { cmdId: internal.cmdId, ok: false, error: { code: "INTERNAL", msg: "" } });
      await vi.advanceTimersByTimeAsync(2000);
    }
    expect(t.unacked).toContain(internal.cmdId);
    link.deliver("ack", { cmdId: internal.cmdId, ok: false, error: { code: "INTERNAL", msg: "" } });
    expect(t.unacked).not.toContain(internal.cmdId);

    // PAUSED: re-sent after GameResumed.
    link.clear();
    link.deliver("ev", h.push([{ e: "GameResumed", deltaMs: 0 }]));
    expect((link.of("cmd") as CmdMsg[]).map((c) => c.cmdId)).toEqual([paused.cmdId]);
    await t.close();
  });

  it("outbox is capped", async () => {
    const h = new History();
    const { t, link } = await connected(h);
    link.drop();
    for (let i = 0; i < Limits.OUTBOX_CAP; i++) t.send(CMD);
    expect(() => t.send(CMD)).toThrow(OutboxFullError);
    await t.close();
  });

  it("no reconnect on 41xx", async () => {
    const h = new History();
    // notice{superseded} then 4100: status superseded, never rejoins.
    const a = await connected(h);
    const pending = a.t.send(CMD);
    const notices: string[] = [];
    a.t.onNotice((n) => notices.push(n.kind));
    a.link.deliver("notice", { kind: "superseded" });
    expect(a.t.status).toBe("superseded");
    expect(a.link.reconnectDisabled).toBe(true);
    a.link.close(4100);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(a.backend.joinCalls).toBe(1);
    expect(a.t.status).toBe("superseded");
    expect(notices).toEqual(["superseded"]);
    a.t.wake(); // a superseded tab ignores visibility and online events
    expect(a.backend.joinCalls).toBe(1);
    expect(() => a.t.send(CMD)).toThrow(TransportClosedError);
    // Unacked commands fail at once: a later "Play here" must not replay stale moves.
    await expect(pending.ack).rejects.toMatchObject({ name: "TransportClosedError", reason: "superseded" });
    expect(a.t.unacked).toEqual([]);

    // "Play here" takes the seat back with takeover: true and sends nothing old.
    const tk = a.t.takeover();
    await flush();
    const hello = a.backend.last.of("hello")[0] as Hello;
    expect(hello.takeover).toBe(true);
    expect(hello.lastSeq).toBe(h.seq);
    a.backend.last.deliver("welcome", h.eventsWelcome(0, h.seq + 1));
    await tk;
    expect(a.t.status).toBe("live");
    await vi.advanceTimersByTimeAsync(Limits.RESEND_TICK_MS * 2);
    expect(a.backend.last.of("cmd")).toEqual([]);
    await a.t.close();

    // Any other 41xx: closed, no rejoin.
    for (const code of [4101, 4102, 4103, 4104, 4107]) {
      const b = await connected(h);
      b.link.close(code);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(b.backend.joinCalls).toBe(1);
      expect(b.t.status).toBe("closed");
    }
    // A player with a bad token (4105): closed, no retry.
    const c = await connected(h);
    c.link.close(4105);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(c.t.status).toBe("closed");
    expect(c.backend.joinCalls).toBe(1);
  });

  it("4001 rejoins with backoff and keeps lastSeq and the outbox; NoRoomError gives up", async () => {
    const h = new History();
    const giveUp = vi.fn();
    const { t, link, backend } = await connected(h, { onGiveUp: giveUp });
    const cmd = t.send(CMD);
    link.close(4001);
    expect(t.status).toBe("reconnecting");
    await vi.advanceTimersByTimeAsync(250);
    expect(backend.joinCalls).toBe(2);
    const hello = backend.last.of("hello")[0] as Hello;
    expect(hello.lastSeq).toBe(h.seq);
    backend.last.deliver("welcome", h.eventsWelcome(0, h.seq + 1));
    expect(t.status).toBe("live");
    expect((backend.last.of("cmd") as CmdMsg[])[0]?.cmdId).toBe(cmd.cmdId);

    backend.failRejoin = new NoRoomError(CODE);
    backend.last.close(4001);
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.status).toBe("closed");
    expect(giveUp).toHaveBeenCalledWith([cmd.cmdId]);
    await expect(cmd.ack).rejects.toBeInstanceOf(TransportClosedError);
  });

  it("spectator: fetches a ticket, retries once on 4105, cannot send", async () => {
    const h = new History();
    const backend = new FakeBackend(undefined);
    const { t, link } = await connected(h, { seatToken: undefined as unknown as string, spectate: true }, backend);
    expect(backend.spectates).toBe(1);
    expect((link.of("hello")[0] as Hello).spectatorTicket).toMatch(/^ticket-1/);
    expect(t.you).toEqual({ kind: "spectator" });
    expect(() => t.send(CMD)).toThrow();
    link.close(4105);
    await vi.advanceTimersByTimeAsync(250);
    expect(backend.spectates).toBe(2);
    expect((backend.last.of("hello")[0] as Hello).spectatorTicket).toMatch(/^ticket-2/);
    backend.last.deliver("welcome", h.eventsWelcome("spectator", h.seq + 1));
    expect(t.status).toBe("live");
    backend.last.close(4105); // the retry was used
    await vi.advanceTimersByTimeAsync(60_000);
    // a good welcome resets the one retry, so this is allowed once more
    expect(backend.spectates).toBe(3);
    await t.close();
  });

  it("BroadcastChannel handover passes the outbox", async () => {
    const h = new History();
    const bc = channelHub();
    const old = await connected(h, { bc, clientId: "tab-old-1234" });
    old.link.drop(); // offline, so the commands stay unacked
    const c1 = old.t.send(CMD);
    const c2 = old.t.send({ type: "EndTurn", stepId: 0 });

    const backend2 = new FakeBackend();
    const p = ColyseusTransport.connect({
      api: "http://x",
      rt: "ws://x",
      code: CODE,
      seatToken: TOKEN,
      storage: memoryStorage(),
      bc,
      visibility: false,
      backend: backend2,
      clientId: "tab-new-1234",
    });
    await flush();
    // The old tab yielded without a server round trip.
    expect(old.t.status).toBe("superseded");
    expect(old.link.left).toBe(true);
    await expect(c1.ack).rejects.toBeInstanceOf(TransportClosedError);
    expect(old.t.unacked).toEqual([]);
    // The new tab connected well before the 300 ms wait ran out.
    expect(backend2.joinCalls).toBe(1);
    backend2.last.deliver("welcome", h.snapshotWelcome(0));
    const t2 = await p;
    expect((backend2.last.of("cmd") as CmdMsg[]).map((c) => c.cmdId)).toEqual([c1.cmdId, c2.cmdId]);
    expect(t2.unacked).toEqual([c1.cmdId, c2.cmdId]);

    // The old tab does not wake up again.
    old.t.wake();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(old.backend.joinCalls).toBe(1);
    await t2.close();
    await old.t.close();
  });

  it("handover without a second tab waits HANDOVER_WAIT_MS, and no BroadcastChannel means no wait", async () => {
    const h = new History();
    const backend = new FakeBackend();
    const p = ColyseusTransport.connect({ api: "", rt: "", code: CODE, seatToken: TOKEN, storage: memoryStorage(), bc: channelHub(), visibility: false, backend });
    await flush();
    expect(backend.joinCalls).toBe(0);
    await vi.advanceTimersByTimeAsync(Limits.HANDOVER_WAIT_MS);
    expect(backend.joinCalls).toBe(1);
    backend.last.deliver("welcome", h.snapshotWelcome(0));
    await (await p).close();
  });

  it("clock offset uses the min-RTT sample", async () => {
    const c = new ClockSync();
    c.add(1000, 5000, 1100); // rtt 100, offset 3950
    c.add(2000, 6020, 2040); // rtt 40, offset 4000
    c.add(3000, 7000, 3200); // rtt 200
    expect(c.rtt).toBe(40);
    expect(c.offset).toBe(4000);
    // Only the last CLOCK_SAMPLES count: the best sample ages out.
    for (let i = 0; i < Limits.CLOCK_SAMPLES; i++) c.add(10_000 + i, 20_000, 10_000 + i + 60);
    expect(c.size).toBe(Limits.CLOCK_SAMPLES);
    expect(c.rtt).toBe(60);
    expect(c.offset).toBe(20_000 - (10_000 + 30));

    // Through the transport: the hello/welcome round trip is the first sample, pongs add more.
    const h = new History();
    const backend = new FakeBackend();
    const p = ColyseusTransport.connect({ api: "", rt: "", code: CODE, seatToken: TOKEN, storage: memoryStorage(), bc: null, visibility: false, backend });
    await flush();
    await vi.advanceTimersByTimeAsync(50); // rtt 50
    backend.last.deliver("welcome", { ...h.snapshotWelcome(0), serverNow: Date.now() - 25 + 7000 });
    const t = await p;
    expect(t.clockOffset).toBe(7000);
    const link = backend.last;
    link.clear();
    await vi.advanceTimersByTimeAsync(Limits.PING_INTERVAL_MS);
    const ping = link.of("ping")[0] as { t0: number };
    expect(ping.t0).toBe(Date.now());
    await vi.advanceTimersByTimeAsync(10); // rtt 10: better than the welcome sample
    link.deliver("pong", { t0: ping.t0, serverNow: ping.t0 + 5 + 7100 });
    expect(t.clockOffset).toBe(7100);
    expect(t.serverNow()).toBe(Date.now() + 7100);
    await t.close();
  });

  it("hash mismatch triggers sync 0 and onError in strict mode", async () => {
    const h = new History();
    const { t, link } = await connected(h, { strictHash: true });
    const errors: Error[] = [];
    t.onError((e) => errors.push(e));
    const b = h.next();
    link.deliver("ev", { ...b, hash: "0000000000000000" });
    expect(t.hashMismatches).toBe(1);
    expect(errors[0]).toBeInstanceOf(HashMismatchError);
    expect(seqs(link.of("sync"))).toEqual([0]);
    link.deliver("welcome", h.snapshotWelcome(0));
    expect(t.status).toBe("live");
    expect(t.localHash()).toBe(h.hash(h.seq, 0));

    // A correct checkpoint hash is quiet.
    const b2 = h.next();
    link.deliver("ev", { ...b2, hash: h.hash(b2.seq, 0) });
    expect(t.hashMismatches).toBe(1);
    await t.close();
  });

  it("a gap followed by a mismatch queues a snapshot sync behind the one in flight", async () => {
    const h = new History();
    const { t, link } = await connected(h, { strictHash: true });
    t.onError(() => undefined);
    const b1 = h.next();
    const b2 = h.next();
    link.deliver("ev", b2); // gap
    expect(seqs(link.of("sync"))).toEqual([b1.seq]);
    t.sync(0);
    expect(seqs(link.of("sync"))).toEqual([b1.seq]);
    link.deliver("welcome", h.eventsWelcome(0, b1.seq, b1.seq));
    expect(seqs(link.of("sync"))).toEqual([b1.seq, 0]);
    await t.close();
  });

  it("wake asks for a sync and a ping", async () => {
    const h = new History();
    const { t, link } = await connected(h);
    link.clear();
    t.wake();
    expect(seqs(link.of("sync"))).toEqual([h.seq + 1]);
    expect(link.of("ping")).toHaveLength(1);
    await t.close();
  });

  it("stores the seat token and reuses it for the same code", async () => {
    const h = new History();
    const local = memoryKv();
    const storage = kvStorage(local, memoryKv());
    const a = await connected(h, { storage });
    expect(local.map.get(StorageKeys.seat(GAME_ID))).toBe(TOKEN);
    expect(local.map.get(StorageKeys.code(CODE))).toBe(GAME_ID);
    await a.t.close();
    const b = await connected(h, { storage, seatToken: undefined as unknown as string });
    expect((b.link.of("hello")[0] as Hello).seatToken).toBe(TOKEN);
    expect(b.backend.rejoins[0]).toEqual({ seatToken: TOKEN, gameId: GAME_ID });
    await b.t.close();
  });

  it("a host who reissues their own seat keeps the new token for rejoin and reload", async () => {
    const h = new History();
    const local = memoryKv();
    const storage = kvStorage(local, memoryKv());
    const { t, link } = await connected(h, { storage });
    const NEW = "BBBBBBBBBBBBBBBBBBBBBB";
    const other = t.send({ type: "HostReissueSeat", seat: 1 });
    link.deliver("ack", { cmdId: other.cmdId, ok: true, seq: 5, seatToken: "CCCCCCCCCCCCCCCCCCCCCC" });
    await other.ack;
    // Another seat's token is only shown, never adopted.
    expect(local.map.get(StorageKeys.seat(GAME_ID))).toBe(TOKEN);
    const own = t.send({ type: "HostReissueSeat", seat: 0 });
    link.deliver("ack", { cmdId: own.cmdId, ok: true, seq: 6, seatToken: NEW });
    await own.ack;
    expect(local.map.get(StorageKeys.seat(GAME_ID))).toBe(NEW);
    await t.close();
    const b = await connected(h, { storage, seatToken: undefined as unknown as string });
    expect((b.link.of("hello")[0] as Hello).seatToken).toBe(NEW);
    expect(b.backend.rejoins[0]).toMatchObject({ seatToken: NEW });
    await b.t.close();
  });

  it("subscribe and getSnapshot work for useSyncExternalStore", async () => {
    const h = new History();
    const { t, link } = await connected(h);
    const before = t.getSnapshot();
    const calls = vi.fn();
    const off = t.subscribe(calls);
    link.deliver("ev", h.next());
    expect(calls).toHaveBeenCalled();
    expect(t.getSnapshot()).not.toBe(before);
    expect(t.getSnapshot().seq).toBe(h.seq);
    off();
    await t.close();
  });
});

describe("recovery link", () => {
  it("builds and parses /r/CODE#k=<token>", () => {
    const link = buildRecoveryLink("https://play.example.com/", "ABCDEF", TOKEN);
    expect(link).toBe(`https://play.example.com/r/ABCDEF#k=${TOKEN}`);
    expect(parseRecoveryLink(link)).toEqual({ code: "ABCDEF", seatToken: TOKEN });
    expect(parseRecoveryLink(`/r/abcdef#k=${TOKEN}`)).toEqual({ code: "ABCDEF", seatToken: TOKEN });
    expect(stripRecoveryToken(link)).toBe("https://play.example.com/r/ABCDEF");
  });

  it("rejects bad codes and tokens", () => {
    expect(parseRecoveryLink("https://x/r/ABCDEF")).toBeNull();
    expect(parseRecoveryLink("https://x/r/ABCDEF#k=short")).toBeNull();
    expect(parseRecoveryLink(`https://x/r/ABCDE0#k=${TOKEN}`)).toBeNull(); // 0 not in the alphabet
    expect(parseRecoveryLink(`https://x/room/ABCDEF#k=${TOKEN}`)).toBeNull();
    expect(parseRecoveryLink("::::")).toBeNull();
  });
});
