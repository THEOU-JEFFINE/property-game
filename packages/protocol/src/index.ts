import { z } from "zod";
export { ENGINE_VERSION } from "@game/engine";

/** Bumped on any breaking wire change. Server and client accept N and N-1 (plan §10). */
export const PROTOCOL_VERSION = 1;

/** Message type names used on the Colyseus channel. */
export const Msg = {
  /** client → server: a command envelope */
  Cmd: "cmd",
  /** client → server: ask for events after a seq */
  Sync: "sync",
  /** server → client: sent once on join */
  Hello: "hello",
  /** server → client: result of a command, correlated by cmdId */
  Ack: "ack",
  /** server → client: an ordered batch of events */
  Batch: "batch",
  /** server → client: one page of missed batches, answering a Sync */
  SyncReply: "syncReply",
} as const;

export const CmdId = z.string().min(8).max(64);

/** Stage 0 has a single echo command. Stage 1 replaces this with the toy engine's commands. */
export const EchoCommand = z.object({ kind: z.literal("echo"), text: z.string().min(1).max(200) });
export type EchoCommand = z.infer<typeof EchoCommand>;

export const CmdEnvelope = z.object({ cmdId: CmdId, cmd: EchoCommand });
export type CmdEnvelope = z.infer<typeof CmdEnvelope>;

export const SyncRequest = z.object({ fromSeq: z.number().int().min(1) });
export type SyncRequest = z.infer<typeof SyncRequest>;

/** Most batches one SyncReply carries. Plan §6.3: Stage 1 sends a snapshot instead when far behind. */
export const SYNC_PAGE_SIZE = 200;

export interface SyncReply {
  batches: Batch[];
  /** The room's latest seq when the reply was built. */
  head: number;
  /** True if batches stop before head; the client asks again. */
  more: boolean;
}

export const JoinOptions = z.object({ nickname: z.string().trim().min(1).max(24).optional() });
export type JoinOptions = z.infer<typeof JoinOptions>;

export type GameEvent = { e: "Echoed"; by: string; text: string };

export interface Hello {
  protocol: number;
  engine: number;
  roomCode: string;
  lastSeq: number;
}

export type Ack =
  | { cmdId: string; status: "accepted"; seq: number }
  | { cmdId: string; status: "duplicate"; seq: number }
  | { cmdId: string; status: "rejected"; reason: string };

/** One journal row: everything a command produced, in order. */
export interface Batch {
  seq: number;
  events: GameEvent[];
}

export const ROOM_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O, 1/I
export const RoomCode = z.string().regex(/^[A-HJ-NP-Z2-9]{6}$/);
