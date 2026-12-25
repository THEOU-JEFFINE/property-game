import { describe, expect, it } from "vitest";
import { collectHashes, expectHashesMatch, randomActions, spawnTable, startGame, waitQuiet, type Bot } from "../src";
import { MemoryServer } from "./memoryServer";

async function table(server: MemoryServer, players: number, spectators: number) {
  return spawnTable({ api: "", rt: "", players, spectators, rest: server.rest, backend: () => server.backend() });
}

// Random play on the fixed memory clock: when nobody can act, move time to the next deadline.
async function play(server: MemoryServer, bots: Bot[], seed: number, steps: number) {
  let sent = 0;
  let accepted = 0;
  for (let i = 0; sent < steps && i < steps * 4; i++) {
    const r = await randomActions(bots, { seed: seed * 1000 + i, steps: Math.min(10, steps - sent) });
    sent += r.sent;
    accepted += r.accepted;
    if (r.sent < 10) server.tick();
    await waitQuiet(bots, { headSeq: () => server.seq, quietMs: 5 });
  }
  return { sent, accepted };
}

describe("testkit", () => {
  it("bots and spectators converge on the server's per-viewer hashes", async () => {
    const server = new MemoryServer();
    const t = await table(server, 4, 2);
    expect(t.players.map((b) => b.seat)).toEqual([0, 1, 2, 3]);
    await waitQuiet(t.all, { headSeq: () => server.seq, quietMs: 20 });
    await startGame(t);
    await waitQuiet(t.all, { headSeq: () => server.seq, quietMs: 20 });

    const res = await play(server, t.players, 42, 150);
    expect(res.sent).toBe(150);
    expect(res.accepted).toBeGreaterThan(50);
    await waitQuiet(t.all, { headSeq: () => server.seq, quietMs: 20 });

    const hashes = expectHashesMatch(t.all, (v) => server.viewerHash(v));
    expect(hashes).toHaveLength(6);
    expect(t.errors()).toEqual([]);
    await t.close();
  });

  it("dropped evs are recovered with sync and hashes still match", async () => {
    const server = new MemoryServer();
    const t = await table(server, 3, 1);
    await startGame(t);
    await waitQuiet(t.all, { headSeq: () => server.seq, quietMs: 20 });
    server.dropEv = (seq, viewer) => viewer === "spectator" && seq % 3 === 0;
    await play(server, t.players, 3, 60);
    server.dropEv = null;
    // A last ev reveals any trailing gap.
    await play(server, t.players, 4, 3);
    await waitQuiet(t.all, { headSeq: () => server.seq, quietMs: 20 });
    expect(server.syncs).toBeGreaterThan(3);
    expectHashesMatch(t.all, (v) => server.viewerHash(v));
    expect(t.errors()).toEqual([]);
    await t.close();
  });

  it("expectHashesMatch reports a viewer that differs", async () => {
    const server = new MemoryServer();
    const t = await table(server, 2, 0);
    await waitQuiet(t.all, { headSeq: () => server.seq, quietMs: 20 });
    expect(collectHashes(t.all).map((h) => h.viewer)).toEqual(["p0", "p1"]);
    expect(() => expectHashesMatch(t.all, () => "ffffffffffffffff")).toThrow(/p0 \(p0\)/);
    await t.close();
  });

  it("randomActions is reproducible for a seed", async () => {
    const run = async () => {
      const server = new MemoryServer();
      const t = await table(server, 3, 0);
      await startGame(t);
      await waitQuiet(t.all, { headSeq: () => server.seq, quietMs: 20 });
      await play(server, t.players, 9, 40);
      await t.close();
      return server.log.map((evs) => evs.map((e) => e.e).join(","));
    };
    expect(await run()).toEqual(await run());
  });
});
