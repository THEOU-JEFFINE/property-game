# Property game (working title)

An original online property-trading board game for 2–12 friends. Next.js + TypeScript on the web, an authoritative Colyseus game server, and one ordered event stream that keeps every player in sync.

- Plan: [docs/INFRASTRUCTURE_PLAN.md](docs/INFRASTRUCTURE_PLAN.md)
- Stage 0 decisions: [docs/adr/0001-stage-0-spikes.md](docs/adr/0001-stage-0-spikes.md)
- Hosting (home PC + Cloudflare Tunnel): [docs/adr/0002-home-hosting.md](docs/adr/0002-home-hosting.md), setup in [deploy/home/README.md](deploy/home/README.md)

> All names, board spaces, card text and art in this project are original. `pnpm check:denylist` blocks terms from existing commercial games.

## Run it locally

Needs Node 26 and pnpm 11 (`npm i -g pnpm@11`).

```sh
pnpm install
pnpm dev          # web on http://localhost:3000, game server on :2567
```

Open the page in two tabs, create a room in one, join with the code in the other, and send messages. Both tabs show the same numbered log.

## Checks

```sh
pnpm run ci       # denylist, lint (incl. import boundaries), typecheck, unit + sync tests, build
pnpm e2e          # Playwright, two browsers in one room (run `pnpm build` first)
docker build -f apps/server/Dockerfile .   # production server image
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
