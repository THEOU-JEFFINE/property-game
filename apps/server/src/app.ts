import { matchMaker, Server } from "@colyseus/core";
import { WebSocketTransport } from "@colyseus/ws-transport";
import { openDb } from "@game/db";
import { MAX_MESSAGE_BYTES } from "@game/protocol";
import fs from "node:fs";
import path from "node:path";
import pino from "pino";
import { isOriginAllowed, resolveSecretKey, type Config } from "./config";
import { createHmacRng } from "./crypto/hmacRng";
import { createSecretBox } from "./crypto/secretBox";
import { createTicketSigner } from "./crypto/tokens";
import { RateLimiter } from "./http/rateLimit";
import { configureColyseusHttp, guardMatchmake, mountRoutes } from "./http/routes";
import { GameRoom, setGameRoomDeps } from "./rooms/GameRoom";
import { RoomRegistry, SERVER_CREATE_TOKEN } from "./rooms/registry";
import type { MonotonicClock, RuntimeHooks, Scheduler } from "./runtime/ports";
import { createScheduler, systemClock } from "./runtime/realtime";
import type { RuntimeDeps, RuntimeLimits } from "./runtime/RoomRuntime";
import { createSqlitePersistence } from "./runtime/sqlitePersistence";

export interface StartOptions {
  cfg: Config;
  migrationsFolder: string;
  /** Overrides cfg.reconnectSeconds. */
  reconnectSeconds?: number;
  /**
   * Close SQLite on stop. Under Litestream this must be false: closing the last
   * connection deletes the WAL file Litestream is still watching (ADR 0001, spike h).
   * Committed data is safe either way (synchronous=FULL).
   */
  closeDbOnStop?: boolean;
  hooks?: RuntimeHooks;
  limits?: Partial<RuntimeLimits>;
  clock?: MonotonicClock;
  scheduler?: Scheduler;
}

const IDLE_LOBBY_MS = 24 * 60 * 60_000;

/** Boots the game server. Shared by main.ts and the in-process test harness. */
export async function startServer(opts: StartOptions) {
  const { cfg, migrationsFolder, closeDbOnStop = true } = opts;
  const log = pino({ level: cfg.logLevel });
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  const { db, sqlite } = openDb(path.join(cfg.dataDir, "game.db"), migrationsFolder);
  const key = resolveSecretKey(cfg, (msg) => log.warn(msg));
  const clock = opts.clock ?? systemClock;

  const deps: RuntimeDeps = {
    persistence: createSqlitePersistence(db),
    clock,
    scheduler: opts.scheduler ?? createScheduler(clock),
    secretBox: createSecretBox(key),
    rngFactory: createHmacRng,
    tickets: createTicketSigner(key),
    log,
    ...(opts.hooks ? { hooks: opts.hooks } : {}),
    ...(opts.limits ? { limits: opts.limits } : {}),
  };
  const registry = new RoomRegistry(
    deps,
    {
      exists: async (code) => (await matchMaker.query({ roomId: code })).length > 0,
      create: async (code, gameId) => {
        await matchMaker.createRoom("game", { code, gameId, [SERVER_CREATE_TOKEN.key]: SERVER_CREATE_TOKEN.value });
      },
    },
    cfg.maxLiveRooms,
  );
  setGameRoomDeps({ registry, log, reconnectSeconds: opts.reconnectSeconds ?? cfg.reconnectSeconds });

  configureColyseusHttp(cfg);
  log.info(
    { origins: cfg.allowedOrigins, pattern: cfg.allowedOriginPattern?.source ?? null },
    cfg.allowedOrigins.length || cfg.allowedOriginPattern ? "origin allowlist active" : "origin check OFF (dev)",
  );
  const startedAt = Date.now();
  const server = new Server({
    greet: false,
    gracefullyShutdown: false, // main.ts owns signals
    transport: new WebSocketTransport({
      pingInterval: 5000,
      pingMaxRetries: 3,
      maxPayload: MAX_MESSAGE_BYTES,
      verifyClient: (info: { origin?: string }) => isOriginAllowed(cfg, info.origin),
    }),
    express: (app) => mountRoutes(app, cfg, registry, log, startedAt),
  });
  server.define("game", GameRoom);
  await server.listen(cfg.port);
  // joinById: a burst of 30, then 1 per second per IP (scaled like REST). With 5 s seat
  // reservations one IP cannot fill GameRoom.maxClients.
  if (server.transport.server) guardMatchmake(server.transport.server, cfg, new RateLimiter(30 * cfg.restLimitScale, cfg.restLimitScale));
  log.info({ port: cfg.port, dataDir: cfg.dataDir }, "game server listening");

  // Lobbies nobody touched for a day give their code back.
  const archiveIdle = () => {
    try {
      const n = registry.archiveIdleLobbies(IDLE_LOBBY_MS);
      if (n > 0) log.info({ archived: n }, "archived idle lobbies");
    } catch (err) {
      log.error({ err }, "archiving idle lobbies failed");
    }
  };
  archiveIdle();
  const archiveTimer = setInterval(archiveIdle, 60 * 60_000);
  archiveTimer.unref();

  let stopped = false;
  return {
    server,
    registry,
    persistence: deps.persistence,
    sqlite,
    log,
    /** Drain (notice, RETRY_LATER, snapshot), then Colyseus graceful shutdown (4001). */
    async stop(etaSec = 30) {
      if (stopped) return;
      stopped = true;
      clearInterval(archiveTimer);
      await registry.drainAll(etaSec);
      await server.gracefullyShutdown(false);
      registry.disposeAll();
      if (closeDbOnStop) sqlite.close();
    },
  };
}
