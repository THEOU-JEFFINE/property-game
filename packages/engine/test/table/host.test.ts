// Group D: host controls (stage2-design §7): kick, transfer, pause and resume, migration, bankrupt host.
import { describe, expect, it } from "vitest";
import { HOST_MIGRATE_MS, legalActions, nextDeadlines, type Command, type GameEvent } from "../../src";
import { T0, Table, pid } from "../fixtures";
import { code, connect, deadline, evNames, fire, ofType } from "../fixtures/table";

const RECONNECT = 180_000;

/** Make `seat` the turn player in awaitRoll (folded). */
function turnOf(t: Table, seat: number): Table {
  return t.apply([
    { e: "TurnStarted", player: pid(seat), round: 1, opensAt: t.now, budgetAt: t.now + 45_000 },
    { e: "PhaseChanged", phase: { t: "awaitRoll", player: pid(seat), opensAt: t.now }, stepId: t.stepId + 1, deadlineAt: t.now + 15_000 },
  ]);
}

const debt = (id: string, debtor: number, to: number, amount: number): GameEvent => ({
  e: "DebtOpened",
  debt: { id, debtor: pid(debtor), creditors: [{ to: pid(to), amount }], total: amount, reason: "rent", hardDeadlineAt: T0 + 150_000, deadlineAt: T0 + 60_000 },
});

describe("HostKick", () => {
  it.each([
    { why: "self", target: pid(0), out: "INVALID" },
    { why: "unknown", target: "ghost", out: "INVALID" },
  ])("lobby and game: $why is $out", ({ target, out }) => {
    expect(code(Table.lobby({ players: 3 }), pid(0), { type: "HostKick", player: target })).toBe(out);
    expect(code(Table.game({ players: 3 }), pid(0), { type: "HostKick", player: target })).toBe(out);
  });

  it("non-host gets NOT_HOST", () => {
    expect(code(Table.game({ players: 3 }), pid(1), { type: "HostKick", player: pid(2) })).toBe("NOT_HOST");
  });

  it("lobby: PlayerLeftLobby frees the seat", () => {
    const t = Table.lobby({ players: 3 });
    expect(t.ok(pid(0), { type: "HostKick", player: pid(1) })).toEqual([{ e: "PlayerLeftLobby", player: pid(1), reason: "kicked" }]);
    expect(t.state.players.map((p) => p.id)).toEqual([pid(0), pid(2)]);
  });

  it("in game: removal, everything to the bank, the player is left and keeps watching", () => {
    const t = Table.game({ players: 3 }).own(1, pid(1), { small: 0 }).own(6, pid(1), { mortgaged: true });
    const evs = t.ok(pid(0), { type: "HostKick", player: pid(1) });
    expect(evNames(evs)).toContain("PlayerRemoved");
    expect(ofType(evs, "PlayerRemoved")).toEqual([{ e: "PlayerRemoved", player: pid(1), reason: "kicked" }]);
    expect(ofType(evs, "PlayerBankrupt")).toEqual([{ e: "PlayerBankrupt", player: pid(1), to: "bank" }]);
    expect(t.player(pid(1))).toMatchObject({ status: "left", cash: 0 });
    expect(t.state.properties[1]!.owner).toBeNull();
    expect(t.state.properties[6]).toMatchObject({ owner: null, mortgaged: false });
    expect(code(t, pid(1), { type: "VoteEndGame", yes: true })).toBe("NOT_SEATED");
  });

  it("a player already out is ILLEGAL_PHASE", () => {
    const t = Table.game({ players: 3 });
    t.ok(pid(0), { type: "HostKick", player: pid(1) });
    expect(code(t, pid(0), { type: "HostKick", player: pid(1) })).toBe("ILLEGAL_PHASE");
  });

  it("the turn player mid-turn: the next player's turn starts", () => {
    const t = turnOf(Table.game({ players: 3 }), 1);
    const evs = t.ok(pid(0), { type: "HostKick", player: pid(1) });
    expect(ofType(evs, "TurnStarted").map((e) => e.player)).toEqual([pid(2)]);
    expect(t.state.phase).toMatchObject({ t: "awaitRoll", player: pid(2) });
    expect(t.state.turn.deadlineAt).not.toBeNull();
  });

  it("a debtor: assets pay the debt first, the rest goes to the bank", () => {
    // p1 owes p2 150 with 100 cash and property 6 (mortgage value 50).
    const t = Table.game({ players: 3 }).own(6, pid(1)).setCash(pid(1), 100);
    t.apply([debt("D1", 1, 2, 150)]);
    const evs = t.ok(pid(0), { type: "HostKick", player: pid(1) });
    expect(evNames(evs).indexOf("MortgageChanged")).toBeLessThan(evNames(evs).indexOf("PlayerRemoved"));
    expect(t.player(pid(2)).cash).toBe(1500 + 150);
    expect(ofType(evs, "PlayerBankrupt")[0]!.to).toBe("bank");
    expect(t.state.pending).toEqual([]);
  });

  it("a debtor who cannot cover the debt goes bankrupt to the creditor", () => {
    const t = Table.game({ players: 3 }).own(6, pid(1)).setCash(pid(1), 100);
    t.apply([debt("D1", 1, 2, 1_000)]);
    const evs = t.ok(pid(0), { type: "HostKick", player: pid(1) });
    expect(ofType(evs, "PlayerBankrupt")[0]!.to).toBe(pid(2));
    expect(t.state.properties[6]!.owner).toBe(pid(2));
  });

  it("mid-auction: the kicked high bidder's bid falls back", () => {
    const t = Table.game({ players: 3 });
    t.apply([
      { e: "AuctionStarted", auction: { id: "A1", lot: { kind: "property", idx: 1 }, eligible: [pid(0), pid(1), pid(2)], passed: [], high: null, bids: [], startedAt: T0, endsAt: T0 + 10_000, hardEndAt: T0 + 30_000 } },
      { e: "BidPlaced", auctionId: "A1", by: pid(2), amount: 20, endsAt: T0 + 10_000 },
      { e: "BidPlaced", auctionId: "A1", by: pid(1), amount: 30, endsAt: T0 + 10_000 },
    ]);
    t.ok(pid(0), { type: "HostKick", player: pid(1) });
    const a = t.state.pending.find((i) => i.kind === "auction");
    expect(a && a.kind === "auction" && a.auction.high).toEqual({ by: pid(2), amount: 20 });
  });
});

describe("HostTransfer", () => {
  it.each([
    { why: "to self", setup: () => {}, to: 0, out: "INVALID" },
    { why: "to an unknown player", setup: () => {}, to: 9, out: "INVALID" },
    { why: "to a disconnected player", setup: (t: Table) => void connect(t, 1, false), to: 1, out: "INVALID" },
    { why: "to a bankrupt player", setup: (t: Table) => void t.apply([{ e: "PlayerBankrupt", player: pid(1), to: "bank" }]), to: 1, out: "INVALID" },
    { why: "to a connected active player", setup: () => {}, to: 1, out: "ok" },
    { why: "while paused", setup: (t: Table) => void t.ok(pid(0), { type: "HostPause" }), to: 1, out: "ok" },
  ])("$why: $out", ({ setup, to, out }) => {
    const t = Table.game({ players: 3 });
    setup(t);
    expect(code(t, pid(0), { type: "HostTransfer", to: pid(to) })).toBe(out);
    if (out === "ok") expect(t.state.hostSeat).toBe(to);
  });

  it("in the lobby: to a connected player", () => {
    const t = Table.lobby({ players: 2 });
    expect(t.ok(pid(0), { type: "HostTransfer", to: pid(1) })).toEqual([{ e: "HostChanged", from: 0, to: 1, reason: "transfer" }]);
    expect(code(t, pid(0), { type: "HostLock", locked: true })).toBe("NOT_HOST");
  });
});

describe("HostPause and HostResume", () => {
  it("pause, PAUSED for play, ILLEGAL_PHASE for a second pause, resume shifts every deadline", () => {
    const t = Table.game({ players: 3 });
    expect(code(Table.lobby({ players: 2 }), pid(0), { type: "HostPause" })).toBe("ILLEGAL_PHASE");
    expect(code(t, pid(0), { type: "HostResume" })).toBe("ILLEGAL_PHASE");
    const before = t.state.turn.deadlineAt!;
    t.now = T0 + 2_000;
    expect(t.ok(pid(0), { type: "HostPause" })).toEqual([{ e: "GamePaused", reason: "host", at: T0 + 2_000 }]);
    expect(nextDeadlines(t.state)).toEqual([]);
    expect(code(t, pid(0), { type: "Roll", stepId: t.stepId })).toBe("PAUSED");
    expect(code(t, pid(1), { type: "VoteEndGame", yes: true })).toBe("PAUSED");
    expect(code(t, pid(0), { type: "HostPause" })).toBe("ILLEGAL_PHASE");
    expect(code(t, pid(0), { type: "HostKick", player: pid(1) })).toBe("PAUSED");
    expect(code(t, pid(1), { type: "HostResume" })).toBe("NOT_HOST");
    t.now = T0 + 32_000;
    expect(t.ok(pid(0), { type: "HostResume" })).toEqual([{ e: "GameResumed", deltaMs: 30_000 }]);
    expect(t.state.pause).toBeNull();
    expect(t.state.turn.deadlineAt).toBe(before + 30_000);
    expect(t.state.phase).toMatchObject({ opensAt: T0 + 30_000 });
  });

  it("HostResume cannot lift a noHumans pause (ILLEGAL_PHASE)", () => {
    const t = Table.game({ players: 2 });
    t.apply([{ e: "GamePaused", reason: "noHumans", at: T0 }]);
    expect(code(t, pid(0), { type: "HostResume" })).toBe("ILLEGAL_PHASE");
  });

  it("a host pause becomes a noHumans pause when everyone leaves, and ends when someone is back", () => {
    const t = Table.game({ players: 2 });
    t.ok(pid(0), { type: "HostPause" });
    connect(t, 1, false);
    const evs = connect(t, 0, false);
    expect(ofType(evs, "GamePaused")).toEqual([{ e: "GamePaused", reason: "noHumans", at: T0 }]);
    t.now = T0 + 50_000;
    expect(ofType(connect(t, 1, true), "GameResumed")).toEqual([{ e: "GameResumed", deltaMs: 50_000 }]);
    expect(t.state.pause).toBeNull();
  });

  it("a disconnect during a pause gets the full reconnect time after the resume", () => {
    const t = Table.game({ players: 3 });
    t.ok(pid(0), { type: "HostPause" });
    t.now = T0 + 10_000;
    connect(t, 2, false);
    expect(t.player(pid(2)).conn.removeAt).toBe(T0 + 10_000 + RECONNECT);
    t.now = T0 + 100_000;
    t.ok(pid(0), { type: "HostResume" });
    expect(t.player(pid(2)).conn.removeAt).toBe(T0 + 100_000 + RECONNECT);
    // A player who dropped before the pause keeps only the unpaused part used up.
    const u = Table.game({ players: 3 });
    connect(u, 2, false);
    u.now = T0 + 20_000;
    u.ok(pid(0), { type: "HostPause" });
    u.now = T0 + 80_000;
    u.ok(pid(0), { type: "HostResume" });
    expect(u.player(pid(2)).conn.removeAt).toBe(T0 + RECONNECT + 60_000);
  });
});

describe("host migration", () => {
  it("host disconnected 60 s: the role goes to the lowest connected active seat", () => {
    const t = Table.game({ players: 4 });
    connect(t, 1, false);
    t.now = T0 + 1_000;
    connect(t, 0, false);
    const d = deadline(t, "hostMigrate")!;
    expect(d).toMatchObject({ ref: "0", at: T0 + 1_000 + HOST_MIGRATE_MS });
    // Not due yet: nothing.
    t.now = d.at - 1;
    expect(t.ok("system", { type: "Timeout", timerToken: d.timerToken })).toEqual([]);
    t.now = d.at;
    expect(t.ok("system", { type: "Timeout", timerToken: d.timerToken })).toEqual([{ e: "HostChanged", from: 0, to: 2, reason: "migrate" }]);
    expect(deadline(t, "hostMigrate")).toBeUndefined();
  });

  it("a host who comes back in time keeps the role", () => {
    const t = Table.game({ players: 3 });
    connect(t, 0, false);
    const token = deadline(t, "hostMigrate")!.timerToken;
    t.now = T0 + 30_000;
    connect(t, 0, true);
    t.now = T0 + HOST_MIGRATE_MS;
    expect(t.ok("system", { type: "Timeout", timerToken: token })).toEqual([]);
    expect(t.state.hostSeat).toBe(0);
  });

  it("in the lobby too", () => {
    const t = Table.lobby({ players: 3 });
    connect(t, 0, false);
    expect(fire(t, "hostMigrate")).toEqual([{ e: "HostChanged", from: 0, to: 1, reason: "migrate" }]);
  });

  it("host pauses then disconnects: after 60 s the host moves and the new host resumes", () => {
    const t = Table.game({ players: 3 });
    const turnDeadline = t.state.turn.deadlineAt!;
    t.ok(pid(0), { type: "HostPause" });
    t.now = T0 + 1_000;
    connect(t, 0, false);
    expect(nextDeadlines(t.state).map((d) => d.kind)).toEqual(["hostMigrate"]);
    fire(t, "hostMigrate");
    expect(t.state.hostSeat).toBe(1);
    expect(t.now).toBe(T0 + 61_000);
    expect(t.ok(pid(1), { type: "HostResume" })).toEqual([{ e: "GameResumed", deltaMs: 61_000 }]);
    expect(t.state.turn.deadlineAt).toBe(turnDeadline + 61_000);
    expect(t.player(pid(0)).conn.removeAt).toBe(T0 + 61_000 + RECONNECT);
  });
});

describe("bankrupt host", () => {
  it("loses the role at once to the lowest connected active seat", () => {
    const t = Table.game({ players: 3 });
    const evs = t.ok(pid(0), { type: "DeclareBankruptcy" });
    expect(ofType(evs, "HostChanged")).toEqual([{ e: "HostChanged", from: 0, to: 1, reason: "bankrupt" }]);
  });

  it("keeps it when nobody else is connected, but may only transfer or reissue", () => {
    const t = Table.game({ players: 3 });
    connect(t, 1, false);
    connect(t, 2, false);
    t.ok(pid(0), { type: "DeclareBankruptcy" });
    expect(t.state.hostSeat).toBe(0);
    expect(t.state.pause?.reason).toBe("noHumans");
    expect(legalActions(t.state, pid(0), t.now).map((c) => c.type)).toEqual(["HostReissueSeat", "HostReissueSeat", "HostReissueSeat"]);
    expect(code(t, pid(0), { type: "HostPause" })).toBe("ILLEGAL_PHASE");
    expect(code(t, pid(0), { type: "HostReissueSeat", seat: 2 })).toBe("ok");
    expect(code(t, pid(0), { type: "HostTransfer", to: pid(1) })).toBe("INVALID");
    // The first active player back takes the role at once, so the table can pause and kick again.
    const evs = connect(t, 1, true);
    expect(ofType(evs, "HostChanged")).toEqual([{ e: "HostChanged", from: 0, to: 1, reason: "bankrupt" }]);
    expect(t.state.pause).toBeNull();
    expect(t.state.hostSeat).toBe(1);
    expect(code(t, pid(0), { type: "HostTransfer", to: pid(1) })).toBe("NOT_HOST");
    expect(code(t, pid(1), { type: "HostPause" })).toBe("ok");
  });
});

describe("legalActions for the host", () => {
  const types = (cs: Command[]) => cs.map((c) => (c.type === "HostKick" ? `kick ${c.player}` : c.type === "HostTransfer" ? `to ${c.to}` : c.type));

  it("in game: kicks of active players, transfers to connected ones, pause, reissues", () => {
    const t = Table.game({ players: 3 });
    connect(t, 2, false);
    const host = legalActions(t.state, pid(0), t.now).filter((c) => c.type.startsWith("Host"));
    expect(types(host)).toEqual([`kick ${pid(1)}`, `kick ${pid(2)}`, `to ${pid(1)}`, "HostPause", "HostReissueSeat", "HostReissueSeat", "HostReissueSeat"]);
    expect(legalActions(t.state, pid(1), t.now).some((c) => c.type.startsWith("Host"))).toBe(false);
  });

  it("paused by the host: resume, transfer, reissue only, each accepted", () => {
    const t = Table.game({ players: 3 });
    t.ok(pid(0), { type: "HostPause" });
    const cmds = legalActions(t.state, pid(0), t.now);
    expect(types(cmds)).toEqual([`to ${pid(1)}`, `to ${pid(2)}`, "HostResume", "HostReissueSeat", "HostReissueSeat", "HostReissueSeat"]);
    expect(legalActions(t.state, pid(1), t.now)).toEqual([]);
    for (const cmd of cmds) {
      const copy = new Table(t.state, t.secret, t.content);
      copy.now = t.now;
      expect(copy.run(pid(0), cmd).ok, cmd.type).toBe(true);
    }
  });
});
