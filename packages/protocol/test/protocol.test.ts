import { ENGINE_VERSION } from "@game/engine";
import { describe, expect, it } from "vitest";
import {
  AckMsg,
  Close,
  CmdMsg,
  Command,
  CreateRoomRes,
  EvMsg,
  GameEvent,
  RulesOverrides,
  SystemCommand,
  Hello,
  HelloVersionProbe,
  isSupportedProtocol,
  MIN_COMPATIBLE_PROTOCOL,
  SUPPORTED_PROTOCOL_VERSIONS,
  MAX_MESSAGE_BYTES,
  NoticeMsg,
  PROTOCOL_VERSION,
  RejoinReq,
  ROOM_CODE_ALPHABET,
  RoomCode,
  JoinSeatReq,
  SyncMsg,
  TRANSIENT_ERRORS,
  Welcome,
} from "../src";

const token = "A".repeat(22);
const hello = { protocolVersion: PROTOCOL_VERSION, engineVersion: ENGINE_VERSION, clientId: "tab-12345678" };

describe("protocol", () => {
  it("is version 3 with an 8 KB cap", () => {
    expect(PROTOCOL_VERSION).toBe(3);
    expect(isSupportedProtocol(3)).toBe(true);
    expect(isSupportedProtocol(2)).toBe(false);
    expect(MAX_MESSAGE_BYTES).toBe(8192);
  });

  it("accepts N and N-1 but never below the first rules-engine version (plan §10)", () => {
    expect(SUPPORTED_PROTOCOL_VERSIONS).toContain(PROTOCOL_VERSION);
    expect(SUPPORTED_PROTOCOL_VERSIONS.includes(PROTOCOL_VERSION - 1)).toBe(PROTOCOL_VERSION - 1 >= MIN_COMPATIBLE_PROTOCOL);
    expect(SUPPORTED_PROTOCOL_VERSIONS.every((v) => v >= MIN_COMPATIBLE_PROTOCOL && v <= PROTOCOL_VERSION)).toBe(true);
    expect(isSupportedProtocol(PROTOCOL_VERSION + 1)).toBe(false);
  });

  it("hello needs exactly one credential", () => {
    expect(Hello.safeParse({ ...hello, seatToken: token, lastSeq: 4 }).success).toBe(true);
    expect(Hello.safeParse({ ...hello, spectatorTicket: "x".repeat(40) }).success).toBe(true);
    expect(Hello.safeParse(hello).success).toBe(false);
    expect(Hello.safeParse({ ...hello, seatToken: token, spectatorTicket: "x".repeat(40) }).success).toBe(false);
    expect(Hello.safeParse({ ...hello, seatToken: "short" }).success).toBe(false);
    // A future client with a new shape still exposes its version.
    expect(HelloVersionProbe.safeParse({ protocolVersion: 9, engineVersion: 9, auth: {} }).success).toBe(true);
  });

  it("command samples pass the wire schema", () => {
    const offer = { cash: 50, properties: [1, 3], releasePasses: ["a11"] };
    const samples: unknown[] = [
      { type: "Roll", stepId: 3 },
      { type: "ChooseShuttle", stepId: 3, steps: 7 },
      { type: "PlaceBid", auctionId: "A4", amount: 120 },
      { type: "Build", idx: 6, size: "large" },
      { type: "ResolveMortgageTransfer", choices: [{ idx: 3, payOffNow: true }] },
      { type: "ProposeTrade", to: "p1", give: offer, get: { cash: 0, properties: [], releasePasses: [] } },
      { type: "CounterTrade", tradeId: "T2", revision: 2, give: offer, get: offer },
      { type: "DeclareBankruptcy", debtId: "D9" },
      { type: "DeclareBankruptcy" },
      { type: "SetProfile", name: "Ana", color: "#12ab34", initials: "AN" },
      { type: "HostSetRules", preset: "party12", overrides: { boostDie: false, timers: { rollMs: 2000 } } },
      { type: "HostReissueSeat", seat: 4 },
    ];
    for (const cmd of samples) expect(CmdMsg.safeParse({ cmdId: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b", cmd }).success, JSON.stringify(cmd)).toBe(true);
    expect(SystemCommand.safeParse({ type: "AddPlayer", playerId: "system", name: "x" }).success).toBe(false);
    expect(SystemCommand.safeParse({ type: "Timeout", timerToken: "turn:3:1000" }).success).toBe(true);
  });

  it("event samples pass the wire schema", () => {
    const events: unknown[] = [
      { e: "PhaseChanged", phase: { t: "buyDecision", player: "p0", idx: 6 }, stepId: 4, deadlineAt: 1000 },
      { e: "DiceRolled", player: "p0", dice: { d1: 3, d2: 3, boost: "bonus" }, isDouble: true, throwSeed: 77, purpose: "move" },
      { e: "MoneyTransferred", from: "p0", to: "jackpot", amount: 200, reason: "tax" },
      { e: "DebtOpened", debt: { id: "D3", debtor: "p1", creditors: [{ to: "p0", amount: 300 }], total: 300, reason: "rent", deadlineAt: null, frozenRemainingMs: 5000, hardDeadlineAt: 200000 } },
      { e: "TradeActivity", tradeId: "T1", status: "open" },
      { e: "GameEnded", winners: ["p2"], reason: "lastStanding", netWorths: { p2: 4000, p0: 0 }, seedReveal: "ab.cd" },
      { e: "AutoAction", player: "p0", action: "Roll", afkStrikes: 2, removeAt: null },
    ];
    for (const e of events) expect(GameEvent.safeParse(e).success, JSON.stringify(e)).toBe(true);
    expect(GameEvent.safeParse({ e: "Teleported" }).success).toBe(false);
    expect(EvMsg.safeParse({ seq: 2, events: [{ e: "Nope" }] }).success).toBe(false);
  });

  it("rules overrides are deep partial and bounded", () => {
    expect(RulesOverrides.safeParse({ afk: { reconnectMs: 120_000 } }).success).toBe(true);
    expect(RulesOverrides.safeParse({ afk: { reconnectMs: 5_000 } }).success).toBe(false);
    expect(RulesOverrides.safeParse({ end: { mode: "rounds", maxRounds: 20 } }).success).toBe(true);
    expect(RulesOverrides.safeParse({ cellFine: -1 }).success).toBe(false);
  });

  it("rejects malformed commands", () => {
    expect(Command.safeParse({ type: "Roll" }).success).toBe(false);
    expect(Command.safeParse({ type: "Roll", stepId: 1.5 }).success).toBe(false);
    expect(Command.safeParse({ type: "Teleport" }).success).toBe(false);
    expect(Command.safeParse({ type: "ProposeTrade", to: "p1", give: { cash: -1, properties: [], releasePasses: [] }, get: { cash: 0, properties: [], releasePasses: [] } }).success).toBe(false);
    expect(Command.safeParse({ type: "Build", idx: 6, size: "medium" }).success).toBe(false);
    expect(CmdMsg.safeParse({ cmdId: "x", cmd: { type: "Roll", stepId: 1 } }).success).toBe(false);
    expect(SyncMsg.safeParse({ fromSeq: 0 }).success).toBe(true);
    expect(SyncMsg.safeParse({ fromSeq: -1 }).success).toBe(false);
  });

  it("server messages", () => {
    const base = { you: { kind: "spectator" }, gameId: "g", code: "ABCDEF", serverNow: 1, seq: 3, hash: "00" };
    expect(Welcome.safeParse({ ...base, events: [] }).success).toBe(true);
    expect(Welcome.safeParse({ ...base, snapshot: { gameId: "g" } }).success).toBe(true);
    expect(Welcome.safeParse(base).success).toBe(false);
    expect(Welcome.safeParse({ ...base, you: { kind: "player", seat: 2, playerId: "p2", isHost: false }, events: [] }).success).toBe(true);
    expect(AckMsg.safeParse({ cmdId: "abcdefgh", ok: false, error: { code: "STALE", msg: "" } }).success).toBe(true);
    expect(AckMsg.safeParse({ cmdId: "abcdefgh", ok: true, seq: 4, seatToken: token }).success).toBe(true);
    expect(AckMsg.safeParse({ cmdId: "abcdefgh", ok: false, error: { code: "NOPE", msg: "" } }).success).toBe(false);
    expect(NoticeMsg.safeParse({ kind: "restarting", etaSec: 30 }).success).toBe(true);
    expect(TRANSIENT_ERRORS.has("RETRY_LATER")).toBe(true);
    expect(TRANSIENT_ERRORS.has("STALE")).toBe(false);
    expect(TRANSIENT_ERRORS.has("NOT_YET")).toBe(true);
    expect(Object.values(Close).every((c) => c >= 4000)).toBe(true);
  });

  it("REST shapes and room codes", () => {
    expect(ROOM_CODE_ALPHABET).toHaveLength(32);
    expect(ROOM_CODE_ALPHABET.split("").every((c) => RoomCode.safeParse(c.repeat(6)).success)).toBe(true);
    expect(RoomCode.safeParse("ABCDE0").success).toBe(false);
    expect(CreateRoomRes.safeParse({ code: "ABCDEF", gameId: "g", seatToken: token, seat: 0 }).success).toBe(true);
    expect(JoinSeatReq.safeParse({ nickname: "  ana  " })).toMatchObject({ success: true, data: { nickname: "ana" } });
    expect(JoinSeatReq.safeParse({ nickname: "a\u0007b" }).success).toBe(false);
    expect(JoinSeatReq.safeParse({ nickname: "x".repeat(25) }).success).toBe(false);
    expect(RejoinReq.safeParse({}).success).toBe(true);
  });
});
