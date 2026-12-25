/** Bumped on any breaking wire change. v1 Stage 0 echo, v2 Stage 1 toy game, v3 Stage 2 rules engine. */
export const PROTOCOL_VERSION = 3;

/** First protocol of the rules engine. v1 and v2 spoke for other games and are never accepted. */
export const MIN_COMPATIBLE_PROTOCOL = 3;
/** Plan §10: server and client accept N and N-1, never below MIN_COMPATIBLE_PROTOCOL. */
export const SUPPORTED_PROTOCOL_VERSIONS: readonly number[] = [PROTOCOL_VERSION - 1, PROTOCOL_VERSION].filter((v) => v >= MIN_COMPATIBLE_PROTOCOL);
export const isSupportedProtocol = (v: number): boolean => SUPPORTED_PROTOCOL_VERSIONS.includes(v);

/** Largest inbound message (client to server), in bytes. Also the ws maxPayload. */
export const MAX_MESSAGE_BYTES = 8 * 1024;

/** Colyseus message type names. */
export const Msg = {
  // client to server
  Hello: "hello",
  Cmd: "cmd",
  Sync: "sync",
  Ping: "ping",
  // server to client
  Welcome: "welcome",
  Ev: "ev",
  Ack: "ack",
  Pong: "pong",
  Notice: "notice",
} as const;
export type MsgType = (typeof Msg)[keyof typeof Msg];

/**
 * WebSocket close codes the server uses. 1000-4010 belong to the WebSocket spec and
 * Colyseus (4001 = server shutdown, 4002 = with error, 4010 = may try reconnect).
 * Ours start at 4100. The client never auto-reconnects or auto-rejoins on any 41xx code.
 */
export const Close = {
  /** Colyseus: graceful shutdown or deploy. Client rejoins with backoff. */
  ServerShutdown: 4001,
  /** Colyseus: rate backstop (maxMessagesPerSecond) or an error. Client rejoins with backoff. */
  WithError: 4002,
  /** A newer tab or device took this seat. Show "Play here". */
  Superseded: 4100,
  /** Protocol or engine version not supported. Hard reload. */
  ProtocolMismatch: 4101,
  /** Host removed this player. */
  Kicked: 4102,
  /** Room finished or archived. */
  RoomClosed: 4103,
  /** A spectator sent a cmd, or another protocol rule was broken. */
  PolicyViolation: 4104,
  /** Seat token or spectator ticket invalid or expired. Client may fetch a new ticket once. */
  AuthFailed: 4105,
  /** No valid hello within HELLO_TIMEOUT_MS. */
  HelloTimeout: 4106,
  /** Spectator cap reached. */
  RoomFull: 4107,
  /** The same clientId bound the seat on another socket (a duplicated tab). Treated like Superseded. */
  Replaced: 4108,
} as const;
export type CloseCode = (typeof Close)[keyof typeof Close];

/** Numbers shared by server, client and tests. See docs/stage1-design.md. */
export const Limits = {
  HELLO_TIMEOUT_MS: 5_000,
  PING_INTERVAL_MS: 5_000,
  /** Clock offset uses the min-RTT sample of the last N pongs. */
  CLOCK_SAMPLES: 8,
  /** In-memory ring of recent seqs per room. */
  RING_SIZE: 1_000,
  /** A catch-up of more than this many seqs is sent as a snapshot. */
  SNAPSHOT_THRESHOLD: 500,
  /** Snapshot written every N seqs (plus on graceful shutdown). */
  SNAPSHOT_EVERY: 50,
  SNAPSHOTS_KEPT: 3,
  /** One sync answered per client per interval; extra requests are merged. */
  SYNC_MIN_INTERVAL_MS: 250,
  /** Client waits this long for a welcome after a sync before asking again. */
  SYNC_TIMEOUT_MS: 3_000,
  /** Per-seat command token bucket. Overflow is acked RATE_LIMITED, not a disconnect. */
  CMD_RATE_PER_SEC: 20,
  CMD_BURST: 40,
  /** Colyseus maxMessagesPerSecond backstop (force-closes, ADR 0001). */
  COLYSEUS_MAX_MSG_PER_SEC: 60,
  /** In-memory dedupe LRU per seat. */
  DEDUPE_LRU: 256,
  /** Client outbox cap and resend pacing. */
  OUTBOX_CAP: 100,
  RESEND_PER_TICK: 10,
  RESEND_TICK_MS: 500,
  /** Added to downtime when rebasing timers after a restart. */
  REBASE_GRACE_MS: 15_000,
  /** A seat with no bound socket for this long is journaled as disconnected. */
  DISCONNECT_GRACE_MS: 3_000,
  /** The same grace after a restore, while everyone rejoins. */
  RESTORE_GRACE_MS: 30_000,
  /** How long Colyseus holds a dropped seat for an SDK reconnect. */
  RECONNECT_HOLD_SEC: 180,
  /** No connected human for this long: Suspend. */
  NO_HUMANS_SUSPEND_MS: 10 * 60_000,
  MAX_SPECTATORS: 24,
  /** BroadcastChannel handover: new tab waits this long for the old tab to yield. */
  HANDOVER_WAIT_MS: 300,
  /** Colyseus seat reservation after a matchmake call (its default is 15 s). */
  SEAT_RESERVATION_SEC: 5,
} as const;
