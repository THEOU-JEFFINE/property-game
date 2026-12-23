import { matchMaker } from "@colyseus/core";
import { Client } from "@colyseus/sdk";
import { Msg, type Ack } from "@game/protocol";
import { createRoom, joinPlayers, waitFor, wrapRoom } from "@game/testkit";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { boot, cutSocket, tempDataDir } from "./harness";

type Booted = Awaited<ReturnType<typeof boot>>;
let srv: Booted | null = null;
afterEach(async () => {
  await srv?.stop();
  srv = null;
});

const echo = (text: string, cmdId: string = randomUUID()) => ({ cmdId, cmd: { kind: "echo" as const, text } });

describe("Stage 0 sync core (echo room)", () => {
  it("12 clients receive the same events in the same order, and every command is acked once", async () => {
    srv = await boot(tempDataDir());
    const code = await createRoom(srv.http);
    const players = await joinPlayers(srv.ws, code, 12);
    await Promise.all(players.map((p) => p.hello));

    const perPlayer = 5;
    const sent: string[] = [];
    // Everyone fires at once to force interleaving on the server queue.
    await Promise.all(
      players.flatMap((p) =>
        Array.from({ length: perPlayer }, (_, k) => {
          const env = echo(`${p.name}-${k}`);
          sent.push(env.cmdId);
          p.room.send(Msg.Cmd, env);
        }),
      ),
    );
    const total = players.length * perPlayer;
    await Promise.all(players.map((p) => p.waitForSeq(total)));

    const reference = players[0]!.batches.map((b) => `${b.seq}:${b.events[0]?.text}`);
    expect(reference).toHaveLength(total);
    expect(reference.map((r) => Number(r.split(":")[0]))).toEqual(Array.from({ length: total }, (_, i) => i + 1));
    for (const p of players) {
      expect(p.batches.map((b) => `${b.seq}:${b.events[0]?.text}`)).toEqual(reference);
      expect(p.acks.filter((a) => a.status === "accepted")).toHaveLength(perPlayer);
    }
    // Per-sender order is preserved inside the global order.
    for (const p of players) {
      const mine = reference.filter((r) => r.split(":")[1]!.startsWith(`${p.name}-`)).map((r) => r.split(":")[1]);
      expect(mine).toEqual(Array.from({ length: perPlayer }, (_, k) => `${p.name}-${k}`));
    }
    await Promise.all(players.map((p) => p.room.leave()));
  });

  it("spike (b): the Colyseus roomId is our room code", async () => {
    srv = await boot(tempDataDir());
    const code = await createRoom(srv.http);
    const [p] = await joinPlayers(srv.ws, code, 1);
    expect(p!.room.roomId).toBe(code);
    expect((await p!.hello).roomCode).toBe(code);
    await p!.room.leave();
  });

  it("a cmdId sent 20 times has exactly one effect", async () => {
    srv = await boot(tempDataDir());
    const code = await createRoom(srv.http);
    const [a, b] = await joinPlayers(srv.ws, code, 2);
    const env = echo("once");
    for (let i = 0; i < 20; i++) a!.room.send(Msg.Cmd, env);
    await waitFor(() => a!.acks.length === 20, 5000, "20 acks");
    expect(a!.acks.filter((x) => x.status === "accepted")).toHaveLength(1);
    expect(a!.acks.filter((x) => x.status === "duplicate")).toHaveLength(19);
    await b!.waitForSeq(1);
    await new Promise((r) => setTimeout(r, 100));
    expect(b!.batches).toHaveLength(1);
    await Promise.all([a!.room.leave(), b!.room.leave()]);
  });

  it("malformed commands are rejected without effect", async () => {
    srv = await boot(tempDataDir());
    const code = await createRoom(srv.http);
    const [a] = await joinPlayers(srv.ws, code, 1);
    a!.room.send(Msg.Cmd, { cmdId: "abcdefgh-bad", cmd: { kind: "echo", text: "" } });
    const ack = await a!.waitForAck("abcdefgh-bad");
    expect(ack).toMatchObject({ status: "rejected", reason: "BAD_REQUEST" });
    expect(srv.journal.lastSeq(code)).toBe(0);
    await a!.room.leave();
  });

  it("sync{fromSeq} returns exactly the missed batches (seq gap recovery)", async () => {
    srv = await boot(tempDataDir());
    const code = await createRoom(srv.http);
    const [a] = await joinPlayers(srv.ws, code, 1);
    for (let i = 0; i < 5; i++) a!.room.send(Msg.Cmd, echo(`m${i}`));
    await a!.waitForSeq(5);

    const late = wrapRoom("late", await new Client(srv.ws).joinById(code, { nickname: "late" }));
    expect((await late.hello).lastSeq).toBe(5);
    late.room.send(Msg.Sync, { fromSeq: 1 });
    await late.waitForSeq(5);
    expect(late.batches.map((b) => b.events[0]?.text)).toEqual(["m0", "m1", "m2", "m3", "m4"]);
    await Promise.all([a!.room.leave(), late.room.leave()]);
  });

  it("spike (c): a dropped socket keeps its seat and catches up after reconnecting", async () => {
    srv = await boot(tempDataDir());
    const code = await createRoom(srv.http);
    const [a, b] = await joinPlayers(srv.ws, code, 2);
    await Promise.all([a!.hello, b!.hello]);
    const sessionBefore = b!.room.sessionId;

    let dropped = false;
    let reconnected = false;
    b!.room.reconnection.minUptime = 0; // SDK default is 5000 ms: no auto-reconnect in a room's first 5 s
    b!.room.reconnection.minDelay = b!.room.reconnection.delay = 800; // leave a window while B is away
    b!.room.onDrop(() => (dropped = true));
    b!.room.onReconnect(() => (reconnected = true));
    cutSocket(code, sessionBefore);
    await waitFor(() => dropped, 3000, "client sees the drop");

    a!.room.send(Msg.Cmd, echo("while-away"));
    await a!.waitForSeq(1);
    expect(reconnected).toBe(false); // the event really happened while B was disconnected

    await waitFor(() => reconnected, 8000, "auto reconnect");
    expect(b!.room.sessionId).toBe(sessionBefore); // same seat
    expect(b!.batches).toHaveLength(0); // missed live
    b!.room.send(Msg.Sync, { fromSeq: 1 });
    await b!.waitForSeq(1);
    expect(b!.batches.map((x) => x.events[0]?.text)).toEqual(["while-away"]);
    await Promise.all([a!.room.leave(), b!.room.leave()]);
  });

  it("spike (d): setMetadata replaces metadata instead of merging", async () => {
    srv = await boot(tempDataDir());
    const code = await createRoom(srv.http);
    const [a] = await joinPlayers(srv.ws, code, 1);
    await a!.hello;
    await waitFor(() => true);
    const [cache] = await matchMaker.query({ roomId: code });
    expect(cache?.metadata).toEqual({ code, players: 1 });
    // Set a partial object and read it back: if merge, `code` would survive.
    const room = matchMaker.getLocalRoomById(code) as unknown as { setMetadata(m: unknown): Promise<void> };
    await room.setMetadata({ status: "x" });
    const [after] = await matchMaker.query({ roomId: code });
    expect(after?.metadata).toEqual({ status: "x" });
    await a!.room.leave();
  });

  it("restart: the journal survives, seq continues, and a retried cmdId stays a duplicate", async () => {
    const dir = tempDataDir();
    srv = await boot(dir);
    const code = await createRoom(srv.http);
    const [a] = await joinPlayers(srv.ws, code, 1);
    const env = echo("before-restart");
    a!.room.send(Msg.Cmd, env);
    await a!.waitForSeq(1);
    a!.room.reconnection.enabled = false;
    const port = srv.port;
    await srv.stop();

    srv = await boot(dir, port);
    const res = await fetch(`${srv.http}/rooms/${code}/rejoin`, { method: "POST" });
    expect(res.status).toBe(200);
    const p = wrapRoom("again", await new Client(srv.ws).joinById(code, { nickname: "again" }));
    expect((await p.hello).lastSeq).toBe(1);

    p.room.send(Msg.Cmd, env); // same cmdId as before the restart
    const ack = (await p.waitForAck(env.cmdId)) as Ack;
    expect(ack).toEqual({ cmdId: env.cmdId, status: "duplicate", seq: 1 });

    p.room.send(Msg.Cmd, echo("after-restart"));
    await p.waitForSeq(0); // ensure handlers ran
    await waitFor(() => p.acks.length === 2);
    expect(p.acks[1]).toMatchObject({ status: "accepted", seq: 2 });
    await p.room.leave();
  });

  it("rejoin for an unknown code is a 404", async () => {
    srv = await boot(tempDataDir());
    const res = await fetch(`${srv.http}/rooms/ZZZZZZ/rejoin`, { method: "POST" });
    expect(res.status).toBe(404);
  });
});
