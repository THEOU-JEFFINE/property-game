import type { GameState } from "@game/engine";
import { z } from "zod";
import { Command, PlayerId, WireError } from "./commands";
import { GameEvent } from "./events";

/** UUID or any url-safe id, 8..64 chars. */
export const CmdId = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
/** Random per tab, kept in sessionStorage. Used to tell tabs of one seat apart. */
export const ClientId = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
/** 128 random bits, base64url without padding. */
export const SeatToken = z.string().regex(/^[A-Za-z0-9_-]{22}$/);
/** Opaque signed spectator ticket. */
export const SpectatorTicket = z.string().min(16).max(2048);
const Seq = z.number().int().min(0);
const Seat = z.number().int().min(0).max(11);
const Ms = z.number().finite();

// ---------- client to server ----------

/**
 * First message after every socket open (first join, SDK reconnect, rejoin).
 * Exactly one of seatToken / spectatorTicket. takeover is set only by "Play here".
 */
export const Hello = z
  .object({
    protocolVersion: z.number().int(),
    engineVersion: z.number().int(),
    clientId: ClientId,
    seatToken: SeatToken.optional(),
    spectatorTicket: SpectatorTicket.optional(),
    lastSeq: Seq.optional(),
    takeover: z.boolean().optional(),
  })
  .refine((h) => (h.seatToken === undefined) !== (h.spectatorTicket === undefined), {
    message: "exactly one of seatToken or spectatorTicket",
  });
export type Hello = z.infer<typeof Hello>;

/** Read before the full Hello parse, so a newer client still gets notice{protocolMismatch}. */
export const HelloVersionProbe = z.looseObject({ protocolVersion: z.number(), engineVersion: z.number() });

export const CmdMsg = z.object({ cmdId: CmdId, cmd: Command });
export type CmdMsg = z.infer<typeof CmdMsg>;

/** fromSeq 0 asks for a snapshot. */
export const SyncMsg = z.object({ fromSeq: Seq });
export type SyncMsg = z.infer<typeof SyncMsg>;

export const PingMsg = z.object({ t0: Ms });
export type PingMsg = z.infer<typeof PingMsg>;

export const ClientMessages = { hello: Hello, cmd: CmdMsg, sync: SyncMsg, ping: PingMsg } as const;
export interface ClientPayloads {
  hello: Hello;
  cmd: CmdMsg;
  sync: SyncMsg;
  ping: PingMsg;
}

// ---------- server to client ----------

/** Full event schema (events.ts). Snapshots are checked only loosely: the hash check covers them. */
const EventSchema = GameEvent;
const StateSchema = z.custom<GameState>((v) => typeof v === "object" && v !== null && typeof (v as { gameId?: unknown }).gameId === "string");

export const You = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("player"), seat: Seat, playerId: PlayerId, isHost: z.boolean() }),
  z.object({ kind: z.literal("spectator") }),
]);
export type You = z.infer<typeof You>;

export const Cause = z.object({ cmdId: CmdId, by: Seat });
export type Cause = z.infer<typeof Cause>;

/** One accepted command (or system command): events already redacted for the receiver. */
export const EvBatch = z.object({ seq: z.number().int().min(1), events: z.array(EventSchema), cause: Cause.optional() });
export type EvBatch = z.infer<typeof EvBatch>;

/** Live event message. hash = stateHash(projectFor(state after seq, receiver)), at checkpoints only. */
export const EvMsg = EvBatch.extend({ hash: z.string().optional() });
export type EvMsg = z.infer<typeof EvMsg>;

/**
 * Reply to hello and to sync. After applying it the client is at `seq` (the room head
 * when it was built) and its state hash must equal `hash`.
 * Exactly one of snapshot (projected state at seq) or events (batches lastSeq+1..seq, maybe empty).
 */
export const Welcome = z
  .object({
    you: You,
    gameId: z.string(),
    code: z.string(),
    serverNow: Ms,
    seq: Seq,
    hash: z.string(),
    snapshot: StateSchema.optional(),
    events: z.array(EvBatch).optional(),
    /** sha256(seed || salt) hex, fixed at create. The seed and salt are revealed in GameEnded.seedReveal. */
    seedCommitment: z.string().optional(),
  })
  .refine((w) => (w.snapshot === undefined) !== (w.events === undefined), { message: "exactly one of snapshot or events" });
export type Welcome = z.infer<typeof Welcome>;

export const AckMsg = z.discriminatedUnion("ok", [
  /** seatToken: only in the host's ack for HostReissueSeat (never journaled, never broadcast). */
  z.object({ cmdId: CmdId, ok: z.literal(true), seq: z.number().int().min(1), seatToken: SeatToken.optional() }),
  z.object({ cmdId: z.string().max(64), ok: z.literal(false), error: WireError }),
]);
export type AckMsg = z.infer<typeof AckMsg>;

export const PongMsg = z.object({ t0: Ms, serverNow: Ms });
export type PongMsg = z.infer<typeof PongMsg>;

export const NoticeKind = z.enum(["restarting", "superseded", "protocolMismatch", "kicked", "roomClosed", "suspended"]);
export type NoticeKind = z.infer<typeof NoticeKind>;

export const NoticeMsg = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("restarting"), etaSec: z.number().int().min(0) }),
  z.object({ kind: z.literal("superseded") }),
  z.object({ kind: z.literal("protocolMismatch"), serverProtocol: z.number().int(), serverEngine: z.number().int() }),
  z.object({ kind: z.literal("kicked") }),
  z.object({ kind: z.literal("roomClosed") }),
  z.object({ kind: z.literal("suspended") }),
]);
export type NoticeMsg = z.infer<typeof NoticeMsg>;

export const ServerMessages = { welcome: Welcome, ev: EvMsg, ack: AckMsg, pong: PongMsg, notice: NoticeMsg } as const;
export interface ServerPayloads {
  welcome: Welcome;
  ev: EvMsg;
  ack: AckMsg;
  pong: PongMsg;
  notice: NoticeMsg;
}
