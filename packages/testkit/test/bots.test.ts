import { describe, expect, it } from "vitest";
import { collectHashes, expectHashesMatch, randomActions, spawnTable, waitQuiet } from "../src";
import { MemoryServer } from "./memoryServer";

async function table(server: MemoryServer, players: number, spectators: number) {
  return spawnTable({ api: "", rt: "", players, spectators, rest: server.rest, backend: () => server.backend() });
}

describe("testkit", () => {
  it("bots and spectators converge on the server's per-viewer hashes", async () => {
    const server = new MemoryServer();
    const t = await table(server, 4, 2);
    expect(t.players.map((b) => b.seat)).toEqual([0, 1, 2, 3]);
    await waitQuiet(t.all, { headSeq: () => server.seq, quietMs: 20 });
    expect(t.players[0]!.send({ type: "Start" })).toBeTruthy();
    await waitQuiet(t.all, { headSeq: () => server.seq, quietMs: 20 });

    const res = await randomActions(t.players, { seed: 42, steps: 150 });
    expect(res.sent).toBe(150);
    expect(res.accepted).toBeGreaterThan(50);
    await waitQuiet(t.all, { headSeq: () => server.seq, quietMs: 20 });

    const hashes = expectHashesMatch(t.all, (v) => server.viewerHash(v));
    expect(hashes).toHaveLength(6);
    // Private hands make player hashes differ from the spectators'.
    expect(new Set(hashes.map((h) => h.hash)).size).toBeGreaterThan(1);
    expect(t.errors()).toEqual([]);
    await t.close();
  });

  it("dropped evs are recovered with sync and hashes still match", async () => {
    const server = new MemoryServer();
    const t = await table(server, 3, 1);
    t.players[0]!.send({ type: "Start" });
    await waitQuiet(t.all, { headSeq: () => server.seq, quietMs: 20 });
    server.dropEv = (seq, viewer) => viewer === "spectator" && seq % 3 === 0;
    await randomActions(t.players, { seed: 3, steps: 60 });
    server.dropEv = null;
    // A last ev reveals any trailing gap.
    await randomActions(t.players, { seed: 4, steps: 3 });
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
    expect(collectHashes(t.all).map((h) => h.viewer)).toEqual([0, 1]);
    expect(() => expectHashesMatch(t.all, () => "ffffffffffffffff")).toThrow(/p0 \(0\)/);
    await t.close();
  });

  it("randomActions is reproducible for a seed", async () => {
    const run = async () => {
      const server = new MemoryServer();
      const t = await table(server, 3, 0);
      t.players[0]!.send({ type: "Start" });
      await waitQuiet(t.all, { headSeq: () => server.seq, quietMs: 20 });
      await randomActions(t.players, { seed: 9, steps: 40 });
      await t.close();
      return server.log.map((evs) => evs.map((e) => e.e).join(","));
    };
    expect(await run()).toEqual(await run());
  });
});
