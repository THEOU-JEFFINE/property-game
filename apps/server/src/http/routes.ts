import { matchMaker } from "@colyseus/core";
import { ROOM_CODE_ALPHABET, RoomCode } from "@game/protocol";
import { randomInt } from "node:crypto";
import type { Application, NextFunction, Request, Response } from "express";
import type { Logger } from "pino";
import { isOriginAllowed, type Config } from "../config";
import type { Journal } from "../journal";
import { SERVER_CREATE_TOKEN } from "../rooms/EchoRoom";
import { clientIp, RateLimiter } from "./rateLimit";

export function newRoomCode(): string {
  let s = "";
  for (let i = 0; i < 6; i++) s += ROOM_CODE_ALPHABET[randomInt(ROOM_CODE_ALPHABET.length)];
  return s;
}

/** Per-code mutex so two rejoins after a restart never create the room twice. */
const ensuring = new Map<string, Promise<void>>();
export async function ensureRoom(code: string): Promise<void> {
  const pending = ensuring.get(code);
  if (pending) return pending;
  const existing = await matchMaker.query({ roomId: code });
  if (existing.length > 0) return;
  const p = matchMaker
    .createRoom("echo", { code, [SERVER_CREATE_TOKEN.key]: SERVER_CREATE_TOKEN.value })
    .then(() => undefined)
    .finally(() => ensuring.delete(code));
  ensuring.set(code, p);
  return p;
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

type Handler = (req: Request, res: Response) => Promise<void>;
const safe =
  (log: Logger, h: Handler) =>
  (req: Request, res: Response, next: NextFunction): void => {
    h(req, res).catch((err: unknown) => {
      log.error({ err, path: req.path }, "request failed");
      if (!res.headersSent) res.status(500).json({ error: "INTERNAL" });
      else next(err);
    });
  };

export function mountRoutes(app: Application, cfg: Config, journal: Journal, log: Logger, startedAt: number) {
  const createLimit = new RateLimiter(5, 5 / 60); // 5 rooms per minute per IP
  const rejoinLimit = new RateLimiter(30, 30 / 60);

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
    safe(log, async (req, res) => {
      if (!isOriginAllowed(cfg, req.headers.origin)) return void res.status(403).json({ error: "ORIGIN" });
      if (!createLimit.take(clientIp(req, cfg.clientIpHeader))) return void res.status(429).json({ error: "RATE_LIMITED" });
      if ((await matchMaker.query({})).length >= cfg.maxLiveRooms) return void res.status(503).json({ error: "FULL" });

      let code: string | null = null;
      for (let i = 0; i < 5 && !code; i++) {
        const candidate = newRoomCode();
        if (journal.createRoom(candidate, Date.now())) code = candidate;
      }
      if (!code) return void res.status(503).json({ error: "NO_CODE" });
      await ensureRoom(code);
      res.status(201).json({ code });
    }),
  );

  /** Recreates a room from its journal after a restart or auto-dispose; the client then joins by id. */
  app.post(
    "/rooms/:code/rejoin",
    safe(log, async (req, res) => {
      if (!isOriginAllowed(cfg, req.headers.origin)) return void res.status(403).json({ error: "ORIGIN" });
      if (!rejoinLimit.take(clientIp(req, cfg.clientIpHeader))) return void res.status(429).json({ error: "RATE_LIMITED" });
      const parsed = RoomCode.safeParse(req.params.code);
      if (!parsed.success || !journal.isActive(parsed.data)) return void res.status(404).json({ error: "NO_ROOM" });
      await ensureRoom(parsed.data);
      res.json({ code: parsed.data });
    }),
  );
}
