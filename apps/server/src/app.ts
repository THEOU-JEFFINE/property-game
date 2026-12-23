import { Server } from "@colyseus/core";
import { WebSocketTransport } from "@colyseus/ws-transport";
import { openDb } from "@game/db";
import fs from "node:fs";
import path from "node:path";
import pino from "pino";
import { isOriginAllowed, type Config } from "./config";
import { configureColyseusHttp, mountRoutes } from "./http/routes";
import { Journal } from "./journal";
import { EchoRoom, setEchoRoomDeps } from "./rooms/EchoRoom";

export interface StartOptions {
  cfg: Config;
  migrationsFolder: string;
  reconnectSeconds?: number;
  /**
   * Close SQLite on stop. Under Litestream this must be false: closing the last
   * connection deletes the WAL file Litestream is still watching (ADR 0001, spike h).
   * Committed data is safe either way (synchronous=FULL).
   */
  closeDbOnStop?: boolean;
}

/** Boots the game server. Shared by main.ts and the in-process test harness. */
export async function startServer({ cfg, migrationsFolder, reconnectSeconds = 180, closeDbOnStop = true }: StartOptions) {
  const log = pino({ level: cfg.logLevel });
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  const { db, sqlite } = openDb(path.join(cfg.dataDir, "game.db"), migrationsFolder);
  const journal = new Journal(db);
  setEchoRoomDeps({ journal, log, reconnectSeconds });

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
      verifyClient: (info: { origin?: string }) => isOriginAllowed(cfg, info.origin),
    }),
    express: (app) => mountRoutes(app, cfg, journal, log, startedAt),
  });
  server.define("echo", EchoRoom);
  await server.listen(cfg.port);
  log.info({ port: cfg.port, dataDir: cfg.dataDir }, "game server listening");

  return {
    server,
    journal,
    log,
    async stop() {
      await server.gracefullyShutdown(false);
      if (closeDbOnStop) sqlite.close();
    },
  };
}
