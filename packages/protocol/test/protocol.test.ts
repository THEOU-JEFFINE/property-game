import { createTestRng, decide, fold, initialSecret, initialState, legalActions } from "@game/engine";
import { describe, expect, it } from "vitest";
import {
  AckMsg,
  Close,
  CmdMsg,
  Command,
  CreateRoomRes,
  Hello,
  HelloVersionProbe,
  isSupportedProtocol,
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
const hello = { protocolVersion: PROTOCOL_VERSION, engineVersion: 1, clientId: "tab-12345678" };

describe("protocol", () => {
  it("is version 2 with an 8 KB cap", () => {
    expect(PROTOCOL_VERSION).toBe(2);
    expect(isSupportedProtocol(2)).toBe(true);
    expect(isSupportedProtocol(1)).toBe(false);
    expect(MAX_MESSAGE_BYTES).toBe(8192);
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

  it("every legal engine command passes the wire schema", () => {
    let s = initialState({ gameId: "g", turnMs: 5000, maxSeats: 12, minPlayers: 1 });
    let secret = initialSecret();
    const rng = createTestRng(1);
    const run = (input: Parameters<typeof decide>[2]) => {
      const r = decide(s, secret, input, { now: 0, rng });
      if (r.ok) {
        s = fold(s, r.events);
        secret = r.secret;
      }
    };
    for (let i = 0; i < 3; i++) run({ actor: "system", cmd: { type: "AddPlayer", name: `p${i}` } });
    for (let i = 0; i < 3; i++) run({ actor: "system", cmd: { type: "PlayerConnection", seat: i, connected: true } });
    run({ actor: 0, cmd: { type: "Start" } });
    run({ actor: 1, cmd: { type: "ProposeTrade", to: 2, offer: 0, ask: 1 } });
    const seen = new Set<string>();
    for (const seat of [0, 1, 2]) {
      for (const cmd of legalActions(s, seat)) {
        seen.add(cmd.type);
        expect(CmdMsg.safeParse({ cmdId: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b", cmd }).success, cmd.type).toBe(true);
      }
    }
    expect(seen.size).toBeGreaterThanOrEqual(6);
  });

  it("rejects malformed commands", () => {
    expect(Command.safeParse({ type: "Roll" }).success).toBe(false);
    expect(Command.safeParse({ type: "Roll", stepId: 1.5 }).success).toBe(false);
    expect(Command.safeParse({ type: "Teleport" }).success).toBe(false);
    expect(Command.safeParse({ type: "ProposeTrade", to: 1, offer: -1, ask: 0 }).success).toBe(false);
    expect(CmdMsg.safeParse({ cmdId: "x", cmd: { type: "Draw" } }).success).toBe(false);
    expect(SyncMsg.safeParse({ fromSeq: 0 }).success).toBe(true);
    expect(SyncMsg.safeParse({ fromSeq: -1 }).success).toBe(false);
  });

  it("server messages", () => {
    const base = { you: { kind: "spectator" }, gameId: "g", code: "ABCDEF", serverNow: 1, seq: 3, hash: "00" };
    expect(Welcome.safeParse({ ...base, events: [] }).success).toBe(true);
    expect(Welcome.safeParse({ ...base, snapshot: { gameId: "g" } }).success).toBe(true);
    expect(Welcome.safeParse(base).success).toBe(false);
    expect(AckMsg.safeParse({ cmdId: "abcdefgh", ok: false, error: { code: "STALE", msg: "" } }).success).toBe(true);
    expect(AckMsg.safeParse({ cmdId: "abcdefgh", ok: false, error: { code: "NOPE", msg: "" } }).success).toBe(false);
    expect(NoticeMsg.safeParse({ kind: "restarting", etaSec: 30 }).success).toBe(true);
    expect(TRANSIENT_ERRORS.has("RETRY_LATER")).toBe(true);
    expect(TRANSIENT_ERRORS.has("STALE")).toBe(false);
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
