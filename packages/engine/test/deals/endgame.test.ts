// Group C: end modes, winners, GameEnded, end vote.
import { describe, expect, it } from "vitest";
import { nextDeadlines, type EndRule, type GameEvent } from "../../src";
import { checkEndAtTurnBoundary, checkGameEnd, endGame, endVoteOutcome, legalEndVote, recheckEndVote } from "../../src/deals/endgame";
import { T0, Table, pid } from "../fixtures";
import { within } from "../fixtures/deals";

const off = (player: string): GameEvent => ({ e: "ConnectionChanged", player, connected: false, at: T0, removeAt: T0 + 180_000 });

describe("checkEndAtTurnBoundary", () => {
  const cases: { name: string; end: EndRule; endAt?: number; nextRound: number; now?: number; rich?: number; reason: string | null }[] = [
    { name: "lastStanding never ends at a boundary", end: { mode: "lastStanding" }, nextRound: 99, reason: null },
    { name: "rounds: next round within the limit", end: { mode: "rounds", maxRounds: 3 }, nextRound: 3, reason: null },
    { name: "rounds: past the limit", end: { mode: "rounds", maxRounds: 3 }, nextRound: 4, reason: "rounds" },
    { name: "timed: before endAt", end: { mode: "timed", minutes: 1 }, endAt: T0 + 60_000, now: T0 + 59_999, nextRound: 1, reason: null },
    { name: "timed: at endAt", end: { mode: "timed", minutes: 1 }, endAt: T0 + 60_000, now: T0 + 60_000, nextRound: 1, reason: "timed" },
    { name: "roundsOrTimed: rounds", end: { mode: "roundsOrTimed", maxRounds: 2, minutes: 9 }, endAt: T0 + 1e6, nextRound: 3, reason: "rounds" },
    { name: "roundsOrTimed: time", end: { mode: "roundsOrTimed", maxRounds: 2, minutes: 1 }, endAt: T0, nextRound: 2, reason: "timed" },
    { name: "roundsOrTimed: neither", end: { mode: "roundsOrTimed", maxRounds: 2, minutes: 1 }, endAt: T0 + 1, nextRound: 2, reason: null },
    { name: "netWorthTarget: below", end: { mode: "netWorthTarget", target: 2_000 }, nextRound: 1, rich: 1_999, reason: null },
    { name: "netWorthTarget: reached", end: { mode: "netWorthTarget", target: 2_000 }, nextRound: 1, rich: 2_000, reason: "target" },
  ];
  it.each(cases)("$name", ({ end, endAt, nextRound, now, rich, reason }) => {
    const t = Table.game({ players: 3, rules: { end } });
    if (endAt !== undefined) t.state = { ...t.state, endAt };
    if (rich !== undefined) t.setCash(pid(2), rich);
    let ended = false;
    const evs = within(t, (tx) => (ended = checkEndAtTurnBoundary(tx, { player: pid(1), round: nextRound })), now ?? T0);
    expect(ended).toBe(reason !== null);
    if (reason === null) expect(evs).toEqual([]);
    else expect(t.state.phase).toMatchObject({ t: "gameOver", reason });
  });
});

describe("endGame", () => {
  it("winners: highest net worth among active players, ties all win; GameEnded carries netWorths and the seed reveal", () => {
    const t = Table.game({ players: 4 }).own(1, pid(1), { mortgaged: true }).setCash(pid(1), 1470).own(5, pid(3)).setCash(pid(3), 1300);
    t.apply([{ e: "PlayerBankrupt", player: pid(2), to: "bank" }]).setCash(pid(2), 9_000);
    const evs = within(t, (tx) => endGame(tx, "rounds"));
    expect(evs[0]).toEqual({
      e: "GameEnded",
      winners: [pid(0), pid(1), pid(3)],
      reason: "rounds",
      netWorths: { [pid(0)]: 1500, [pid(1)]: 1500, [pid(2)]: 9000, [pid(3)]: 1500 },
      seedReveal: "00.11",
    });
    expect(t.state.phase).toEqual({ t: "gameOver", winners: [pid(0), pid(1), pid(3)], reason: "rounds" });
    expect(nextDeadlines(t.state)).toEqual([]);
    // Over is over.
    expect(within(t, (tx) => endGame(tx, "vote"))).toEqual([]);
    expect(t.run(pid(0), { type: "VoteEndGame", yes: true })).toMatchObject({ ok: false, error: { code: "ILLEGAL_PHASE" } });
  });

  it("a single richest player wins alone", () => {
    const t = Table.game({ players: 3 }).own(9, pid(2));
    within(t, (tx) => endGame(tx, "target"));
    expect(t.state.phase).toMatchObject({ winners: [pid(2)] });
  });

  it("checkGameEnd: only with at most one active player", () => {
    const t = Table.game({ players: 3 }).apply([{ e: "PlayerBankrupt", player: pid(1), to: "bank" }]);
    expect(within(t, (tx) => checkGameEnd(tx))).toEqual([]);
    t.apply([{ e: "PlayerRemoved", player: pid(0), reason: "kicked" }]);
    within(t, (tx) => checkGameEnd(tx));
    expect(t.state.phase).toEqual({ t: "gameOver", winners: [pid(2)], reason: "lastStanding" });
  });
});

describe("end vote", () => {
  const outcomes: { threshold: "majorityConnectedHumans" | "allConnectedHumans"; voters: number; yes: number; no: number; out: string | null }[] = [
    { threshold: "majorityConnectedHumans", voters: 3, yes: 2, no: 0, out: "pass" },
    { threshold: "majorityConnectedHumans", voters: 4, yes: 2, no: 0, out: null },
    { threshold: "majorityConnectedHumans", voters: 4, yes: 2, no: 2, out: "fail" },
    { threshold: "majorityConnectedHumans", voters: 5, yes: 2, no: 2, out: null },
    { threshold: "majorityConnectedHumans", voters: 2, yes: 2, no: 0, out: "pass" },
    { threshold: "majorityConnectedHumans", voters: 2, yes: 1, no: 1, out: "fail" },
    { threshold: "majorityConnectedHumans", voters: 1, yes: 1, no: 0, out: null },
    { threshold: "allConnectedHumans", voters: 3, yes: 2, no: 0, out: null },
    { threshold: "allConnectedHumans", voters: 3, yes: 3, no: 0, out: "pass" },
    { threshold: "allConnectedHumans", voters: 3, yes: 2, no: 1, out: "fail" },
    { threshold: "allConnectedHumans", voters: 1, yes: 0, no: 1, out: null },
  ];
  it.each(outcomes)("$threshold with $voters voters, $yes yes / $no no: $out", ({ threshold, voters, yes, no, out }) => {
    const t = Table.game({ players: 2, rules: { endVote: { threshold } } });
    const ids = (n: number, from: number) => Array.from({ length: n }, (_, i) => pid(from + i));
    expect(endVoteOutcome(t.state, { yes: ids(yes, 0), no: ids(no, yes), openedAt: T0 }, voters)).toBe(out);
  });

  it("opens with yes, passes by majority through decide", () => {
    const t = Table.game({ players: 3 });
    expect(t.run(pid(0), { type: "VoteEndGame", yes: false })).toMatchObject({ ok: false, error: { code: "ILLEGAL_PHASE" } });
    t.ok(pid(0), { type: "VoteEndGame", yes: true });
    expect(t.state.endVote).toEqual({ yes: [pid(0)], no: [], openedAt: T0 });
    expect(t.run(pid(0), { type: "VoteEndGame", yes: true })).toMatchObject({ ok: false, error: { code: "INVALID" } });
    const evs = t.ok(pid(1), { type: "VoteEndGame", yes: true });
    expect(evs.find((e) => e.e === "GameEnded")).toMatchObject({ reason: "vote" });
    expect(t.state.phase.t).toBe("gameOver");
  });

  it("a player may change sides; the vote fails once it cannot pass", () => {
    const t = Table.game({ players: 4 });
    t.ok(pid(0), { type: "VoteEndGame", yes: true });
    t.ok(pid(1), { type: "VoteEndGame", yes: false });
    t.ok(pid(1), { type: "VoteEndGame", yes: true });
    expect(t.state.endVote).toMatchObject({ yes: [pid(0), pid(1)], no: [] });
    t.ok(pid(2), { type: "VoteEndGame", yes: false });
    t.ok(pid(0), { type: "VoteEndGame", yes: false });
    expect(t.state.endVote).toBeNull();
  });

  it("votes of players who drop are discarded and the vote is recounted", () => {
    const t = Table.game({ players: 3 });
    t.ok(pid(0), { type: "VoteEndGame", yes: true });
    t.ok(pid(2), { type: "VoteEndGame", yes: false });
    // p2 drops: their no vote goes, and the remaining 2 voters (1 yes) do not pass yet.
    t.apply([off(pid(2))]);
    expect(within(t, (tx) => recheckEndVote(tx))).toEqual([{ e: "EndVoteChanged", vote: { yes: [pid(0)], no: [], openedAt: T0 } }]);
    expect(within(t, (tx) => recheckEndVote(tx))).toEqual([]);
    // p1 drops too: a lone voter can neither pass nor fail it.
    t.apply([off(pid(1))]);
    expect(within(t, (tx) => recheckEndVote(tx))).toEqual([]);
    expect(t.state.endVote).not.toBeNull();
  });

  it("a disconnected or out player cannot vote", () => {
    const t = Table.game({ players: 3 }).apply([off(pid(2)), { e: "PlayerBankrupt", player: pid(1), to: "bank" }]);
    expect(t.run(pid(2), { type: "VoteEndGame", yes: true })).toMatchObject({ ok: false, error: { code: "INVALID" } });
    expect(legalEndVote(t.state, t.player(pid(2)), t.now)).toEqual([]);
    expect(legalEndVote(t.state, t.player(pid(1)), t.now)).toEqual([]);
  });

  it("expires after 60 s through Timeout", () => {
    const t = Table.game({ players: 4 });
    t.ok(pid(0), { type: "VoteEndGame", yes: true });
    const d = nextDeadlines(t.state).find((x) => x.kind === "endVote")!;
    expect(d.at).toBe(T0 + 60_000);
    t.now = d.at;
    expect(t.ok("system", { type: "Timeout", timerToken: d.timerToken })).toContainEqual({ e: "EndVoteChanged", vote: null });
    expect(t.state.endVote).toBeNull();
  });

  it("legalEndVote offers the sides the player is not on, and each is accepted", () => {
    const t = Table.game({ players: 4 });
    expect(legalEndVote(t.state, t.player(pid(1)), t.now)).toEqual([{ type: "VoteEndGame", yes: true }]);
    t.ok(pid(0), { type: "VoteEndGame", yes: true });
    expect(legalEndVote(t.state, t.player(pid(0)), t.now)).toEqual([{ type: "VoteEndGame", yes: false }]);
    const both = legalEndVote(t.state, t.player(pid(1)), t.now);
    expect(both).toEqual([{ type: "VoteEndGame", yes: true }, { type: "VoteEndGame", yes: false }]);
    for (const cmd of both) {
      const c = Table.game({ players: 4 });
      c.ok(pid(0), { type: "VoteEndGame", yes: true });
      expect(c.run(pid(1), cmd).ok).toBe(true);
    }
  });
});
