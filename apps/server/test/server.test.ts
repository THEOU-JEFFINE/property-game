// Real server over HTTP and WebSocket. The 12-bot section-11 scenarios live in
// sync-core.test.ts; this file covers REST, the Colyseus adapter
// and the Stage 0 hardening.
import { matchMaker } from "@colyseus/core";
import { Client } from "@colyseus/sdk";
import { Close, PROTOCOL_VERSION } from "@game/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { boot, fixedDataDir, rawJoin, rest, sleep, spawnServer, tempDataDir, until, type Booted, type ChildServer } from "./harness";

let srv: Booted | null = null;
let child: ChildServer | null = null;
const rooms: Array<{ leave(): Promise<unknown> }> = [];
afterEach(async () => {
  await Promise.all(rooms.splice(0).map((r) => r.leave().catch(() => {})));
  await srv?.stop();
  srv = null;
  await child?.kill9();
  child = null;
});

const track = <T extends { room: { leave(): Promise<unknown> } }>(p: T): T => {
  rooms.push(p.room);
  return p;
};

describe("REST", () => {
  it("REST create, seat, rejoin, spectate", async () => {
    srv = await boot(tempDataDir());
    const created = await rest.create(srv.http, "Ada");
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ code: expect.stringMatching(/^[A-HJ-NP-Z2-9]{6}$/), seat: 0, seatToken: expect.stringMatching(/^[\w-]{22}$/) });
    const { code, gameId, seatToken } = created.body;
    expect(srv.persistence.getRoom(gameId)).toMatchObject({ code, status: "lobby", seedCommitment: expect.stringMatching(/^[0-9a-f]{64}$/) });
    // Only the hash is stored.
    expect(srv.persistence.seats(gameId)[0]!.tokenHash.length).toBe(32);

    const seat = await rest.seat(srv.http, code, "Bo");
    expect(seat).toMatchObject({ status: 201, body: { gameId, seat: 1 } });

    expect(await rest.rejoin(srv.http, code, { seatToken: seat.body.seatToken })).toMatchObject({ status: 200, body: { code, gameId, status: "lobby", seat: 1 } });
    expect(await rest.rejoin(srv.http, code)).toMatchObject({ status: 200, body: { gameId } });
    expect((await rest.rejoin(srv.http, code, { seatToken: "A".repeat(22) })).status).toBe(401);
    expect((await rest.rejoin(srv.http, code, { gameId: "other-game" })).status).toBe(404);
    expect((await rest.rejoin(srv.http, "QQQQQQ")).status).toBe(404);
    expect((await rest.seat(srv.http, "QQQQQQ")).status).toBe(404);

    const spec = await rest.spectate(srv.http, code);
    expect(spec).toMatchObject({ status: 200, body: { gameId, ticket: expect.stringMatching(/^v1\./) } });

    const bad = await fetch(`${srv.http}/rooms`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"nickname": ""}' });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: "BAD_REQUEST" });
    const broken = await fetch(`${srv.http}/rooms`, { method: "POST", headers: { "content-type": "application/json" }, body: "{nope" });
    expect(broken.status).toBe(400);

    // A locked lobby refuses seats with 409 ROOM_LOCKED; a bad nickname is 400.
    const host = track(await rawJoin(srv.ws, code));
    await host.hello({ seatToken });
    expect(await host.cmd({ type: "HostLock", locked: true })).toMatchObject({ ok: true });
    expect(await rest.seat(srv.http, code)).toMatchObject({ status: 409, body: { error: "ROOM_LOCKED" } });
    expect(await host.cmd({ type: "HostLock", locked: false })).toMatchObject({ ok: true });
    expect((await rest.seat(srv.http, code, "x".repeat(30))).status).toBe(400);

    // Seats close at start.
    const bo = track(await rawJoin(srv.ws, code));
    await bo.hello({ seatToken: seat.body.seatToken });
    expect(await bo.cmd({ type: "SetReady", ready: true })).toMatchObject({ ok: true });
    expect(await host.cmd({ type: "HostStart" })).toMatchObject({ ok: true });
    expect(await rest.seat(srv.http, code)).toMatchObject({ status: 409, body: { error: "GAME_STARTED" } });
    expect(srv.persistence.getRoom(gameId)!.status).toBe("active");
  });
});

describe("GameRoom over the network", () => {
  it("hello gets a welcome; a command gets its ev before its ack (and only the sender's ack)", async () => {
    srv = await boot(tempDataDir());
    const { code, seatToken, gameId } = (await rest.create(srv.http)).body;
    const t1 = (await rest.seat(srv.http, code)).body.seatToken;
    const p0 = track(await rawJoin(srv.ws, code));
    const p1 = track(await rawJoin(srv.ws, code));
    const spec = track(await rawJoin(srv.ws, code));
    const w0 = await p0.hello({ seatToken });
    expect(w0).toMatchObject({ you: { kind: "player", seat: 0, playerId: expect.any(String), isHost: true }, gameId, code, seq: 2, snapshot: expect.any(Object) });
    expect(w0.seedCommitment).toBe(srv.persistence.getRoom(gameId)!.seedCommitment);
    await p1.hello({ seatToken: t1 }, { lastSeq: 1 });
    const ws = await spec.hello({ spectatorTicket: (await rest.spectate(srv.http, code)).body.ticket });
    expect(ws.you).toEqual({ kind: "spectator" });

    await until(() => srv!.registry.byCode(code)!.debugState().state.players.every((p) => p.conn.connected), 3000, "both connected");
    const ack = await p1.cmd({ type: "SetReady", ready: true });
    expect(ack).toMatchObject({ ok: true });
    const seq = (ack as { seq: number }).seq;
    const iEv = p1.got.findIndex((g) => g.type === "ev" && g.msg.seq === seq);
    const iAck = p1.got.findIndex((g) => g.type === "ack" && g.msg.cmdId === ack.cmdId);
    expect(iEv).toBeGreaterThanOrEqual(0);
    expect(iAck).toBeGreaterThan(iEv);
    expect((await spec.find("ev", (e) => e.seq === seq)).events).toEqual([{ e: "ReadyChanged", player: w0.you.kind === "player" ? expect.any(String) : "", ready: true }]);
    expect((await p0.find("ev", (e) => e.seq === seq)).cause).toEqual({ cmdId: ack.cmdId, by: 1 });
    expect(p0.of("ack").some((a) => a.cmdId === ack.cmdId)).toBe(false);

    // Ping is answered with the room clock.
    p1.room.send("ping", { t0: 42 });
    expect(await p1.next("pong")).toMatchObject({ t0: 42, serverNow: expect.any(Number) });
  });

  it("supersede: the old socket gets notice{superseded} and close 4100", async () => {
    srv = await boot(tempDataDir());
    const { code, seatToken } = (await rest.create(srv.http)).body;
    const a = track(await rawJoin(srv.ws, code));
    await a.hello({ seatToken }, { clientId: "tab-a-net-1" });
    const b = track(await rawJoin(srv.ws, code));
    await b.hello({ seatToken }, { clientId: "tab-b-net-1" });
    expect(await a.left).toBe(Close.Superseded);
    expect(a.of("notice")).toContainEqual({ kind: "superseded" });
    // The old tab trying again is refused.
    const a2 = track(await rawJoin(srv.ws, code));
    a2.room.send("hello", { protocolVersion: PROTOCOL_VERSION, engineVersion: 2, clientId: "tab-a-net-1", seatToken });
    expect(await a2.left).toBe(Close.Superseded);
    expect(await b.cmd({ type: "Roll", stepId: 0 })).toMatchObject({ ok: false, error: { code: "ILLEGAL_PHASE" } });
  });

  it("spectator cmd closes the socket with 4104", async () => {
    srv = await boot(tempDataDir());
    const { code } = (await rest.create(srv.http)).body;
    const s = track(await rawJoin(srv.ws, code));
    await s.hello({ spectatorTicket: (await rest.spectate(srv.http, code)).body.ticket });
    s.room.send("cmd", { cmdId: "spectator-net-1", cmd: { type: "SetReady", ready: true } });
    expect(await s.left).toBe(Close.PolicyViolation);
    expect(s.of("ack")).toEqual([]);
  });

  it("a dropped socket is held and its reconnect hello catches up", async () => {
    srv = await boot(tempDataDir());
    const { code, seatToken } = (await rest.create(srv.http)).body;
    const p = track(await rawJoin(srv.ws, code));
    p.room.reconnection.minUptime = 0;
    await p.hello({ seatToken });
    await until(() => srv!.registry.byCode(code)!.debugState().state.players[0]!.conn.connected, 3000, "connected");
    const seq = srv.registry.byCode(code)!.seq;
    const { cutSocket } = await import("./harness");
    const reconnected = new Promise<void>((r) => p.room.onReconnect(() => r()));
    cutSocket(code, p.room.sessionId);
    await reconnected;
    const w = await p.hello({ seatToken }, { lastSeq: seq });
    expect(w.events).toEqual([]);
    expect(srv.registry.byCode(code)!.debugState().state.players[0]!.conn.connected).toBe(true);
  });
});

describe("restarts", () => {
  it("drain: restarting notice, then 4001; the room is restored after a restart", async () => {
    const dir = tempDataDir();
    srv = await boot(dir);
    const { code, seatToken, gameId } = (await rest.create(srv.http)).body;
    const other = (await rest.seat(srv.http, code)).body.seatToken;
    const p = await rawJoin(srv.ws, code);
    const p2 = await rawJoin(srv.ws, code);
    await p.hello({ seatToken });
    await p2.hello({ seatToken: other });
    expect(await p2.cmd({ type: "SetReady", ready: true })).toMatchObject({ ok: true });
    expect(await p.cmd({ type: "HostStart" })).toMatchObject({ ok: true });
    const seq = srv.registry.byCode(code)!.seq;
    const port = srv.port;
    const stopping = srv.stop(5);
    srv = null;
    await stopping;
    expect(await p.left).toBe(Close.ServerShutdown);
    await p2.left;
    expect(p.of("notice")).toContainEqual({ kind: "restarting", etaSec: 5 });

    srv = await boot(dir, port);
    expect(await rest.rejoin(srv.http, code, { seatToken, gameId })).toMatchObject({ status: 200, body: { seat: 0, status: "active" } });
    const q = track(await rawJoin(srv.ws, code));
    const w = await q.hello({ seatToken }, { lastSeq: seq });
    // One RebaseTimers row since the turn timer was running.
    expect(w.events!.map((b) => b.events.map((e) => e.e))).toEqual([["TimersRebased"]]);
  });

  it("child process: kill -9 after a commit keeps the row, and the server comes back on the same data dir", async () => {
    const dir = fixedDataDir("server-kill9");
    child = await spawnServer({ dataDir: dir, env: { FAULT_KILL_AFTER_COMMIT_SEQ: "2" } });
    const { code, gameId } = (await rest.create(child.http)).body;
    // Seq 2 is this seat claim: committed, then SIGKILL before the reply.
    await expect(rest.seat(child.http, code)).rejects.toThrow();
    expect((await child.exited).signal).toBe("SIGKILL");

    child = await spawnServer({ dataDir: dir, port: child.port });
    expect(await rest.rejoin(child.http, code, { gameId })).toMatchObject({ status: 200 });
    const s = await rawJoin(child.ws, code);
    rooms.push(s.room);
    const w = await s.hello({ spectatorTicket: (await rest.spectate(child.http, code)).body.ticket });
    expect(w.seq).toBe(2);
    expect((w.snapshot as { players: unknown[] }).players).toHaveLength(2);
    await s.room.leave().catch(() => {});
    rooms.length = 0;
  }, 60_000);
});

describe("server hardening", () => {
  it("clients cannot create rooms or matchmake into them without a code", async () => {
    srv = await boot(tempDataDir());
    const { code } = (await rest.create(srv.http)).body;
    for (const method of ["create", "joinOrCreate", "join"]) {
      const res = await fetch(`${srv.http}/matchmake/${method}/game`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
      expect(res.ok, method).toBe(false);
    }
    await expect(new Client(srv.ws).create("game", { code: "ABCDEF" })).rejects.toThrow();
    await expect(matchMaker.createRoom("game", { code: "ZZZZZZ" })).rejects.toThrow(); // no server token
    expect((await matchMaker.query({})).map((r) => r.roomId)).toEqual([code]);
  });

  it("CORS follows the origin allowlist and never allows credentials", async () => {
    srv = await boot(tempDataDir(), undefined, 10, { allowedOrigins: ["https://game.example"] });
    const ok = await fetch(`${srv.http}/healthz`, { headers: { origin: "https://game.example" } });
    expect(ok.headers.get("access-control-allow-origin")).toBe("https://game.example");
    expect(ok.headers.get("access-control-allow-credentials")).toBeNull();
    const bad = await fetch(`${srv.http}/healthz`, { headers: { origin: "https://evil.example" } });
    expect(bad.headers.get("access-control-allow-origin")).toBeNull();
    for (const p of ["/rooms", "/rooms/ABCDEF/seats", "/rooms/ABCDEF/rejoin", "/rooms/ABCDEF/spectate"]) {
      const res = await fetch(`${srv.http}${p}`, { method: "POST", headers: { origin: "https://evil.example" } });
      expect(res.status, p).toBe(403);
    }
  });

  it("/healthz reports live rooms and connected players", async () => {
    srv = await boot(tempDataDir());
    const { code, seatToken } = (await rest.create(srv.http)).body;
    const p = track(await rawJoin(srv.ws, code));
    await p.hello({ seatToken });
    const h = (await (await fetch(`${srv.http}/healthz`)).json()) as { rooms: number; players: number };
    expect(h).toMatchObject({ rooms: 1, players: 1 });
  });

  it("rate-limits per client IP from the configured proxy header", async () => {
    srv = await boot(tempDataDir(), undefined, 10, { clientIpHeader: "cf-connecting-ip" });
    const post = (ip: string) =>
      fetch(`${srv!.http}/rooms`, { method: "POST", headers: { "cf-connecting-ip": ip, "content-type": "application/json" }, body: '{"nickname":"x"}' });
    const a: number[] = [];
    for (let i = 0; i < 6; i++) a.push((await post("203.0.113.1")).status);
    expect(a).toEqual([201, 201, 201, 201, 201, 429]);
    expect((await post("203.0.113.2")).status).toBe(201); // a different player is not affected
  });

  it("rate-limits joins and rejoins per IP", async () => {
    srv = await boot(tempDataDir());
    const { code } = (await rest.create(srv.http)).body;
    const seats: number[] = [];
    for (let i = 0; i < 21; i++) seats.push((await rest.seat(srv.http, code)).status);
    expect(seats.filter((s) => s === 429)).toHaveLength(1);
    expect(seats.filter((s) => s === 409)).toHaveLength(9); // 12 seats: 11 joins fit, then ROOM_FULL
    const rejoins: number[] = [];
    for (let i = 0; i < 31; i++) rejoins.push((await rest.rejoin(srv.http, code)).status);
    expect(rejoins.at(-1)).toBe(429);
    expect(rejoins.slice(0, 30).every((s) => s === 200)).toBe(true);
  });

  it("matchmake calls get the Origin check and a per-IP limit, so one IP cannot lock a room", async () => {
    srv = await boot(tempDataDir(), undefined, 10, { clientIpHeader: "cf-connecting-ip", allowedOrigins: ["https://game.example"] });
    const created = await fetch(`${srv.http}/rooms`, {
      method: "POST",
      headers: { origin: "https://game.example", "content-type": "application/json" },
      body: '{"nickname":"host"}',
    });
    const { code } = (await created.json()) as { code: string };
    const mm = (ip: string, origin = "https://game.example") =>
      fetch(`${srv!.http}/matchmake/joinById/${code}`, {
        method: "POST",
        headers: { "cf-connecting-ip": ip, origin, "content-type": "application/json" },
        body: "{}",
      });
    expect((await mm("203.0.113.9", "https://evil.example")).status).toBe(403);
    const statuses: number[] = [];
    for (let i = 0; i < 48; i++) statuses.push((await mm("203.0.113.1")).status);
    expect(statuses.filter((x) => x === 200)).toHaveLength(30);
    expect(statuses.slice(30).every((x) => x === 429)).toBe(true);
    // Someone else still gets in: the room is not locked.
    expect((await mm("198.51.100.7")).status).toBe(200);
    const room = matchMaker.getLocalRoomById(code) as unknown as { locked: boolean };
    expect(room.locked).toBe(false);
  });

  it("only a socket bound to a seat gets a reconnect hold", async () => {
    srv = await boot(tempDataDir());
    const { code, seatToken } = (await rest.create(srv.http)).body;
    const { cutSocket } = await import("./harness");
    const host = track(await rawJoin(srv.ws, code)); // keeps the room open
    await host.hello({ seatToken });
    const reserved = () => Object.keys((matchMaker.getLocalRoomById(code) as unknown as { _reservedSeats: object })._reservedSeats).length;
    const unbound = await rawJoin(srv.ws, code);
    unbound.room.reconnection.enabled = false;
    await until(() => reserved() === 0, 3000, "join reservation used");
    cutSocket(code, unbound.room.sessionId);
    const ticket = (await rest.spectate(srv.http, code)).body.ticket;
    const watcher = await rawJoin(srv.ws, code);
    watcher.room.reconnection.enabled = false;
    await watcher.hello({ spectatorTicket: ticket });
    cutSocket(code, watcher.room.sessionId);
    await sleep(200);
    expect(reserved()).toBe(0);
  });

  it("a retried create or seat claim with the same claim key returns the same seat", async () => {
    srv = await boot(tempDataDir());
    const post = (p: string, body: unknown) =>
      fetch(`${srv!.http}${p}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(
        async (r) => ({ status: r.status, body: (await r.json()) as { code: string; gameId: string; seat: number; seatToken: string } }),
      );
    const a = await post("/rooms", { nickname: "host", claimKey: "create-key-aaaaaaaaaaaaaaaaaa" });
    const b = await post("/rooms", { nickname: "host", claimKey: "create-key-aaaaaaaaaaaaaaaaaa" });
    expect(b.status).toBe(201);
    expect(b.body).toMatchObject({ code: a.body.code, gameId: a.body.gameId, seat: 0 });
    expect(b.body.seatToken).not.toBe(a.body.seatToken);
    expect((await rest.rejoin(srv.http, a.body.code, { seatToken: a.body.seatToken })).status).toBe(401);
    expect((await rest.rejoin(srv.http, a.body.code, { seatToken: b.body.seatToken })).body.seat).toBe(0);

    const s1 = await post(`/rooms/${a.body.code}/seats`, { nickname: "p", claimKey: "seat-key-bbbbbbbbbbbbbbbbbbbb" });
    const s2 = await post(`/rooms/${a.body.code}/seats`, { nickname: "p", claimKey: "seat-key-bbbbbbbbbbbbbbbbbbbb" });
    expect(s2.body.seat).toBe(s1.body.seat);
    expect(srv.registry.byCode(a.body.code)!.debugState().state.players).toHaveLength(2);
  });

  it("rooms are not restored past MAX_LIVE_ROOMS", async () => {
    srv = await boot(tempDataDir(), undefined, 10, { maxLiveRooms: 1 });
    const a = (await rest.create(srv.http)).body;
    await matchMaker.getLocalRoomById(a.code).disconnect(); // auto-dispose: the runtime unloads
    await until(() => srv!.registry.size === 0, 3000, "unload");
    const b = await rest.create(srv.http);
    expect(b.status).toBe(201);
    const r = await fetch(`${srv.http}/rooms/${a.code}/rejoin`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(r.status).toBe(503);
    expect(await r.json()).toEqual({ error: "FULL" });
  });

  it("oversize frames are refused by ws maxPayload", async () => {
    srv = await boot(tempDataDir());
    const { code, seatToken } = (await rest.create(srv.http)).body;
    const p = await rawJoin(srv.ws, code);
    await p.hello({ seatToken });
    p.room.send("cmd", { cmdId: "big-frame-1", cmd: { type: "SetReady", ready: true }, pad: "x".repeat(20_000) });
    expect(await p.left).toBe(1009);
    await sleep(50);
  });
});
