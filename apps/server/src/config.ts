import { DEFAULT_CONFIG } from "@game/engine";
import { Limits } from "@game/protocol";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface Config {
  port: number;
  dataDir: string;
  /** Exact origins allowed to open sockets and call REST. Empty (dev only) = allow any. */
  allowedOrigins: string[];
  /** Optional pattern for Vercel preview URLs (staging only). Always matched as a whole string. */
  allowedOriginPattern: RegExp | null;
  sentryDsn: string | null;
  logLevel: string;
  /**
   * Header set by the proxy in front of us with the real client IP, used for rate limiting:
   * "fly-client-ip" on Fly, "cf-connecting-ip" behind Cloudflare Tunnel, null = socket address.
   * Only set it when every request really comes through that proxy, or clients can spoof it.
   */
  clientIpHeader: string | null;
  /** Most rooms that may exist in memory at once. */
  maxLiveRooms: number;
  /** AES-256-GCM key for secrets and the spectator ticket key (GAME_SECRET_KEY, base64, 32 bytes). Null: see resolveSecretKey. */
  gameSecretKey: Buffer | null;
  /** How long a dropped seat is held for an SDK reconnect (D2: 3 minutes). */
  reconnectSeconds: number;
  /** Multiplies the per-IP REST limits (5/20/30/20 per minute). Above 1 only for tests or a LAN party behind one IP. */
  restLimitScale: number;
  /** Toy engine turn length for new rooms (ms). */
  turnMs: number;
}

export function parseSecretKey(b64: string): Buffer {
  const key = Buffer.from(b64, "base64");
  if (key.length !== 32) throw new Error("GAME_SECRET_KEY must be 32 bytes, base64 encoded.");
  return key;
}

/** Anchors a user-supplied pattern so `.test()` can't match a substring of an attacker's origin. */
export function anchoredPattern(src: string): RegExp {
  return new RegExp(`^(?:${src})$`);
}

export function loadConfig(overrides: Partial<Config> = {}, env: NodeJS.ProcessEnv = process.env): Config {
  const cfg: Config = {
    port: Number(env.PORT ?? 2567),
    dataDir: path.resolve(env.DATA_DIR ?? "./data"),
    allowedOrigins: (env.ALLOWED_ORIGINS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    allowedOriginPattern: env.ALLOWED_ORIGIN_PATTERN ? anchoredPattern(env.ALLOWED_ORIGIN_PATTERN) : null,
    sentryDsn: env.SENTRY_DSN || null,
    logLevel: env.LOG_LEVEL ?? "info",
    clientIpHeader: env.CLIENT_IP_HEADER?.toLowerCase() || (env.FLY_APP_NAME ? "fly-client-ip" : null),
    maxLiveRooms: Number(env.MAX_LIVE_ROOMS ?? 200),
    gameSecretKey: env.GAME_SECRET_KEY ? parseSecretKey(env.GAME_SECRET_KEY) : null,
    reconnectSeconds: Number(env.RECONNECT_HOLD_SEC ?? Limits.RECONNECT_HOLD_SEC),
    restLimitScale: Number(env.REST_LIMIT_SCALE ?? 1),
    turnMs: Number(env.TURN_MS ?? DEFAULT_CONFIG.turnMs),
    ...overrides,
  };
  const open = cfg.allowedOrigins.length === 0 && !cfg.allowedOriginPattern;
  if (open && env.NODE_ENV === "production" && env.ALLOW_ANY_ORIGIN !== "1") {
    throw new Error("Refusing to start: set ALLOWED_ORIGINS (or ALLOWED_ORIGIN_PATTERN) in production.");
  }
  if (!cfg.gameSecretKey && env.NODE_ENV === "production") {
    throw new Error("Refusing to start: set GAME_SECRET_KEY (base64, 32 bytes) in production.");
  }
  if (!(cfg.restLimitScale >= 1)) throw new Error("REST_LIMIT_SCALE must be a number >= 1.");
  if (!(Number.isInteger(cfg.turnMs) && cfg.turnMs >= 1000)) throw new Error("TURN_MS must be an integer >= 1000.");
  return cfg;
}

export function isOriginAllowed(cfg: Config, origin: string | undefined): boolean {
  if (cfg.allowedOrigins.length === 0 && !cfg.allowedOriginPattern) return true;
  if (!origin) return false;
  if (cfg.allowedOrigins.includes(origin)) return true;
  return cfg.allowedOriginPattern?.test(origin) ?? false;
}

/**
 * The configured key, or (outside production) <dataDir>/secret.key, created once with
 * mode 0600 and reused so a restart can still open old secrets.
 */
export function resolveSecretKey(cfg: Config, warn: (msg: string) => void): Buffer {
  if (cfg.gameSecretKey) return cfg.gameSecretKey;
  const file = path.join(cfg.dataDir, "secret.key");
  if (fs.existsSync(file)) return parseSecretKey(fs.readFileSync(file, "utf8").trim());
  const key = randomBytes(32);
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  fs.writeFileSync(file, key.toString("base64"), { mode: 0o600, flag: "wx" });
  warn(`GAME_SECRET_KEY not set: created ${file}. Never use this in production.`);
  return key;
}
