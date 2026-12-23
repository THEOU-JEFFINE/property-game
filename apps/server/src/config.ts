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
    ...overrides,
  };
  const open = cfg.allowedOrigins.length === 0 && !cfg.allowedOriginPattern;
  if (open && env.NODE_ENV === "production" && env.ALLOW_ANY_ORIGIN !== "1") {
    throw new Error("Refusing to start: set ALLOWED_ORIGINS (or ALLOWED_ORIGIN_PATTERN) in production.");
  }
  return cfg;
}

export function isOriginAllowed(cfg: Config, origin: string | undefined): boolean {
  if (cfg.allowedOrigins.length === 0 && !cfg.allowedOriginPattern) return true;
  if (!origin) return false;
  if (cfg.allowedOrigins.includes(origin)) return true;
  return cfg.allowedOriginPattern?.test(origin) ?? false;
}
