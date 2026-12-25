// Group D: connections, reconnect timer and removal, AFK strikes (stage2-design §7).
import { describe, expect, it } from "vitest";
import { nextDeadlines, type GameEvent } from "../../src";
import { addAfkStrike, onPlayerActed } from "../../src/table/afk";
import { removalTimeout } from "../../src/table/connection";
import { T0, Table, pid } from "../fixtures";
import { connect, deadline, evNames, fire, ofType, within } from "../fixtures/table";

const RECONNECT = 180_000;

const auction = (eligible: number[]): GameEvent => ({
  e: "AuctionStarted",
  auction: { id: "A1", lot: { kind: "property", idx: 1 }, eligible: eligible.map(pid), passed: [], high: null, bids: [], startedAt: T0, endsAt: T0 + 10_000, hardEndAt: T0 + 30_000 },
});

const debt = (debtor: number, to: number, amount: number, deadlineAt = T0 + 60_000): GameEvent => ({
  e: "DebtOpened",
  debt: { id: "D1", debtor: pid(debtor), creditors: [{ to: pid(to), amount }], total: amount, reason: "rent", hardDeadlineAt: T0 + 60_000 + RECONNECT, deadlineAt },
});

describe("PlayerConnection", () => {
  it.each([
    { why: "unknown player", player: "ghost", connected: false },
    { why: "already connected", player: pid(1), connected: true },
  ])("no change, no events: $why", ({ player, connected }) => {
    const t = Table.game({ players: 3 });
    expect(t.ok("system", { type: "PlayerConnection", player, connected })).toEqual([]);
  });

  it("disconnect in game starts the reconnect timer; reconnect clears it", () => {
    const t = Table.game({ players: 3 });
    t.now = T0 + 500;
    expect(connect(t, 1, false)).toEqual([{ e: "ConnectionChanged", player: pid(1), connected: false, at: T0 + 500, removeAt: T0 + 500 + RECONNECT }]);
    expect(deadline(t, "removal", pid(1))!.at).toBe(T0 + 500 + RECONNECT);
    t.now = T0 + 9_000;
    expect(connect(t, 1, true)).toEqual([{ e: "ConnectionChanged", player: pid(1), connected: true, at: T0 + 9_000, removeAt: null }]);
    expect(deadline(t, "removal")).toBeUndefined();
  });

  it.each([
    { where: "lobby", t: () => Table.lobby({ players: 2 }) },
    { where: "bankrupt player", t: () => Table.game({ players: 3 }).apply([{ e: "PlayerBankrupt", player: pid(1), to: "bank" }]) },
  ])("no reconnect timer: $where", ({ t: mk }) => {
    const t = mk();
    expect(ofType(connect(t, 1, false), "ConnectionChanged")[0]!.removeAt).toBeNull();
  });

  it("reconnect resets AFK strikes", () => {
    const t = Table.game({ players: 3 });
    connect(t, 1, false);
    within(t, (tx) => addAfkStrike(tx, pid(1), "Roll"));
    expect(evNames(connect(t, 1, true))).toEqual(["ConnectionChanged", "AfkReset"]);
    expect(t.player(pid(1)).conn).toMatchObject({ afkStrikes: 0, removeAt: null });
  });

  it("open trades of a disconnected player are voided", () => {
    const t = Table.game({ players: 3 }).own(1, pid(1));
    t.ok(pid(0), { type: "ProposeTrade", to: pid(1), give: { cash: 50, properties: [], releasePasses: [] }, get: { cash: 0, properties: [1], releasePasses: [] } });
    expect(Object.keys(t.state.trades)).toHaveLength(1);
    const evs = connect(t, 1, false);
    expect(ofType(evs, "TradeUpdated").map((e) => e.trade.status)).toEqual(["void"]);
    expect(t.state.trades).toEqual({});
  });

  it("debts freeze on disconnect, wait for the debtor (only the hard deadline is listed), and unfreeze on reconnect", () => {
    const t = Table.game({ players: 3 }).setCash(pid(1), 0);
    t.apply([debt(1, 2, 100)]);
    t.now = T0 + 20_000;
    const evs = connect(t, 1, false);
    expect(ofType(evs, "DeadlineChanged")).toEqual([{ e: "DeadlineChanged", ref: "D1", deadlineAt: null, frozenRemainingMs: 40_000 }]);
    expect(deadline(t, "debt", "D1")!.at).toBe(T0 + 60_000 + RECONNECT);
    expect(deadline(t, "removal", pid(1))!.at).toBe(T0 + 20_000 + RECONNECT);
    t.now = T0 + 50_000;
    connect(t, 1, true);
    expect(deadline(t, "debt", "D1")!.at).toBe(T0 + 50_000 + 40_000);
  });

  it("disconnect during an auction: auto-pass with an AFK strike; a high bidder keeps the bid", () => {
    const t = Table.game({ players: 4 });
    t.apply([auction([0, 1, 2, 3]), { e: "BidPlaced", auctionId: "A1", by: pid(3), amount: 20, endsAt: T0 + 10_000 }]);
    const evs = connect(t, 1, false);
    expect(evNames(evs)).toEqual(["ConnectionChanged", "AutoAction", "AuctionPassed"]);
    expect(ofType(evs, "AutoAction")[0]).toMatchObject({ player: pid(1), action: "PassAuction", afkStrikes: 1 });
    expect(evNames(connect(t, 3, false))).toEqual(["ConnectionChanged"]);
    const a = t.state.pending[0]!;
    expect(a.kind === "auction" && a.auction.high).toEqual({ by: pid(3), amount: 20 });
  });

  it("the last pass by disconnect closes the auction early", () => {
    const t = Table.game({ players: 3 });
    t.apply([auction([0, 1]), { e: "BidPlaced", auctionId: "A1", by: pid(0), amount: 20, endsAt: T0 + 10_000 }]);
    const evs = connect(t, 1, false);
    expect(evNames(evs)).toContain("AuctionEnded");
    expect(t.state.properties[1]!.owner).toBe(pid(0));
  });
});

describe("all players disconnect", () => {
  it("the game pauses, nobody is removed, and the first one back resumes it", () => {
    const t = Table.game({ players: 3 });
    const turnDeadline = t.state.turn.deadlineAt!;
    connect(t, 1, false);
    connect(t, 2, false);
    t.now = T0 + 1_000;
    const evs = connect(t, 0, false);
    expect(ofType(evs, "GamePaused")).toEqual([{ e: "GamePaused", reason: "noHumans", at: T0 + 1_000 }]);
    expect(nextDeadlines(t.state)).toEqual([]);
    // Long after every reconnect timer would have run out.
    t.now = T0 + 1_000 + 10 * RECONNECT;
    const back = connect(t, 2, true);
    expect(ofType(back, "GameResumed")).toEqual([{ e: "GameResumed", deltaMs: 10 * RECONNECT }]);
    expect(t.state.players.every((p) => p.status === "active")).toBe(true);
    expect(t.state.turn.deadlineAt).toBe(turnDeadline + 10 * RECONNECT);
    // p1 dropped 1 s before the pause: that second counts, the paused time does not.
    expect(t.player(pid(1)).conn.removeAt).toBe(T0 + RECONNECT + 10 * RECONNECT);
    // p0 dropped as the pause began: full time from the resume.
    expect(t.player(pid(0)).conn.removeAt).toBe(t.now + RECONNECT);
  });
});

describe("reconnect timer removal", () => {
  it("removes the player, bankrupt to the bank", () => {
    const t = Table.game({ players: 3 }).own(6, pid(1));
    connect(t, 1, false);
    const evs = fire(t, "removal", pid(1));
    expect(t.now).toBe(T0 + RECONNECT);
    expect(ofType(evs, "PlayerRemoved")).toEqual([{ e: "PlayerRemoved", player: pid(1), reason: "reconnectTimeout" }]);
    expect(ofType(evs, "PlayerBankrupt")).toEqual([{ e: "PlayerBankrupt", player: pid(1), to: "bank" }]);
    expect(t.player(pid(1)).status).toBe("left");
    expect(t.state.properties[6]!.owner).toBeNull();
    expect(deadline(t, "removal")).toBeUndefined();
  });

  it("settles debts first (liquidation), then the rest to the bank", () => {
    const t = Table.game({ players: 3 }).own(6, pid(1)).own(7, pid(1)).setCash(pid(1), 0);
    t.apply([debt(1, 2, 80, T0 + 10 * RECONNECT)]);
    connect(t, 1, false);
    // Keep the frozen debt from firing first: move the debtor's drop time on.
    t.apply([{ e: "DeadlineChanged", ref: "D1", deadlineAt: T0 + 10 * RECONNECT }]);
    const evs = fire(t, "removal", pid(1));
    const n = evNames(evs);
    expect(n.indexOf("MortgageChanged")).toBeLessThan(n.indexOf("PlayerRemoved"));
    expect(ofType(evs, "DebtSettled")[0]).toMatchObject({ debtId: "D1", outcome: "paid" });
    expect(t.player(pid(2)).cash).toBe(1500 + 80);
    expect(ofType(evs, "PlayerBankrupt")[0]!.to).toBe("bank");
  });

  it("removalTimeout ignores a player who is no longer due", () => {
    const t = Table.game({ players: 3 });
    expect(within(t, (tx) => removalTimeout(tx, pid(1)))).toEqual([]);
    expect(within(t, (tx) => removalTimeout(tx, "ghost"))).toEqual([]);
  });

  it("the host role moves when the removed player is the host", () => {
    const t = Table.game({ players: 3 });
    connect(t, 0, false);
    // Fire the removal directly (in real time host migration would come first).
    const d = deadline(t, "removal", pid(0))!;
    t.now = d.at;
    const evs = t.ok("system", { type: "Timeout", timerToken: d.timerToken });
    expect(ofType(evs, "HostChanged")).toEqual([{ e: "HostChanged", from: 0, to: 1, reason: "removed" }]);
    expect(evNames(evs).indexOf("HostChanged")).toBeGreaterThan(evNames(evs).indexOf("PlayerRemoved"));
  });
  it("a host removed with nobody to take over hands the role to the first active player back", () => {
    const t = Table.game({ players: 3 });
    connect(t, 1, false);
    connect(t, 2, false);
    // p0 (host, the only one connected) runs out its AFK timer.
    t.apply([{ e: "AutoAction", player: pid(0), action: "Roll", afkStrikes: 3, removeAt: T0 + 1_000 }]);
    const evs = fire(t, "removal", pid(0));
    expect(ofType(evs, "HostChanged")).toEqual([]);
    expect(t.state.hostSeat).toBe(0);
    expect(t.state.pause?.reason).toBe("noHumans");
    const back = connect(t, 2, true);
    expect(ofType(back, "HostChanged")).toEqual([{ e: "HostChanged", from: 0, to: 2, reason: "removed" }]);
    expect(t.state.pause).toBeNull();
  });
});

describe("AFK strikes", () => {
  it.each([
    { why: "connected, below max", connected: true, strikes: 0, removeAt: null, after: { afkStrikes: 1, removeAt: null } },
    { why: "connected, reaches max", connected: true, strikes: 2, removeAt: null, after: { afkStrikes: 3, removeAt: T0 + RECONNECT } },
    { why: "connected, past max with a timer", connected: true, strikes: 3, removeAt: T0 + 5, after: { afkStrikes: 4, removeAt: T0 + 5 } },
    { why: "disconnected keeps the reconnect timer", connected: false, strikes: 2, removeAt: T0 + 7, after: { afkStrikes: 3, removeAt: T0 + 7 } },
  ])("$why", ({ connected, strikes, removeAt, after }) => {
    const t = Table.game({ players: 3 });
    t.apply([
      { e: "ConnectionChanged", player: pid(1), connected, at: T0, removeAt },
      { e: "AutoAction", player: pid(1), action: "Roll", afkStrikes: strikes, removeAt },
    ]);
    const evs = within(t, (tx) => addAfkStrike(tx, pid(1), "EndTurn"));
    expect(evs).toEqual([{ e: "AutoAction", player: pid(1), action: "EndTurn", ...after }]);
  });

  it("an unknown player gets nothing", () => {
    expect(within(Table.game({ players: 2 }), (tx) => addAfkStrike(tx, "ghost", "Roll"))).toEqual([]);
  });

  it.each([
    { why: "no strikes, no timer", connected: true, strikes: 0, removeAt: null, reset: false },
    { why: "strikes", connected: true, strikes: 1, removeAt: null, reset: true },
    { why: "AFK timer while connected", connected: true, strikes: 0, removeAt: T0 + 1, reset: true },
    { why: "disconnected, reconnect timer only", connected: false, strikes: 0, removeAt: T0 + 1, reset: false },
  ])("onPlayerActed: $why -> reset $reset", ({ connected, strikes, removeAt, reset }) => {
    const t = Table.game({ players: 2 });
    t.apply([
      { e: "ConnectionChanged", player: pid(1), connected, at: T0, removeAt },
      { e: "AutoAction", player: pid(1), action: "Roll", afkStrikes: strikes, removeAt },
    ]);
    expect(within(t, (tx) => onPlayerActed(tx, pid(1)))).toEqual(reset ? [{ e: "AfkReset", player: pid(1) }] : []);
  });

  it("three missed turns start the are-you-still-there timer; any command clears it; expiry removes", () => {
    const t = Table.game({ players: 3 });
    // Let p0's turn time out until the third strike starts the timer.
    let guard = 0;
    while (t.player(pid(0)).conn.removeAt === null && guard++ < 40) {
      const d = nextDeadlines(t.state)[0]!;
      t.now = Math.max(t.now, d.at);
      t.ok("system", { type: "Timeout", timerToken: d.timerToken });
    }
    const p0 = t.player(pid(0));
    expect(p0.conn.afkStrikes).toBe(3);
    expect(p0.conn.removeAt).toBe(t.now + RECONNECT);
    // Any accepted command clears strikes and the timer.
    t.ok(pid(0), { type: "VoteEndGame", yes: true });
    expect(t.player(pid(0)).conn).toMatchObject({ afkStrikes: 0, removeAt: null });
  });

  it("the AFK timer of a connected player removes them when it runs out", () => {
    const t = Table.game({ players: 3 });
    t.apply([{ e: "AutoAction", player: pid(2), action: "Roll", afkStrikes: 3, removeAt: T0 + 1_000 }]);
    const evs = fire(t, "removal", pid(2));
    expect(ofType(evs, "PlayerRemoved")).toEqual([{ e: "PlayerRemoved", player: pid(2), reason: "reconnectTimeout" }]);
  });
});
