import * as Sentry from "@sentry/node";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "./app";
import { loadConfig } from "./config";

const cfg = loadConfig();
if (cfg.sentryDsn) Sentry.init({ dsn: cfg.sentryDsn, tracesSampleRate: 0 });

const here = path.dirname(fileURLToPath(import.meta.url));
// dev (tsx): src/ → ../../../packages/db/drizzle ; prod bundle: dist/ → ./drizzle
const migrationsFolder =
  process.env.MIGRATIONS_DIR ??
  (here.endsWith("dist") ? path.join(here, "drizzle") : path.resolve(here, "../../../packages/db/drizzle"));

const app = await startServer({ cfg, migrationsFolder, closeDbOnStop: !process.env.LITESTREAM_REPLICA_URL });

let stopping = false;
for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, async () => {
    if (stopping) return;
    stopping = true;
    app.log.info({ sig }, "shutting down");
    await app.stop();
    process.exit(0);
  });
}
