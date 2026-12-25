// Regression tests for the Stage 1 review findings (docs/adr/0003, "Review fixes").
import { Close, Limits, type CmdMsg, type Hello } from "@game/protocol";
import type { Room } from "@colyseus/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ColyseusTransport, LEAVE_TIMEOUT_MS, OFFLINE_RETRY_MS, RECOVER_DELAYS_MS, memoryStorage, randomId, wrapColyseusRoom } from "../src";
import { CODE, FakeBackend, History, TOKEN, channelHub, connected, flush, CMD } from "./fakes";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const cmdIds = (msgs: unknown[]) => (msgs as CmdMsg[]).map((c) => c.cmdId);
const budgetMs = RECOVER_DELAYS_MS.reduce((a, b) => a + b, 0);

describe("review fixes: sync-client", () => {
  it("a snapshot welcome from a lost-future timeline drops old buffered evs", async () => {
    const old = new History();
    for (let i = 0; i < 5; i++) old.next();
    const { t, link } = await connected(old);
    const at = t.seq; // 7
    old.next();
    link.deliver("ev", old.next()); // at+2 buffered, at+1 missing

    // The server DB was restored to an earlier point and the timeline differs.
    const now = new History();
    for (let i = 0; i < 3; i++) now.push([{ e: "ConnectionChanged", player: "p1", connected: i % 2 === 0, at: 0, removeAt: null }]);
    link.drop();
    link.reconnect();
    link.deliver("welcome", now.snapshotWelcome(0));
    expect(t.seq).toBe(now.seq);
    while (now.seq < at + 2) {
      const b = now.push([{ e: "ConnectionChanged", player: "p1", connected: now.seq % 3 === 0, at: 0, removeAt: null }]);
      link.deliver("ev", b);
    }
    expect(t.seq).toBe(at + 2);
    expect(t.localHash()).toBe(now.hash(now.seq, 0));
    await t.close();
  });

  it("4108 (same clientId on another socket) stops like a superseded tab, no rejoin loop", async () => {
    const h = new History();
    const { t, backend, link } = await connected(h);
    link.close(Close.Replaced);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.status).toBe("superseded");
    expect(backend.joinCalls).toBe(1);
    await t.close();
  });

  it("a duplicated tab (same clientId) takes over through the channel and picks a new clientId", async () => {
    const h = new History();
    const bc = channelHub();
    const a = await connected(h, { bc, clientId: "tab-dup-1234" });
    const storage = memoryStorage();
    storage.setClientId("tab-dup-1234"); // copied sessionStorage
    const backend2 = new FakeBackend();
    const p = ColyseusTransport.connect({ api: "", rt: "", code: CODE, seatToken: TOKEN, storage, bc, visibility: false, backend: backend2 });
    await flush();
    expect(a.t.status).toBe("superseded"); // the old tab yielded
    const hello = backend2.last.of("hello")[0] as Hello;
    expect(hello.clientId).not.toBe("tab-dup-1234");
    expect(storage.getClientId()).toBe(hello.clientId);
    backend2.last.deliver("welcome", h.snapshotWelcome(0));
    await (await p).close();
    await a.t.close();
  });

  it("a long outage keeps the transport reconnecting with its outbox; wake() retries at once", async () => {
    const h = new History();
    const giveUp = vi.fn();
    const { t, backend, link } = await connected(h, { onGiveUp: giveUp });
    const c = t.send(CMD);
    backend.failRejoin = new TypeError("fetch failed");
    link.close(4003);
    await vi.advanceTimersByTimeAsync(budgetMs + 3 * OFFLINE_RETRY_MS);
    expect(t.status).toBe("reconnecting");
    expect(t.unacked).toEqual([c.cmdId]);
    expect(giveUp).not.toHaveBeenCalled();
    const rejoins = backend.rejoins.length;

    backend.failRejoin = null;
    t.wake(); // back online
    await flush();
    expect(backend.rejoins.length).toBe(rejoins + 1);
    backend.last.deliver("welcome", h.eventsWelcome(0, h.seq + 1));
    expect(t.status).toBe("live");
    expect(cmdIds(backend.last.of("cmd"))).toEqual([c.cmdId]);
    await t.close();
  });

  it("a send() from a listener during the reconnect welcome goes out behind the older outbox", async () => {
    const h = new History();
    const { t, link } = await connected(h);
    link.drop();
    const x = t.send({ type: "Roll", stepId: 1 });
    let y: string | null = null;
    t.onState(() => {
      if (!y) y = t.send({ type: "EndTurn", stepId: 2 }).cmdId;
    });
    link.reconnect();
    const b = h.next();
    link.deliver("welcome", h.eventsWelcome(0, b.seq));
    expect(cmdIds(link.of("cmd"))).toEqual([x.cmdId, y]);
    await t.close();
  });

  it("a PAUSED command is re-sent when a snapshot shows the game resumed", async () => {
    const h = new History();
    const { t, link } = await connected(h);
    const c = t.send(CMD);
    link.deliver("ack", { cmdId: c.cmdId, ok: false, error: { code: "PAUSED", msg: "" } });
    link.clear();
    t.sync(0);
    link.deliver("welcome", h.snapshotWelcome(0)); // not paused
    expect(cmdIds(link.of("cmd"))).toEqual([c.cmdId]);
    await t.close();
  });

  it("wake() during takeover's handover wait does not open a second socket", async () => {
    const h = new History();
    const { t, backend, link } = await connected(h, { bc: channelHub() });
    link.deliver("notice", { kind: "superseded" });
    link.close(Close.Superseded);
    const tk = t.takeover();
    t.wake();
    await vi.advanceTimersByTimeAsync(Limits.HANDOVER_WAIT_MS + 50);
    expect(backend.joinCalls).toBe(2); // the first join and takeover's, no recover()
    backend.last.deliver("welcome", h.eventsWelcome(0, h.seq + 1));
    await tk;
    expect(t.status).toBe("live");
    await t.close();
  });

  it("link.leave() gives up waiting on a half-open socket and closes it", async () => {
    const close = vi.fn();
    const room = {
      reconnection: {},
      leave: () => new Promise<number>(() => {}), // the close frame never comes
      connection: { close },
    } as unknown as Room;
    const link = wrapColyseusRoom(room);
    let done = false;
    void link.leave().then(() => (done = true));
    await vi.advanceTimersByTimeAsync(LEAVE_TIMEOUT_MS - 1);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(true);
    expect(close).toHaveBeenCalled();
  });

  it("ids work without crypto.randomUUID (plain-http LAN origins)", async () => {
    vi.stubGlobal("crypto", { getRandomValues: (b: Uint8Array) => b.fill(7) });
    expect(randomId()).toMatch(/^[0-9a-f]{32}$/);
    const t = new ColyseusTransport({ api: "", rt: "", code: CODE, seatToken: TOKEN, storage: memoryStorage(), bc: null, visibility: false, backend: new FakeBackend() });
    expect(t.clientId).toMatch(/^[0-9a-f]{32}$/);
  });
});
