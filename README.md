# Property game (working title)

An original online property-trading board game for 2–12 friends. Next.js + TypeScript on the web, an authoritative Colyseus game server, and one ordered event stream that keeps every player in sync.

- Plan: [docs/INFRASTRUCTURE_PLAN.md](docs/INFRASTRUCTURE_PLAN.md)
- Stage 0 decisions: [docs/adr/0001-stage-0-spikes.md](docs/adr/0001-stage-0-spikes.md)
- Stage 1 sync core: design [docs/stage1-design.md](docs/stage1-design.md), decisions [docs/adr/0003-stage-1-sync-core.md](docs/adr/0003-stage-1-sync-core.md)
- Hosting (home PC + Cloudflare Tunnel): [docs/adr/0002-home-hosting.md](docs/adr/0002-home-hosting.md), setup in [deploy/home/README.md](deploy/home/README.md)

> All names, board spaces, card text and art in this project are original. `pnpm check:denylist` blocks terms from existing commercial games.

## Run it locally

Needs Node 26 and pnpm 11 (`npm i -g pnpm@11`).

```sh
pnpm install
pnpm dev          # web on http://localhost:3000, game server on :2567
```

Open the page in two browsers (or a normal and a private window), create a room in one and join with the code in the other. Start, roll and end turns: both show the same counter, seq and state hash. A reload keeps your seat; the seat link moves it to another device.

Opening the same room in a second tab of the same browser reuses your seat: the newer tab takes over and the older one shows "Play here".

The dev server creates `apps/server/data/secret.key` on first start (it seals dice and deck state). Production refuses to start without `GAME_SECRET_KEY` (`openssl rand -base64 32`, set as a Fly secret or in `deploy/home/server.env`). Optional: `TURN_MS` (toy turn length, default 30000).

## Checks

```sh
pnpm run ci       # denylist, lint (incl. import boundaries), typecheck, unit + sync-core network tests, build
pnpm e2e          # Playwright, two browsers in one room, desktop + Pixel 7 (run `pnpm build` first)
bash apps/server/scripts/docker-smoke.sh   # builds the production image and smoke-tests it (needs Docker)
```

## Layout

```
apps/web          Next.js app
apps/server       Colyseus game server, REST, SQLite journal, Dockerfile, fly.toml (fallback host)
deploy/home       home-PC hosting: Docker Compose + Cloudflare Tunnel + auto-updater
packages/*        engine, protocol, sync-client, db, testkit, content, and shells for later stages
tools/*           sim, chaos-proxy, replay-check (later stages)
e2e/              Playwright tests
docs/             plan and decision records
```

## License

MIT
