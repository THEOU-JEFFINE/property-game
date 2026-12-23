# ADR 0002: Host the game server on a friend's home PC

- **Status:** accepted
- **Date:** 2026-12-23
- **Supersedes:** plan §1 decision 6 (Fly.io) as the primary host. Fly stays as a ready fallback.

## Context

A friend in India offered a VM on his home PC (Ryzen 5 3600 host; the VM has 2 vCPU and 4 GB RAM). The server needs under 512 MB and one core,
so capacity is not a concern. The constraints are home-network ones: Indian home ISPs commonly use CGNAT (no public IP or port forwarding),
the PC can lose power or reboot, and the repo is public.

## Decision

- **Ingress: Cloudflare Tunnel** (`cloudflared` container, outbound only). It gives a stable `wss://rt.<domain>` with TLS,
  no open ports, and works behind CGNAT. This needs a domain on Cloudflare DNS (about $10 a year).
- **Deploys are pull-based.** CI pushes `ghcr.io/<repo>-server:main` (+ `sha-…`). `deploy/home/update.sh` runs from cron
  every 5 minutes and recreates the container when the image changes, **waiting while any player is connected** (`/healthz`
  reports `players`) for up to 6 hours. This is the plan's Stage 5 deploy gate, done early and cheaply.
  - Rejected: SSH deploys from GitHub Actions. The PC isn't reachable behind CGNAT, and it would mean a deploy key into a home network.
  - Rejected: a self-hosted GitHub runner on the PC. On a public repo, a fork PR's workflow could run code on it.
- **Backups: Litestream → Cloudflare R2** (S3-compatible, free tier). This uses the same `LITESTREAM_S3_ENDPOINT/REGION` settings as Tigris.
- **Rate limiting** uses `CF-Connecting-IP` (`CLIENT_IP_HEADER`). That is safe only because the container publishes no ports, so every request comes through the tunnel.
- **Web** stays on Vercel. Vercel deploys right away and the server follows within minutes, so a breaking protocol change ships in two releases (N/N−1 rule).

## Consequences

- Cost is about $0 a month, plus the domain.
- **Latency** from India: about 10–50 ms locally, 120–180 ms to Europe, 200–300 ms to the Americas. Fine for a turn-based game,
  and the auction anti-snipe window (3 s) is far larger. Plan D3 region changes from `iad` to "India (home)".
- **Availability** depends on the PC. Power cuts and reboots cause downtime, but games resume, players reconnect automatically
  (restart recovery, ADR 0001), and timers are rebased after downtime (plan §6.6).
- The friend running the PC can read the game database (nicknames and game history only).
- **Fallback:** `apps/server/fly.toml` and the `deploy-fly` CI job still work. Add `FLY_API_TOKEN`, restore the R2 backup there, and point `NEXT_PUBLIC_*` at Fly.

## Review (2026-12-23)

An independent review confirmed 6 issues and refuted 2. All were fixed and tested locally with Docker:

- The tunnel token now lives only in `.env` (read by compose) and the `cloudflared` container. Server settings moved to `server.env`.
- `update.sh` uses a kernel lock (`flock`) and time limits on pull, exec and health waits. It leaves a server that was stopped on purpose stopped, and supports a `.update-paused` switch. It **rolls back** to the previous image if the new one isn't healthy within 120 s, and won't retry that image. A corrupt state file is repaired.
- The guide uses the current Cloudflare menu names.

Refuted: a container/image ID mismatch with Docker 29's containerd store (tested: the IDs match), and `newgrp` breaking the pasted install block.

Setup guide: [deploy/home/README.md](../../deploy/home/README.md).
