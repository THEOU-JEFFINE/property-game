import { matchMaker } from "@colyseus/core";
import { Client } from "@colyseus/sdk";
import { Msg, SYNC_PAGE_SIZE, type Batch } from "@game/protocol";
import { ColyseusTransport, NoRoomError } from "@game/sync-client";
import { createRoom, waitFor, wrapRoom } from "@game/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { boot, cutSocket, tempDataDir } from "./harness";

type Booted = Awaited<ReturnType<typeof boot>>;
let srv: Booted | null = null;
const open: ColyseusTransport[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((t) => t.close().catch(() => {})));
  await srv?.stop();
  srv = null;
});

async function connect(s: Booted, code: string, nickname = "t") {
  const t = await ColyseusTransport.join({ api: s.http, rt: s.ws, code, nickname });
  open.push(t);
  const seen: Batch[] = [];
  t.onBatch((b) => seen.push(b));
  return { t, seen };
}
const texts = (bs: Batch[]) => bs.map((b) => b.events[0]?.text);

describe("ColyseusTransport against the real server", () => {
  it("a fresh join catches up across several sync pages with no live traffic", async () => {
    srv = await boot(tempDataDir());
    const code = "CATCH2";
    srv.journal.createRoom(code, Date.now());
    const total = SYNC_PAGE_SIZE * 3 + 50;
    for (let i = 1; i <= total; i++) {
      srv.journal.append(code, i, `seed-${i}-xxxxxxx`, "seed", [{ e: "Echoed", by: "seed", text: `m${i}` }], i);
    }
    // The room is not loaded: join → POST rejoin recreates it from the journal.
    const { t, seen } = await connect(srv, code);
    await waitFor(() => t.status === "live", 10_000, "live");
    expect(t.lastSeq).toBe(total);
    expect(seen.map((b) => b.seq)).toEqual(Array.from({ length: total }, (_, i) => i + 1));
  });

  it("a command sent while disconnected is delivered exactly once after the reconnect", async () => {
    srv = await boot(tempDataDir());
    const code = await createRoom(srv.http);
    const { t, seen } = await connect(srv, code);
    await waitFor(() => t.status === "live");
    t.send({ kind: "echo", text: "before" });
    await waitFor(() => t.lastSeq === 1);

    const session = (t as unknown as { room: { sessionId: string } }).room.sessionId;
    cutSocket(code, session);
    await waitFor(() => t.status === "reconnecting", 3000, "reconnecting");
    t.send({ kind: "echo", text: "offline" }); // waits in the outbox
    await waitFor(() => t.status === "live" && t.lastSeq === 2, 10_000, "delivered after reconnect");
    await new Promise((r) => setTimeout(r, 300));
    expect(texts(seen)).toEqual(["before", "offline"]);
    expect(t.unacked).toEqual([]);
    expect(srv.journal.lastSeq(code)).toBe(2);
  });

  it("a room code still works after its room auto-disposed", async () => {
    srv = await boot(tempDataDir());
    const code = await createRoom(srv.http);
    const first = await connect(srv, code, "first");
    first.t.send({ kind: "echo", text: "hello" });
    await waitFor(() => first.t.lastSeq === 1);
    await first.t.close();
    await waitFor(() => matchMaker.getLocalRoomById(code) === undefined, 5000, "room disposed");

    const second = await connect(srv, code, "second");
    await waitFor(() => second.t.status === "live" && second.t.lastSeq === 1, 5000, "history restored");
    expect(texts(second.seen)).toEqual(["hello"]);
  });

  it("recovers from a server restart (deploy) and keeps its place in the stream", async () => {
    const dir = tempDataDir();
    srv = await boot(dir);
    const code = await createRoom(srv.http);
    const { t, seen } = await connect(srv, code);
    t.send({ kind: "echo", text: "one" });
    t.send({ kind: "echo", text: "two" });
    await waitFor(() => t.lastSeq === 2);
    const port = srv.port;
    await srv.stop(); // clients get 4001 (server shutdown), which the SDK does not retry
    await waitFor(() => t.status === "reconnecting", 3000, "reconnecting");

    srv = await boot(dir, port);
    await waitFor(() => t.status === "live", 15_000, "recovered");
    t.send({ kind: "echo", text: "three" });
    await waitFor(() => t.lastSeq === 3, 5000, "seq continues");
    expect(texts(seen)).toEqual(["one", "two", "three"]);
  });

  it("join fails clearly for a code that never existed", async () => {
    srv = await boot(tempDataDir());
    await expect(ColyseusTransport.join({ api: srv.http, rt: srv.ws, code: "QQQQQQ", nickname: "x" })).rejects.toBeInstanceOf(
      NoRoomError,
    );
  });
});

describe("server hardening", () => {
  it("merges a flood of sync requests instead of answering each one", async () => {
    srv = await boot(tempDataDir());
    const code = await createRoom(srv.http);
    const p = wrapRoom("flood", await new Client(srv.ws).joinById(code, {}));
    await p.hello;
    let left = false;
    p.room.onLeave(() => (left = true));
    for (let i = 0; i < 50; i++) p.room.send(Msg.Sync, { fromSeq: 1 });
    await new Promise((r) => setTimeout(r, 700));
    expect(left).toBe(false);
    expect(p.syncReplies.length).toBeGreaterThanOrEqual(1);
    expect(p.syncReplies.length).toBeLessThanOrEqual(4);
    await p.room.leave();
  });

  it("clients cannot create rooms or matchmake into them without a code", async () => {
    srv = await boot(tempDataDir());
    const code = await createRoom(srv.http);
    for (const method of ["create", "joinOrCreate", "join"]) {
      const res = await fetch(`${srv.http}/matchmake/${method}/echo`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
      expect(res.ok, method).toBe(false);
    }
    await expect(new Client(srv.ws).create("echo", { code: "ABCDEF" })).rejects.toThrow();
    await expect(matchMaker.createRoom("echo", { code: "ZZZZZZ" })).rejects.toThrow(); // no server token
    expect((await matchMaker.query({})).map((r) => r.roomId)).toEqual([code]);
  });

  it("CORS follows the origin allowlist and never allows credentials", async () => {
    srv = await boot(tempDataDir(), undefined, 10, { allowedOrigins: ["https://game.example"] });
    const ok = await fetch(`${srv.http}/healthz`, { headers: { origin: "https://game.example" } });
    expect(ok.headers.get("access-control-allow-origin")).toBe("https://game.example");
    expect(ok.headers.get("access-control-allow-credentials")).toBeNull();
    const bad = await fetch(`${srv.http}/healthz`, { headers: { origin: "https://evil.example" } });
    expect(bad.headers.get("access-control-allow-origin")).toBeNull();
    const create = await fetch(`${srv.http}/rooms`, { method: "POST", headers: { origin: "https://evil.example" } });
    expect(create.status).toBe(403);
  });

  it("/healthz reports live rooms and connected players", async () => {
    srv = await boot(tempDataDir());
    const code = await createRoom(srv.http);
    const { t } = await connect(srv, code);
    await waitFor(() => t.status === "live");
    const h = (await (await fetch(`${srv.http}/healthz`)).json()) as { rooms: number; players: number };
    expect(h).toMatchObject({ rooms: 1, players: 1 });
  });

  it("rate-limits per client IP from the configured proxy header", async () => {
    srv = await boot(tempDataDir(), undefined, 10, { clientIpHeader: "cf-connecting-ip" });
    const post = (ip: string) => fetch(`${srv!.http}/rooms`, { method: "POST", headers: { "cf-connecting-ip": ip } });
    const a: number[] = [];
    for (let i = 0; i < 6; i++) a.push((await post("203.0.113.1")).status);
    expect(a.at(-1)).toBe(429);
    expect((await post("203.0.113.2")).status).toBe(201); // a different player is not affected
  });

  it("rate-limits room creation per IP", async () => {
    srv = await boot(tempDataDir());
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) statuses.push((await fetch(`${srv.http}/rooms`, { method: "POST" })).status);
    expect(statuses).toEqual([201, 201, 201, 201, 201, 429]);
  });
});
