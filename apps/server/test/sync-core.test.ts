// Stage 1 exit criteria, ported to the real engine (docs/stage2-design.md §10.7): every
// "Network: sync core" scenario of plan §11, against the real server on a random port,
// with sync-client bots (strictHash) and spectators from @game/testkit.
// S1, S2, S6-S8 run the server in-process; S3-S5 run it as a child process so it can be
// killed with SIGKILL and restarted on the same data dir.
import { matchMaker } from "@colyseus/core";
import { projectFor, stateHash, type Command, type GameEvent, type GameState, type Viewer } from "@game/engine";
import { Close, Limits, type AckMsg } from "@game/protocol";
import {
  ColyseusTransport,
  NoRoomError,
  RestClient,
  RestError,
  TransportClosedError,
  buildRecoveryLink,
  memoryStorage,
  parseRecoveryLink,
  stripRecoveryToken,
  type ChannelFactory,
  type ConnectOptions,
} from "@game/sync-client";
import { expectHashesMatch, randomActions, spawnTable, startGame, waitQuiet, withTimeout, type Bot, type Table, type Watcher } from "@game/testkit";
import { afterEach, describe, expect, it } from "vitest";
import {
  boot,
  fixedDataDir,
  journalState,
  rawJoin,
  readJournal,
  readRejected,
  rest,
  sleep,
  spawnServer,
  tempDataDir,
  until,
  type Booted,
  type ChildServer,
  type RawPlayer,
} from "./harness";

// 14 viewers from one IP: scale the per-IP REST limits (the limits test below uses the real ones).
const SCALE = { restLimitScale: 10 };
const CHILD_ENV = { REST_LIMIT_SCALE: "10" };
// Random play in-process: no pacing floor (rolls open at once) and room for stale picks.
const PLAY = { limits: { animBudgetMs: 0, rejectBurst: 1000, rejectRatePerSec: 1000 } };
// Long timers so no deadline fires while a test looks at a quiet room.
const CALM: Extract<Command, { type: "HostSetRules" }> = {
  type: "HostSetRules",
  preset: "auto",
  overrides: { timers: { rollMs: 600_000, decideMs: 600_000, turnBudgetMs: 1_800_000 } },
};

let srv: Booted | null = null;
let child: ChildServer | null = null;
const tables: Table[] = [];
const extras: ColyseusTransport[] = [];
const raws: RawPlayer[] = [];

afterEach(async () => {
  await Promise.all(tables.splice(0).map((t) => t.close().catch(() => {})));
  await Promise.all(extras.splice(0).map((t) => t.close().catch(() => {})));
  await Promise.all(raws.splice(0).map((r) => r.room.leave().catch(() => {})));
  await srv?.stop(0);
  srv = null;
  await child?.kill9();
  child = null;
});

const base = (s: { http: string; ws: string }) => ({ api: s.http, rt: s.ws });

async function table(s: { http: string; ws: string }, players: number, spectators: number, connect?: (name: string) => Partial<ConnectOptions>) {
  const t = await spawnTable({ ...base(s), players, spectators, ...(connect ? { connect } : {}) });
  tables.push(t);
  return t;
}

async function raw(s: { ws: string }, code: string) {
  const r = await rawJoin(s.ws, code);
  r.room.reconnection.enabled = false; // close codes must reach the test
  raws.push(r);
  return r;
}

/** A transport outside a table (a second tab, a fresh browser). */
async function connect(s: { http: string; ws: string }, o: Partial<ConnectOptions> & { code: string }) {
  const t = await ColyseusTransport.connect({ ...base(s), storage: memoryStorage(), bc: null, visibility: false, strictHash: true, ...o });
  extras.push(t);
  return t;
}

const runtime = (code: string) => {
  const rt = srv!.registry.byCode(code);
  if (!rt) throw new Error(`no runtime for ${code}`);
  return rt;
};

async function ok(bot: { name: string; send: Bot["send"] }, cmd: Command): Promise<number> {
  const a = await withTimeout(bot.send(cmd).ack, 10_000, `${bot.name} ${cmd.type}`);
  if (!a.ok) throw new Error(`${bot.name} ${cmd.type}: ${a.error.code} ${a.error.msg}`);
  return a.seq;
}

const pid = (b: Bot) => b.playerId!;

/** Random legalActions play; waits for a roll to open or a timer instead of stopping. */
const play = (bots: Bot[], seed: number, steps: number) => randomActions(bots, { seed, steps, idleMs: 5000 });

/**
 * Pauses the game through whoever may (an ev that also reveals a trailing gap), so no
 * deadline fires while hashes are compared. Then waits for quiet.
 */
async function settle(t: Table, headSeq: () => number) {
  const host = t.players.find((b) => b.t.status === "live" && b.legal().some((c) => c.type === "HostPause"));
  if (host) await ok(host, { type: "HostPause" });
  await waitQuiet(t.all, { headSeq, timeoutMs: 15_000 });
}

/** Lobby SetReady toggles by every non-host: two seqs per round per bot, paced under the limits. */
async function churn(bots: Bot[], rounds: number) {
  await Promise.all(
    bots.map(async (b) => {
      for (let k = 0; k < rounds; k++) {
        await ok(b, { type: "SetReady", ready: true });
        await sleep(60);
        await ok(b, { type: "SetReady", ready: false });
        await sleep(60);
      }
    }),
  );
}

/** Plays turns (buying when it can) until someone owns a property. Returns the owner. */
async function untilOwned(t: Table): Promise<Bot> {
  const prefer: Command["type"][] = ["Buy", "ChooseShuttle", "PayCellFine", "Roll", "EndTurn"];
  for (let i = 0; i < 400; i++) {
    const s = t.players[0]!.state!;
    const owner = t.players.find((b) => Object.values(s.properties).some((p) => p.owner === pid(b)));
    if (owner) return owner;
    let sent = false;
    for (const b of t.players) {
      const legal = b.legal();
      const cmd = prefer.map((ty) => legal.find((c) => c.type === ty)).find((c) => c !== undefined);
      if (!cmd) continue;
      await withTimeout(b.send(cmd).ack, 10_000, `${b.name} ${cmd.type}`);
      sent = true;
      break;
    }
    if (!sent) await sleep(50);
    await waitQuiet(t.all, { quietMs: 20 });
  }
  throw new Error("nobody bought a property");
}

/** Every viewer's local hash equals the hash of the state rebuilt from the journal on disk. */
function expectMatchesJournal(watchers: Watcher[], dataDir: string, gameId: string) {
  const { state, seq } = journalState(dataDir, gameId);
  for (const w of watchers) expect(w.t.seq, w.name).toBe(seq);
  expectHashesMatch(watchers, (v: Viewer) => stateHash(projectFor(state, v)));
  return { state, seq };
}

const readyEvents = (events: GameEvent[] | null) => (events ?? []).filter((e) => e.e === "ReadyChanged");
const playerAt = (s: GameState, seat: number) => s.players.find((p) => p.seat === seat)!;

// ---------------------------------------------------------------------------

describe("network: sync core (in-process server)", () => {
  it("S1 dedupe: one cmdId sent 50 times has exactly one effect", async () => {
    srv = await boot(tempDataDir(), undefined, 10, SCALE);
    const t = await table(srv, 11, 2);
    const seat11 = await rest.seat(srv.http, t.code, "dup");
    expect(seat11.body.seat).toBe(11);
    const r = await raw(srv, t.code);
    await r.hello({ seatToken: seat11.body.seatToken });
    await waitQuiet(t.all, { headSeq: () => runtime(t.code).seq });

    // Every viewer counts the ReadyChanged events it applies from here on.
    const seen = new Map<string, number>();
    for (const w of t.all) w.t.onState((_s, info) => seen.set(w.name, (seen.get(w.name) ?? 0) + readyEvents(info.events).length));

    const cmdId = "dup-cmd-0000000001";
    for (let i = 0; i < 50; i++) {
      r.room.send("cmd", { cmdId, cmd: { type: "SetReady", ready: true } });
      await sleep(25); // under the per-seat bucket (burst 40, 20/s) and the Colyseus 60/s backstop
    }
    await until(() => r.of("ack").filter((a) => a.cmdId === cmdId).length === 50, 10_000, "50 acks");
    const acks = r.of("ack").filter((a) => a.cmdId === cmdId);
    const seq = (acks[0] as { seq: number }).seq;
    expect(acks).toEqual(Array.from({ length: 50 }, () => ({ cmdId, ok: true, seq })));

    // One journal row, one ev, one ReadyChanged.
    expect(readJournal(srv.dataDir, t.gameId).filter((j) => j.cmdId === cmdId).map((j) => j.seq)).toEqual([seq]);
    expect(r.of("ev").filter((e) => e.cause?.cmdId === cmdId)).toHaveLength(1);
    expect(playerAt(runtime(t.code).debugState().state, 11).ready).toBe(true);
    await waitQuiet(t.all, { headSeq: () => runtime(t.code).seq });
    expect(runtime(t.code).seq).toBe(seq);
    for (const w of t.all) expect(seen.get(w.name) ?? 0, w.name).toBe(1);
    expectHashesMatch(t.all, (v) => runtime(t.code).viewerHash(v));
    expect(t.errors()).toEqual([]);
  });

  it("S2 seq gap: missing ev batches are fetched with sync", async () => {
    srv = await boot(tempDataDir(), undefined, 10, SCALE, PLAY);
    const victims = new Set(["p3", "p7", "p11", "s1"]);
    const dropped = new Map<string, number>();
    let dropping = false;
    const t = await table(srv, 12, 2, (name) =>
      victims.has(name)
        ? {
            debug: {
              dropEv: (ev) => {
                if (!dropping || ev.seq % 3 !== 0) return false;
                dropped.set(name, (dropped.get(name) ?? 0) + 1);
                return true;
              },
            },
          }
        : {},
    );
    await startGame(t);
    await waitQuiet(t.all, { headSeq: () => runtime(t.code).seq });
    const syncsBefore = new Map(t.all.map((w) => [w.name, w.t.stats.syncs]));

    dropping = true;
    const res = await play(t.players, 7, 200);
    dropping = false;
    expect(res.accepted).toBeGreaterThan(60);
    // A trailing dropped ev is only noticed when a later one arrives (the pause).
    await settle(t, () => runtime(t.code).seq);

    for (const name of victims) {
      const w = t.all.find((x) => x.name === name)!;
      expect(dropped.get(name) ?? 0, name).toBeGreaterThan(5);
      expect(w.t.stats.syncs - syncsBefore.get(name)!, name).toBeGreaterThan(0);
    }
    for (const w of t.all.filter((x) => !victims.has(x.name))) expect(w.t.stats.syncs - syncsBefore.get(w.name)!, w.name).toBe(0);
    expectHashesMatch(t.all, (v) => runtime(t.code).viewerHash(v));
    expect(t.errors()).toEqual([]);
  }, 60_000);

  it("S2b large gap: more than 500 missing seqs gives a snapshot", async () => {
    srv = await boot(tempDataDir(), undefined, 10, SCALE);
    let blackout = false;
    const t = await table(srv, 12, 2, (name) => (name === "s0" ? { debug: { dropEv: () => blackout } } : {}));
    await waitQuiet(t.all, { headSeq: () => runtime(t.code).seq });
    const s0 = t.spectators[0]!;
    const from = s0.t.seq;
    const snapshotsBefore = s0.t.stats.snapshots;

    blackout = true;
    await churn(t.players.slice(1), 24); // 11 bots x 24 rounds x 2 = 528 seqs
    blackout = false;
    expect(runtime(t.code).seq - from).toBeGreaterThan(Limits.SNAPSHOT_THRESHOLD);
    expect(s0.t.seq).toBe(from);

    await ok(t.players[1]!, { type: "SetReady", ready: true });
    await waitQuiet(t.all, { headSeq: () => runtime(t.code).seq, timeoutMs: 15_000 });
    expect(s0.t.stats.snapshots - snapshotsBefore).toBe(1);
    expectHashesMatch(t.all, (v) => runtime(t.code).viewerHash(v));
    expect(t.errors()).toEqual([]);
  }, 60_000);

  it("S6 supersede: second tab wins, first gets 4100 and stays down", async () => {
    srv = await boot(tempDataDir(), undefined, 10, SCALE);
    const t = await table(srv, 12, 2);
    await startGame(t, { rules: CALM });
    await waitQuiet(t.all, { headSeq: () => runtime(t.code).seq });
    const victim = t.players[5]!;
    const hellos = victim.t.stats.hellos;

    // Another device (no shared BroadcastChannel) opens the same seat.
    const tab2 = await connect(srv, { code: t.code, seatToken: victim.seatToken, gameId: t.gameId, clientId: "second-tab-0001" });
    expect(tab2.you).toEqual({ kind: "player", seat: 5, playerId: pid(victim), isHost: false });
    await until(() => victim.t.status === "superseded" && victim.t.lastCloseCode === Close.Superseded, 5000, "victim superseded");

    // Longer than the SDK and rejoin backoffs; wake() stands for visibility/online/pageshow.
    victim.t.wake();
    await sleep(3000);
    victim.t.wake();
    expect(victim.t.status).toBe("superseded");
    expect(victim.t.stats.hellos).toBe(hellos);
    expect(() => victim.send({ type: "VoteEndGame", yes: true })).toThrow(TransportClosedError);
    const room = matchMaker.getLocalRoomById(t.code) as unknown as { clients: unknown[] };
    await until(() => room.clients.length === 14, 3000, "old socket gone");
    expect(playerAt(runtime(t.code).debugState().state, 5).conn.connected).toBe(true); // the move caused no presence change

    // The new tab plays.
    const a = await withTimeout(tab2.send({ type: "VoteEndGame", yes: true }).ack, 5000, "tab2 vote");
    expect(a).toMatchObject({ ok: true });
    await waitQuiet([...t.all.filter((w) => w !== victim), { name: "tab2", t: tab2, errors: [] }], { headSeq: () => runtime(t.code).seq });

    // "Play here" in the old tab takes the seat back; now the second tab stays down.
    await victim.t.takeover();
    expect(victim.t.status).toBe("live");
    await until(() => tab2.status === "superseded", 5000, "tab2 superseded");
    const tab2Hellos = tab2.stats.hellos;
    await sleep(1500);
    expect(tab2.status).toBe("superseded");
    expect(tab2.stats.hellos).toBe(tab2Hellos);
    await waitQuiet(t.all, { headSeq: () => runtime(t.code).seq });
    expectHashesMatch(t.all, (v) => runtime(t.code).viewerHash(v));
    expect(t.errors()).toEqual([]);
  });

  it("S6b same browser: BroadcastChannel handover passes the outbox and the old tab stays down", async () => {
    srv = await boot(tempDataDir(), undefined, 10, SCALE);
    const bc: ChannelFactory = (name) => new BroadcastChannel(name) as unknown as ReturnType<ChannelFactory>;
    const t = await table(srv, 3, 1);
    await startGame(t, { rules: CALM });
    const p2 = t.players[2]!;
    const tabA = await connect(srv, { code: t.code, seatToken: p2.seatToken, gameId: t.gameId, clientId: "browser-tab-a", bc });
    await until(() => p2.t.status === "superseded", 5000, "bot superseded by tab A");

    // A paused game keeps the command in tab A's outbox (PAUSED is transient).
    await ok(t.players[0]!, { type: "HostPause" });
    const pending = tabA.send({ type: "VoteEndGame", yes: true });
    await until(() => tabA.unacked.includes(pending.cmdId) && runtime(t.code).debugState().state.pause !== null, 3000, "vote pending");
    await sleep(100);
    expect(tabA.unacked).toEqual([pending.cmdId]);

    const tabB = await connect(srv, { code: t.code, seatToken: p2.seatToken, gameId: t.gameId, clientId: "browser-tab-b", bc });
    expect(tabA.status).toBe("superseded");
    await expect(pending.ack).rejects.toThrow(TransportClosedError);
    expect(tabB.unacked).toEqual([pending.cmdId]);

    await ok(t.players[0]!, { type: "HostResume" });
    await until(() => tabB.unacked.length === 0, 5000, "handed-over command acked");
    const row = readJournal(srv.dataDir, t.gameId).find((j) => j.cmdId === pending.cmdId);
    expect(row).toMatchObject({ actor: pid(p2), cmd: { type: "VoteEndGame" } });

    const hellos = tabA.stats.hellos;
    tabA.wake();
    await sleep(1500);
    expect(tabA.status).toBe("superseded");
    expect(tabA.stats.hellos).toBe(hellos);
    const viewers = [...t.all.filter((w) => w !== p2), { name: "tabB", t: tabB, errors: [] }];
    await waitQuiet(viewers, { headSeq: () => runtime(t.code).seq });
    expectHashesMatch(viewers, (v) => runtime(t.code).viewerHash(v));
  });

  it("S7 spectator cmd closes the socket with 4104", async () => {
    srv = await boot(tempDataDir(), undefined, 10, SCALE, PLAY);
    const t = await table(srv, 12, 2);
    await startGame(t, { rules: CALM });
    await waitQuiet(t.all, { headSeq: () => runtime(t.code).seq });
    const head = runtime(t.code).seq;

    // The client refuses on its own side.
    expect(() => (t.spectators[0]!.t as ColyseusTransport).send({ type: "VoteEndGame", yes: true })).toThrow(/spectators/);

    // A spectator socket that sends one anyway is closed at once, with no ack.
    const s = await raw(srv, t.code);
    await s.hello({ spectatorTicket: (await rest.spectate(srv.http, t.code)).body.ticket });
    s.room.send("cmd", { cmdId: "spectator-cmd-0001", cmd: { type: "VoteEndGame", yes: true } });
    expect(await s.left).toBe(Close.PolicyViolation);
    expect(s.of("ack")).toEqual([]);
    expect(readJournal(srv.dataDir, t.gameId).some((j) => j.cmdId === "spectator-cmd-0001")).toBe(false);
    expect(readRejected(srv.dataDir, t.gameId)).toEqual([]);
    expect(runtime(t.code).seq).toBe(head);

    // Everyone else carries on: the turn player rolls.
    const roller = t.players.find((b) => b.legal().some((c) => c.type === "Roll"))!;
    await ok(roller, roller.legal().find((c) => c.type === "Roll")!);
    await waitQuiet(t.all, { headSeq: () => runtime(t.code).seq });
    expect(t.all.every((w) => w.t.status === "live")).toBe(true);
    expectHashesMatch(t.all, (v) => runtime(t.code).viewerHash(v));
  });

  it("S8 hashes: 12 players and 2 spectators match the server when quiet", async () => {
    srv = await boot(tempDataDir(), undefined, 10, SCALE, PLAY);
    const t = await table(srv, 12, 2);
    expect(t.all).toHaveLength(14);
    await startGame(t);
    const res = await play(t.players, 20261223, 400);
    expect(res.sent).toBe(400);
    expect(res.accepted).toBeGreaterThan(150);
    await settle(t, () => runtime(t.code).seq);
    const hashes = expectHashesMatch(t.all, (v) => runtime(t.code).viewerHash(v));
    expect(hashes).toHaveLength(14);
    expect(hashes[12]!.hash).toBe(hashes[13]!.hash);
    expect(t.errors()).toEqual([]);
    expect(t.all.every((w) => w.t.hashMismatches === 0)).toBe(true);
  }, 90_000);
});

// ---------------------------------------------------------------------------

describe("network: restarts (child process, kill -9)", () => {
  it("S3 kill -9 after commit: nothing lost, nothing doubled", async () => {
    const dir = fixedDataDir("s3-kill9");
    // 1 create + 11 seats + 12 connections + 1 HostSetRules + 11 SetReady + 1 HostStart = 37.
    const KILL_AT = 38;
    child = await spawnServer({ dataDir: dir, env: { ...CHILD_ENV, FAULT_KILL_AFTER_COMMIT_SEQ: String(KILL_AT) } });
    const t = await table(child, 12, 2);
    await startGame(t, { rules: CALM });
    expect(await waitQuiet(t.all)).toBe(KILL_AT - 1);

    const victim = t.players[4]!;
    const { cmdId, ack } = victim.send({ type: "VoteEndGame", yes: true });
    const acks: AckMsg[] = [];
    void ack.then((a) => acks.push(a));
    expect((await child.exited).signal).toBe("SIGKILL");
    // On disk, never broadcast or acked.
    expect(readJournal(dir, t.gameId).at(-1)).toMatchObject({ seq: KILL_AT, cmdId, actor: pid(victim) });
    expect(t.all.every((w) => w.t.seq === KILL_AT - 1)).toBe(true);
    expect(victim.t.unacked).toEqual([cmdId]);

    child = await spawnServer({ dataDir: dir, port: child.port, env: CHILD_ENV });
    // The bots rejoin by themselves; the outbox re-send is answered from the journal.
    expect(await withTimeout(ack, 30_000, "ack after restart")).toEqual({ cmdId, ok: true, seq: KILL_AT });
    await waitQuiet(t.all, { timeoutMs: 30_000 });

    const journal = readJournal(dir, t.gameId);
    expect(journal.filter((j) => j.cmdId === cmdId)).toHaveLength(1);
    expect(journal.map((j) => j.seq)).toEqual(journal.map((_, i) => i + 1));
    expect(journal[KILL_AT]!.events.map((e) => e.e)).toEqual(["TimersRebased"]);
    const { state } = expectMatchesJournal(t.all, dir, t.gameId);
    expect(state.endVote?.yes).toEqual([pid(victim)]);
    for (const w of t.all) expect(w.t.state!.endVote?.yes, w.name).toEqual([pid(victim)]);
    expect(acks).toHaveLength(1);
    expect(t.errors()).toEqual([]);
  }, 90_000);

  it("S4 rejected command re-sent after restart stays rejected", async () => {
    const dir = fixedDataDir("s4-reject");
    child = await spawnServer({ dataDir: dir, env: CHILD_ENV });
    const t = await table(child, 3, 1);
    const seat3 = await rest.seat(child.http, t.code, "raw");
    let r = await raw(child, t.code);
    const w3 = await r.hello({ seatToken: seat3.body.seatToken }, { clientId: "raw-seat-3-tab" });
    const me = w3.you.kind === "player" ? w3.you.playerId : "";

    // Roll in the lobby is a rule error; it is stored.
    const cmdId = "rejected-before-restart-1";
    const first = await r.cmd({ type: "Roll", stepId: 0 }, cmdId);
    expect(first).toMatchObject({ cmdId, ok: false, error: { code: "ILLEGAL_PHASE" } });
    expect(readRejected(dir, t.gameId)).toEqual([{ cmdId, actor: me, error: (first as { error: unknown }).error }]);
    expect(await r.cmd({ type: "SetReady", ready: true })).toMatchObject({ ok: true });
    await startGame(t, { rules: CALM });
    await waitQuiet(t.all);

    await child.kill9();
    child = await spawnServer({ dataDir: dir, port: child.port, env: CHILD_ENV });
    await waitQuiet(t.all, { timeoutMs: 30_000 });
    expect(await rest.rejoin(child.http, t.code, { seatToken: seat3.body.seatToken })).toMatchObject({ status: 200, body: { seat: 3 } });
    r = await raw(child, t.code);
    await r.hello({ seatToken: seat3.body.seatToken }, { clientId: "raw-seat-3-tab", lastSeq: t.players[0]!.t.seq });

    // Same cmdId: the stored error, not a new decision.
    const again = await r.cmd({ type: "Roll", stepId: 0 }, cmdId);
    expect(again).toEqual(first);
    // A new cmdId with the same command is decided now, in the game (no longer ILLEGAL_PHASE).
    const fresh = await r.cmd({ type: "Roll", stepId: 0 }, "fresh-after-restart-1");
    expect(fresh.ok ? "ok" : fresh.error.code).not.toBe("ILLEGAL_PHASE");
    const journal = readJournal(dir, t.gameId);
    expect(journal.some((j) => j.cmdId === cmdId)).toBe(false);
    expect(readRejected(dir, t.gameId).filter((x) => x.cmdId === cmdId)).toHaveLength(1);
    await waitQuiet(t.all);
    expectMatchesJournal(t.all, dir, t.gameId);
    expect(t.errors()).toEqual([]);
  }, 90_000);

  it("S5 timer due during restart is rebased, not fired at once", async () => {
    const dir = fixedDataDir("s5-rebase");
    child = await spawnServer({ dataDir: dir, env: CHILD_ENV });
    const t = await table(child, 2, 1);
    await startGame(t, { rules: { type: "HostSetRules", preset: "auto", overrides: { timers: { rollMs: 2000 } } } });
    await waitQuiet(t.all);
    const before = t.players[0]!.state!;
    expect(before.rules.timers.rollMs).toBe(2000);
    expect(before.turn.deadlineAt).not.toBeNull();
    const dueBefore = before.turn.deadlineAt!;

    await child.kill9();
    // The turn deadline falls due while the server is down.
    const downMs = Math.max(0, dueBefore - t.players[0]!.t.serverNow()) + 1500;
    await sleep(downMs);
    child = await spawnServer({ dataDir: dir, port: child.port, env: CHILD_ENV });
    await waitQuiet(t.all, { timeoutMs: 30_000 });

    const journal = readJournal(dir, t.gameId);
    const rebase = journal.at(-1)!;
    expect(rebase).toMatchObject({ actor: "system", cmd: { type: "RebaseTimers" } });
    const deltaMs = (rebase.cmd as unknown as { deltaMs: number }).deltaMs;
    expect(deltaMs).toBeGreaterThanOrEqual(downMs + Limits.REBASE_GRACE_MS);
    expect(rebase.events).toEqual([{ e: "TimersRebased", deltaMs }]);

    // Not fired at once: same turn, the deadline moved by deltaMs, and it is still ahead.
    await sleep(2000);
    for (const w of t.all) {
      const s = w.t.state!;
      expect(s.turn.player, w.name).toBe(before.turn.player);
      expect(s.turn.round, w.name).toBe(before.turn.round);
      expect(s.turn.deadlineAt, w.name).toBe(dueBefore + deltaMs);
      expect(s.turn.deadlineAt! - w.t.serverNow(), w.name).toBeGreaterThan(Limits.REBASE_GRACE_MS - 5000);
    }
    expect(readJournal(dir, t.gameId).some((j) => j.events.some((e) => e.e === "AutoAction"))).toBe(false);
    expectMatchesJournal(t.all, dir, t.gameId);
    expect(t.errors()).toEqual([]);
  }, 90_000);
});

// ---------------------------------------------------------------------------

describe("network: supporting checks", () => {
  it("drain: restarting notice, clients rejoin and resend", async () => {
    const dir = tempDataDir();
    srv = await boot(dir, undefined, 10, SCALE);
    const t = await table(srv, 12, 2);
    await startGame(t, { rules: CALM });
    await waitQuiet(t.all, { headSeq: () => runtime(t.code).seq });
    const notices: string[] = [];
    for (const w of t.all) w.t.onNotice((n) => notices.push(`${w.name}:${n.kind}`));

    const port = srv.port;
    const stopping = srv.stop(1);
    srv = null;
    await stopping;
    await until(() => t.all.every((w) => w.t.status === "reconnecting"), 5000, "all reconnecting");
    expect(notices.filter((n) => n.endsWith(":restarting"))).toHaveLength(14);
    // Sent while the server is down: kept in the outbox, sent after the next welcome.
    const late = t.players[3]!.send({ type: "VoteEndGame", yes: true });

    srv = await boot(dir, port, 10, SCALE);
    expect(await withTimeout(late.ack, 30_000, "late vote")).toMatchObject({ ok: true });
    await waitQuiet(t.all, { headSeq: () => runtime(t.code).seq, timeoutMs: 30_000 });
    expect(runtime(t.code).debugState().state.endVote?.yes).toEqual([pid(t.players[3]!)]);
    expectHashesMatch(t.all, (v) => runtime(t.code).viewerHash(v));
    expect(t.errors()).toEqual([]);
  }, 60_000);

  it("a cut socket reconnects through the SDK, says hello again and catches up", async () => {
    srv = await boot(tempDataDir(), undefined, 10, SCALE, PLAY);
    const t = await table(srv, 4, 1);
    await startGame(t);
    await waitQuiet(t.all, { headSeq: () => runtime(t.code).seq });
    // Kill one socket without a close frame (the client sees 1006).
    const room = matchMaker.getLocalRoomById(t.code) as unknown as { clients: Array<{ ref: { terminate(): void } }> };
    room.clients[1]!.ref.terminate();
    await until(() => t.all.some((w) => w.t.status === "reconnecting"), 3000, "a viewer reconnecting");
    const cut = t.all.find((w) => w.t.status === "reconnecting")!;
    // Play goes on while it is away.
    await play(t.players.filter((b) => b !== cut), 11, 30);
    await settle(t, () => runtime(t.code).seq);
    expect(cut.t.stats.hellos).toBe(2);
    expect(cut.t.lastCloseCode).toBeNull(); // the SDK reconnect kept the session: no rejoin
    expectHashesMatch(t.all, (v) => runtime(t.code).viewerHash(v));
    expect(t.errors()).toEqual([]);
  });

  it("REST create, seat, rejoin, spectate (sync-client RestClient)", async () => {
    srv = await boot(tempDataDir(), undefined, 10, SCALE);
    const api = new RestClient(srv.http);
    const created = await api.createRoom({ nickname: "Ada" });
    expect(created).toMatchObject({ seat: 0, code: expect.stringMatching(/^[A-HJ-NP-Z2-9]{6}$/) });
    const joined = await api.joinSeat(created.code, { nickname: "Bo" });
    expect(joined).toMatchObject({ gameId: created.gameId, seat: 1 });
    expect(await api.rejoin(created.code, { seatToken: joined.seatToken, gameId: created.gameId })).toEqual({
      code: created.code,
      gameId: created.gameId,
      status: "lobby",
      seat: 1,
    });
    expect((await api.spectate(created.code)).gameId).toBe(created.gameId);
    await expect(api.rejoin("QQQQQQ", {})).rejects.toBeInstanceOf(NoRoomError);
    await expect(api.rejoin(created.code, { seatToken: "B".repeat(22) })).rejects.toMatchObject({ status: 401, code: "BAD_TOKEN" });
    await expect(api.rejoin(created.code, { gameId: "some-other-game" })).rejects.toBeInstanceOf(NoRoomError);

    const host = await connect(srv, { code: created.code, seatToken: created.seatToken });
    expect(host.you).toEqual({ kind: "player", seat: 0, playerId: expect.any(String), isHost: true });
    const bo = await connect(srv, { code: created.code, seatToken: joined.seatToken });
    expect((await bo.send({ type: "SetReady", ready: true }).ack).ok).toBe(true);
    expect((await host.send({ type: "HostStart" }).ack).ok).toBe(true);
    const late = api.joinSeat(created.code, { nickname: "Cy" });
    await expect(late).rejects.toBeInstanceOf(RestError);
    await expect(late).rejects.toMatchObject({ status: 409, code: "GAME_STARTED" });
  });

  it("recovery link round-trip restores the seat in a fresh browser", async () => {
    srv = await boot(tempDataDir(), undefined, 10, SCALE);
    const api = new RestClient(srv.http);
    const created = await api.createRoom({ nickname: "Ada" });
    const p1 = await api.joinSeat(created.code, { nickname: "Bo" });
    const link = buildRecoveryLink("https://game.example/", created.code, p1.seatToken);
    expect(link).toBe(`https://game.example/r/${created.code}#k=${p1.seatToken}`);
    expect(stripRecoveryToken(link)).toBe(`https://game.example/r/${created.code}`);
    const parsed = parseRecoveryLink(link)!;
    expect(parsed).toEqual({ code: created.code, seatToken: p1.seatToken });
    expect(parseRecoveryLink(`/r/${created.code}#k=short`)).toBeNull();

    // A fresh browser: empty storage, token only from the link.
    const storage = memoryStorage();
    const t1 = await connect(srv, { code: parsed.code, seatToken: parsed.seatToken, storage });
    expect(t1.you).toEqual({ kind: "player", seat: 1, playerId: runtime(created.code).playerIdAt(1), isHost: false });
    expect(storage.getSeatToken(created.gameId)).toBe(p1.seatToken);
    expect(storage.getGameId(created.code)).toBe(created.gameId);
    await t1.close();

    // A reload: same storage, nothing but the code.
    const t2 = await connect(srv, { code: created.code, storage });
    expect(t2.you).toEqual({ kind: "player", seat: 1, playerId: runtime(created.code).playerIdAt(1), isHost: false });
    expect(t2.seq).toBe(runtime(created.code).seq);
  });

  it("rate limit answers RATE_LIMITED without disconnecting; REST per-IP limits still apply", async () => {
    // Real REST limits. The stored-rejection bucket (tighter, unit-tested) is opened up so
    // this checks the command bucket alone.
    srv = await boot(tempDataDir(), undefined, 10, {}, { limits: { rejectBurst: 1000, rejectRatePerSec: 1000 } });
    const { code, seatToken } = (await rest.create(srv.http)).body;
    const r = await raw(srv, code);
    await r.hello({ seatToken });
    // 50 distinct commands at once: the bucket allows 40, the Colyseus backstop is 60/s.
    const ids = Array.from({ length: 50 }, (_, i) => `burst-cmd-${String(i).padStart(4, "0")}`);
    for (const id of ids) r.room.send("cmd", { cmdId: id, cmd: { type: "Roll", stepId: 0 } });
    await until(() => ids.every((id) => r.of("ack").some((a) => a.cmdId === id)), 5000, "50 acks");
    const codes = ids.map((id) => {
      const a = r.of("ack").find((x) => x.cmdId === id)!;
      return a.ok ? "ok" : a.error.code;
    });
    expect(codes.filter((c) => c === "RATE_LIMITED").length).toBeGreaterThanOrEqual(5);
    expect(codes.slice(0, Limits.CMD_BURST).includes("RATE_LIMITED")).toBe(false);
    r.room.send("ping", { t0: 1 });
    expect(await r.next("pong")).toMatchObject({ t0: 1 });
    // Rate-limited commands are not stored: re-sent later they are decided.
    await sleep(1100);
    const lastId = ids.at(-1)!;
    const retry = await r.cmd({ type: "Roll", stepId: 0 }, lastId);
    expect(retry).toMatchObject({ ok: false, error: { code: "ILLEGAL_PHASE" } });

    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) statuses.push((await rest.create(srv.http)).status);
    expect(statuses).toEqual([201, 201, 201, 201, 429]); // 5 per minute, one used above
  });

  it("protocol mismatch gets a notice and 4101; no hello closes with 4106", async () => {
    srv = await boot(tempDataDir(), undefined, 10, {}, { limits: { helloTimeoutMs: 300 } });
    const { code } = (await rest.create(srv.http)).body;
    const old = await raw(srv, code);
    old.room.send("hello", { protocolVersion: 2, engineVersion: 1, clientId: "old-client-1", seatToken: "A".repeat(22) });
    expect(await old.left).toBe(Close.ProtocolMismatch);
    expect(old.of("notice")).toEqual([{ kind: "protocolMismatch", serverProtocol: 3, serverEngine: 2 }]);

    // The room auto-disposed when the last socket left; rejoin loads it again.
    await rest.rejoin(srv.http, code);
    const silent = await raw(srv, code);
    expect(await silent.left).toBe(Close.HelloTimeout);

    // The client gives up on a bad seat token (4105) instead of looping.
    await expect(connect(srv, { code, seatToken: "C".repeat(22) })).rejects.toBeInstanceOf(RestError);
  });

  it("private trade never reaches other viewers", async () => {
    srv = await boot(tempDataDir(), undefined, 10, SCALE, PLAY);
    const t = await table(srv, 3, 2);
    await startGame(t, { rules: { ...CALM, overrides: { ...CALM.overrides, privateTrades: true } } });
    const owner = await untilOwned(t);
    const seen = new Map<string, string[]>();
    for (const w of t.all) w.t.onState((_s, info) => seen.set(w.name, [...(seen.get(w.name) ?? []), ...(info.events ?? []).filter((e) => e.e.startsWith("Trade")).map((e) => e.e)]));
    // The canned offer: cash for the owner's property.
    const isPropose = (c: Command): c is Extract<Command, { type: "ProposeTrade" }> => c.type === "ProposeTrade" && c.to === pid(owner);
    const from = t.players.find((b) => b !== owner && b.legal().some(isPropose))!;
    expect(from).toBeDefined();
    await ok(from, from.legal().find(isPropose)!);
    await waitQuiet(t.all, { headSeq: () => runtime(t.code).seq });
    const others = t.all.filter((w) => w !== owner && w !== from);
    expect(others).toHaveLength(3);
    expect(seen.get(owner.name)).toEqual(["TradeUpdated"]);
    expect(seen.get(from.name)).toEqual(["TradeUpdated"]);
    for (const w of others) {
      expect(seen.get(w.name), w.name).toEqual(["TradeActivity"]);
      expect(w.t.state!.trades, w.name).toEqual({});
    }
    expectHashesMatch(t.all, (v) => runtime(t.code).viewerHash(v));
  });
});
