import type { RestErrorCode } from "@game/protocol";

/** A REST call failed. `code` is the server's error code, or UNKNOWN for a non-JSON reply. */
export class RestError extends Error {
  constructor(
    readonly status: number,
    readonly code: RestErrorCode | "UNKNOWN",
    path: string,
  ) {
    super(`${path} failed: ${status} ${code}`);
    this.name = "RestError";
  }
}

/** 404 NO_ROOM: no live room has this code (or it belongs to another gameId now). */
export class NoRoomError extends RestError {
  constructor(readonly roomCode: string) {
    super(404, "NO_ROOM", `room ${roomCode}`);
    this.message = `Room ${roomCode} does not exist`;
    this.name = "NoRoomError";
  }
}

/** 410 GAME_ENDED: the game with this code is over. RestClient.result(code) has the outcome. */
export class GameEndedError extends RestError {
  constructor(readonly roomCode: string) {
    super(410, "GAME_ENDED", `room ${roomCode}`);
    this.message = `The game in room ${roomCode} has ended`;
    this.name = "GameEndedError";
  }
}

export class OutboxFullError extends Error {
  constructor() {
    super("Too many unsent commands; wait for the connection to recover");
    this.name = "OutboxFullError";
  }
}

/** The transport stopped (closed, superseded, or gave up) before the command was acked. */
export class TransportClosedError extends Error {
  constructor(readonly reason: "closed" | "superseded" | "handedOver", readonly closeCode?: number) {
    super(`transport ${reason}${closeCode !== undefined ? ` (${closeCode})` : ""}`);
    this.name = "TransportClosedError";
  }
}

export class HashMismatchError extends Error {
  constructor(
    readonly seq: number,
    readonly expected: string,
    readonly actual: string,
  ) {
    super(`state hash mismatch at seq ${seq}: server ${expected}, local ${actual}`);
    this.name = "HashMismatchError";
  }
}

/** The server sent something the client cannot use. A bug on one side. */
export class ProtocolError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "ProtocolError";
  }
}
