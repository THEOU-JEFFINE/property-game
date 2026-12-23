import { z } from "zod";
import { SeatToken } from "./messages";

/** 32 characters: A-Z without I and O, plus 2-9. */
export const ROOM_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const RoomCode = z.string().regex(/^[A-HJ-NP-Z2-9]{6}$/);

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
export const Nickname = z
  .string()
  .trim()
  .min(1)
  .max(24)
  .refine((s) => !CONTROL.test(s), { message: "no control characters" });

export const RoomStatus = z.enum(["lobby", "active", "suspended", "finished", "archived"]);
export type RoomStatus = z.infer<typeof RoomStatus>;

/**
 * Random per request (>= 128 bits, url-safe). A retry with the same key gets the same
 * seat back with a new token, so a lost response does not leave a ghost seat or room.
 */
export const ClaimKey = z.string().regex(/^[A-Za-z0-9_-]{22,64}$/);

/** POST /rooms -> 201 */
export const CreateRoomReq = z.object({ nickname: Nickname, claimKey: ClaimKey.optional() });
export type CreateRoomReq = z.infer<typeof CreateRoomReq>;
export const CreateRoomRes = z.object({ code: RoomCode, gameId: z.string(), seatToken: SeatToken, seat: z.literal(0) });
export type CreateRoomRes = z.infer<typeof CreateRoomRes>;

/** POST /rooms/:code/seats -> 201 */
export const JoinSeatReq = z.object({ nickname: Nickname, claimKey: ClaimKey.optional() });
export type JoinSeatReq = z.infer<typeof JoinSeatReq>;
export const JoinSeatRes = z.object({ gameId: z.string(), seatToken: SeatToken, seat: z.number().int().min(0).max(11) });
export type JoinSeatRes = z.infer<typeof JoinSeatRes>;

/**
 * POST /rooms/:code/rejoin -> 200. Loads the room into memory if needed (ensureRoom).
 * With a seatToken the response names the seat; a wrong token is 401. gameId, if given,
 * must match the room currently using this code (codes are reused), else 404.
 */
export const RejoinReq = z.object({ seatToken: SeatToken.optional(), gameId: z.string().optional() });
export type RejoinReq = z.infer<typeof RejoinReq>;
export const RejoinRes = z.object({
  code: RoomCode,
  gameId: z.string(),
  status: RoomStatus,
  seat: z.number().int().min(0).max(11).optional(),
});
export type RejoinRes = z.infer<typeof RejoinRes>;

/** POST /rooms/:code/spectate -> 200 */
export const SpectateReq = z.object({}).optional();
export const SpectateRes = z.object({ gameId: z.string(), ticket: z.string() });
export type SpectateRes = z.infer<typeof SpectateRes>;

export const RestErrorCode = z.enum([
  "BAD_REQUEST", // 400
  "BAD_TOKEN", // 401
  "ORIGIN", // 403
  "NO_ROOM", // 404
  "ROOM_FULL", // 409: 12 seats taken
  "GAME_STARTED", // 409: seats close at start
  "SPECTATORS_FULL", // 409
  "RATE_LIMITED", // 429
  "INTERNAL", // 500
  "FULL", // 503: server live-room cap
  "NO_CODE", // 503: could not find a free code
  "RETRY_LATER", // 503: server is draining for a restart
]);
export type RestErrorCode = z.infer<typeof RestErrorCode>;
export const RestError = z.object({ error: RestErrorCode });
export type RestError = z.infer<typeof RestError>;
