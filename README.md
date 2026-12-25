# Property game (working title)

An original online property-trading board game for 2–12 friends. Next.js + TypeScript on the web, an authoritative Colyseus game server, and one ordered event stream that keeps every player in sync.

- Plan: [docs/INFRASTRUCTURE_PLAN.md](docs/INFRASTRUCTURE_PLAN.md)
- Stage 0 decisions: [docs/adr/0001-stage-0-spikes.md](docs/adr/0001-stage-0-spikes.md)
- Stage 1 sync core: design [docs/stage1-design.md](docs/stage1-design.md), decisions [docs/adr/0003-stage-1-sync-core.md](docs/adr/0003-stage-1-sync-core.md)
- Stage 2 rules engine: design [docs/stage2-design.md](docs/stage2-design.md), decisions [docs/adr/0004-stage-2-rules-engine.md](docs/adr/0004-stage-2-rules-engine.md), playtest guide [docs/PLAYTEST.md](docs/PLAYTEST.md)
- Hosting (home PC + Cloudflare Tunnel): [docs/adr/0002-home-hosting.md](docs/adr/0002-home-hosting.md), setup in [deploy/home/README.md](deploy/home/README.md)

> All names, board spaces, card text and art in this project are original. `pnpm check:denylist` blocks terms from existing commercial games.

## Run it locally

Needs Node 26 and pnpm 11 (`npm i -g pnpm@11`).

```sh
pnpm install
pnpm dev          # web on http://localhost:3000, game server on :2567
```

Open the page in two browsers (or a normal and a private window), create a room in one and join with the code in the other. The others click ready, the host starts, then roll, buy and end turns: both show the same seq and state hash. A reload keeps your seat; the seat link moves it to another device.

http://localhost:3000/debug is the unstyled debug board: hot-seat (every player on one screen, the engine runs in the tab) or online. Every legal command is a button.

Opening the same room in a second tab of the same browser reuses your seat: the newer tab takes over and the older one shows "Play here".

The dev server creates `apps/server/data/secret.key` on first start (it seals dice and deck state). Production refuses to start without `GAME_SECRET_KEY` (`openssl rand -base64 32`, set as a Fly secret or in `deploy/home/server.env`).

## Checks

```sh
pnpm run ci       # denylist, lint, boundary probes, phase diagram up to date, typecheck, unit, property and network tests (sync core, game races), build
pnpm phases       # regenerate docs/phases.md from the engine's phase table
pnpm --filter @game/sim invariants:10k   # 10,000 random 12-player games, every invariant after every step (about 1-2 h; nightly in .github/workflows/nightly.yml)
pnpm e2e          # Playwright: two browsers in one room plus hot-seat, desktop + Pixel 7 (run `pnpm build` first)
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
