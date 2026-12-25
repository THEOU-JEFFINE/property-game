import { matchMaker } from "@colyseus/core";
import {
  CreateRoomReq,
  JoinSeatReq,
  ROOM_CODE_ALPHABET,
  RejoinReq,
  RoomCode,
  type CreateRoomRes,
  type GameResultRes,
  type JoinSeatRes,
  type RejoinRes,
  type RestErrorCode,
  type SpectateRes,
} from "@game/protocol";
import express, { type Application, type NextFunction, type Request, type Response } from "express";
import { randomInt, randomUUID } from "node:crypto";
import type { IncomingMessage, Server as HttpServer, ServerResponse } from "node:http";
import type { Logger } from "pino";
import { isOriginAllowed, type Config } from "../config";
import { RegistryFullError, type RoomRegistry } from "../rooms/registry";
import { hashToken } from "../crypto/tokens";
import { CodeTakenError } from "../runtime/ports";
import { ClaimSeatError, DEFAULT_LIMITS } from "../runtime/RoomRuntime";
import { clientIp, RateLimiter } from "./rateLimit";

export function newRoomCode(): string {
  let s = "";
  for (let i = 0; i < 6; i++) s += ROOM_CODE_ALPHABET[randomInt(ROOM_CODE_ALPHABET.length)];
  return s;
}

/**
 * Colyseus answers every HTTP request itself first (including ours) and sets CORS headers
 * from matchMaker.controller. Make those headers follow our origin allowlist, never send
 * credentials, and expose only the matchmaking methods our client uses.
 */
export function configureColyseusHttp(cfg: Config) {
  const c = matchMaker.controller;
  c.exposedMethods = ["joinById", "reconnect"];
  c.DEFAULT_CORS_HEADERS = {
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Max-Age": "600",
    Vary: "Origin",
  } as unknown as typeof c.DEFAULT_CORS_HEADERS; // the type lists Allow-Origin/Credentials, which we drop on purpose
  c.getCorsHeaders = (headers: Headers) => {
    const origin = headers.get("origin");
    return origin && isOriginAllowed(cfg, origin) ? { "Access-Control-Allow-Origin": origin } : {};
  };
}

/**
 * Colyseus serves POST /matchmake/* before express, so our REST guard never sees it. Each
 * call reserves a client slot, so wrap the server's request listeners: Origin check and a
 * per-IP limit first, then Colyseus and express as before.
 */
export function guardMatchmake(http: HttpServer, cfg: Config, limiter: RateLimiter) {
  const listeners = http.listeners("request") as ((req: IncomingMessage, res: ServerResponse) => void)[];
  http.removeAllListeners("request");
  http.on("request", (req: IncomingMessage, res: ServerResponse) => {
    if (req.method === "POST" && req.url?.startsWith("/matchmake/")) {
      const deny = !isOriginAllowed(cfg, req.headers.origin) ? 403 : !limiter.take(clientIp(req, cfg.clientIpHeader)) ? 429 : 0;
      if (deny) {
        res.writeHead(deny, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: deny === 403 ? "ORIGIN" : "RATE_LIMITED" }));
        req.resume();
        return;
      }
    }
    for (const l of listeners) l.call(http, req, res);
  });
}

type Handler = (req: Request, res: Response) => Promise<void>;
const safe =
  (log: Logger, h: Handler) =>
  (req: Request, res: Response, next: NextFunction): void => {
    h(req, res).catch((err: unknown) => {
      if (err instanceof RegistryFullError && !res.headersSent) return void res.status(503).json({ error: "FULL" });
      log.error({ err, path: req.path }, "request failed");
      if (!res.headersSent) res.status(500).json({ error: "INTERNAL" });
      else next(err);
    });
  };

const fail = (res: Response, status: number, error: RestErrorCode) => void res.status(status).json({ error });

export function mountRoutes(app: Application, cfg: Config, registry: RoomRegistry, log: Logger, startedAt: number) {
  const perMin = (n: number) => new RateLimiter(n * cfg.restLimitScale, (n * cfg.restLimitScale) / 60);
  const limits = { create: perMin(5), join: perMin(20), rejoin: perMin(30), spectate: perMin(20), result: perMin(30) };
  // Whole server, all IPs together: a ceiling on new rooms (and DB rows) per minute.
  const createAll = perMin(60);
  const json = express.json({ limit: "4kb" });
  const persistence = registry.deps.persistence;

  /** Origin, per-IP limit and drain checks shared by every POST. */
  const guard = (limit: RateLimiter) => (req: Request, res: Response, next: NextFunction) => {
    if (!isOriginAllowed(cfg, req.headers.origin)) return fail(res, 403, "ORIGIN");
    if (!limit.take(clientIp(req, cfg.clientIpHeader))) return fail(res, 429, "RATE_LIMITED");
    if (registry.draining) return fail(res, 503, "RETRY_LATER");
    next();
  };

  /** Also tells the auto-updater whether anyone is playing (deploy/home/update.sh waits for 0). */
  app.get(
    "/healthz",
    safe(log, async (_req, res) => {
      const rooms = await matchMaker.query({});
      const players = rooms.reduce((n, r) => n + (r.clients ?? 0), 0);
      res.json({ ok: true, uptimeSec: Math.round((Date.now() - startedAt) / 1000), rooms: rooms.length, players });
    }),
  );

  app.post(
    "/rooms",
    guard(limits.create),
    json,
    safe(log, async (req, res) => {
      const body = CreateRoomReq.safeParse(req.body ?? {});
      if (!body.success) return fail(res, 400, "BAD_REQUEST");
      const { claimKey } = body.data;
      if (claimKey) {
        // A retry of a create whose response was lost: the same room and seat, a new token.
        const prev = persistence.seatByClaim(hashToken(claimKey));
        if (prev) {
          const room = persistence.getRoom(prev.gameId);
          if (prev.seat !== 0 || !room) return fail(res, 400, "BAD_REQUEST");
          const rt = room.status === "lobby" || room.status === "active" || room.status === "suspended" ? await registry.ensureRoom(room.code) : null;
          const again = rt && rt.gameId === room.gameId ? await rt.reclaim(claimKey) : null;
          if (!rt || !again) return fail(res, 404, "NO_ROOM");
          return void res.status(201).json({ code: rt.code, gameId: rt.gameId, seatToken: again.seatToken, seat: 0 } satisfies CreateRoomRes);
        }
      }
      if (registry.size >= cfg.maxLiveRooms) return fail(res, 503, "FULL");
      if (!createAll.take("*")) return fail(res, 429, "RATE_LIMITED");
      let created: ReturnType<RoomRegistry["create"]> | null = null;
      for (let i = 0; i < 5 && !created; i++) {
        try {
          created = registry.create({
            gameId: randomUUID(),
            code: newRoomCode(),
            hostName: body.data.nickname,
            ...(claimKey ? { claimKey } : {}),
          });
        } catch (err) {
          if (!(err instanceof CodeTakenError)) throw err;
        }
      }
      if (!created) return fail(res, 503, "NO_CODE");
      const { runtime, seatToken } = created;
      await registry.ensureRoom(runtime.code);
      res.status(201).json({ code: runtime.code, gameId: runtime.gameId, seatToken, seat: 0 } satisfies CreateRoomRes);
    }),
  );

  app.post(
    "/rooms/:code/seats",
    guard(limits.join),
    json,
    safe(log, async (req, res) => {
      const code = RoomCode.safeParse(req.params.code);
      const body = JoinSeatReq.safeParse(req.body ?? {});
      if (!code.success) return fail(res, 404, "NO_ROOM");
      if (!body.success) return fail(res, 400, "BAD_REQUEST");
      const rt = await registry.ensureRoom(code.data);
      if (!rt) return fail(res, 404, "NO_ROOM");
      try {
        const { seat, seatToken } = await rt.claimSeat(body.data.nickname, body.data.claimKey);
        res.status(201).json({ gameId: rt.gameId, seatToken, seat } satisfies JoinSeatRes);
      } catch (err) {
        if (!(err instanceof ClaimSeatError)) throw err;
        if (err.code === "RETRY_LATER") return fail(res, 503, "RETRY_LATER");
        if (err.code === "BAD_REQUEST") return fail(res, 400, "BAD_REQUEST");
        return fail(res, 409, err.code);
      }
    }),
  );

  /** Loads a room after a restart or auto-dispose; the client then joins by id. */
  app.post(
    "/rooms/:code/rejoin",
    guard(limits.rejoin),
    json,
    safe(log, async (req, res) => {
      const code = RoomCode.safeParse(req.params.code);
      const body = RejoinReq.safeParse(req.body ?? {});
      if (!code.success) return fail(res, 404, "NO_ROOM");
      if (!body.success) return fail(res, 400, "BAD_REQUEST");
      const row = persistence.getLiveRoomByCode(code.data);
      if (!row) {
        // A finished game is not live: say so, so the client can show the result instead.
        const done = persistence.getFinishedRoomByCode(code.data);
        if (done && (body.data.gameId === undefined || body.data.gameId === done.gameId)) return fail(res, 410, "GAME_ENDED");
        return fail(res, 404, "NO_ROOM");
      }
      if (body.data.gameId !== undefined && body.data.gameId !== row.gameId) return fail(res, 404, "NO_ROOM");
      const rt = await registry.ensureRoom(code.data);
      if (!rt || rt.gameId !== row.gameId) return fail(res, 404, "NO_ROOM");
      let seat: number | undefined;
      if (body.data.seatToken !== undefined) {
        const s = rt.seatForToken(body.data.seatToken);
        if (s === null) return fail(res, 401, "BAD_TOKEN");
        seat = s;
      }
      const out: RejoinRes = { code: code.data, gameId: rt.gameId, status: rt.status };
      if (seat !== undefined) out.seat = seat;
      res.json(out);
    }),
  );

  /** Read-only outcome of a finished game (the game-over screen after a reload). */
  app.get(
    "/rooms/:code/result",
    safe(log, async (req, res) => {
      if (!isOriginAllowed(cfg, req.headers.origin)) return fail(res, 403, "ORIGIN");
      if (!limits.result.take(clientIp(req, cfg.clientIpHeader))) return fail(res, 429, "RATE_LIMITED");
      const code = RoomCode.safeParse(req.params.code);
      if (!code.success) return fail(res, 404, "NO_ROOM");
      const room = persistence.getFinishedRoomByCode(code.data);
      const result = room ? persistence.gameResult(room.gameId) : null;
      if (!room || !result) return fail(res, 404, "NO_ROOM");
      const winners = new Set(JSON.parse(result.winnersJson) as string[]);
      const worths = JSON.parse(result.netWorthsJson) as Record<string, number>;
      const out: GameResultRes = {
        code: room.code,
        gameId: room.gameId,
        finishedAt: result.finishedAt,
        reason: result.reason,
        rounds: result.rounds,
        durationS: result.durationS,
        seedCommitment: room.seedCommitment,
        seedReveal: room.seedReveal,
        players: persistence.seats(room.gameId).map((s) => ({
          seat: s.seat,
          playerId: s.playerId,
          name: s.displayName,
          netWorth: worths[s.playerId] ?? 0,
          winner: winners.has(s.playerId),
        })),
      };
      res.json(out);
    }),
  );

  app.post(
    "/rooms/:code/spectate",
    guard(limits.spectate),
    safe(log, async (req, res) => {
      const code = RoomCode.safeParse(req.params.code);
      if (!code.success) return fail(res, 404, "NO_ROOM");
      const rt = await registry.ensureRoom(code.data);
      if (!rt) return fail(res, 404, "NO_ROOM");
      // Advisory: the cap is enforced again at hello.
      if (rt.spectatorCount() >= (registry.deps.limits?.maxSpectators ?? DEFAULT_LIMITS.maxSpectators)) return fail(res, 409, "SPECTATORS_FULL");
      res.json({ gameId: rt.gameId, ticket: rt.issueTicket() } satisfies SpectateRes);
    }),
  );

  // Body parse errors (bad JSON, too large) are 400s with our error shape.
  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    const status = (err as { status?: number })?.status;
    if (!res.headersSent && status && status >= 400 && status < 500) return fail(res, 400, "BAD_REQUEST");
    next(err);
  });
}
