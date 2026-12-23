import { matchMaker } from "@colyseus/core";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "../src/app";
import { loadConfig, type Config } from "../src/config";

const here = path.dirname(fileURLToPath(import.meta.url));
export const migrationsFolder = path.resolve(here, "../../../packages/db/drizzle");

export function tempDataDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pg-test-"));
}

let nextPort = 21000 + Math.floor(Math.random() * 2000);
export async function boot(dataDir: string, port = nextPort++, reconnectSeconds = 10, overrides: Partial<Config> = {}) {
  const app = await startServer({
    cfg: loadConfig({ port, dataDir, logLevel: "silent", allowedOrigins: [], allowedOriginPattern: null, ...overrides }),
    migrationsFolder,
    reconnectSeconds,
  });
  return { ...app, port, http: `http://127.0.0.1:${port}`, ws: `ws://127.0.0.1:${port}` };
}

/** Kills a client's socket from the server side without a close frame (the client sees 1006). */
export function cutSocket(code: string, sessionId: string) {
  const room = matchMaker.getLocalRoomById(code) as unknown as {
    clients: Array<{ sessionId: string; ref: { terminate(): void } }>;
  };
  room.clients.find((c) => c.sessionId === sessionId)!.ref.terminate();
}
