# Hosting the game server on a home PC

The game server runs in a Linux VM on a home PC. Players reach it through **Cloudflare Tunnel**:
the VM makes an outbound connection to Cloudflare, so there is **no public IP, no port forwarding
and no open ports**. This works behind CGNAT, which most home internet in India uses. The website itself stays on Vercel.

```
players ──https/wss──▶ Cloudflare ◀──outbound tunnel── cloudflared ──▶ game-server (VM)
                                                                        │
                                                    backups ──▶ Cloudflare R2
```

Updates are **pull-based**. CI publishes a new server image to GHCR, and `update.sh` (every 5 minutes)
installs it once nobody is playing. Nobody needs SSH access to the home PC, and nothing from GitHub runs on it.

## What you need

| | |
|---|---|
| VM | Ubuntu Server 24.04 LTS or newer, 2 vCPU, 4 GB RAM, 20 GB disk. NAT networking is fine |
| Domain | Any domain whose DNS is on Cloudflare (free plan). The tunnel uses `rt.<domain>` |
| Cloudflare R2 | Free tier, for backups |

## 1. The host PC

- Set the VM to **start automatically** when the PC boots (VirtualBox: *Autostart*; Hyper-V: *Automatic start action*; VMware: *Power on at startup*).
- Turn off sleep for the host PC.
- Expect downtime during power cuts or Windows restarts. Games are saved and resume, and players reconnect automatically when the server is back.

## 2. Install Docker in the VM

```sh
sudo apt update && sudo apt -y upgrade
sudo apt -y install unattended-upgrades       # security updates on their own
curl -fsSL https://get.docker.com | sudo sh   # official Docker install script
sudo usermod -aG docker $USER && newgrp docker
sudo systemctl enable docker
```

## 3. Create the tunnel (Cloudflare dashboard)

1. **dash.cloudflare.com → Networking → Tunnels → Create a tunnel → Cloudflared**. Name it `property-game`.
   (Older layout: Cloudflare One / Zero Trust → Networks → Connectors → Cloudflare Tunnels.)
2. Copy the **token** (the long string after `--token`). You need it for `TUNNEL_TOKEN` in `.env`.
3. **Routes → Add route → Published application**: subdomain `rt`, your domain, service type **HTTP**, URL `game-server:8080`.

WebSockets work through tunnels by default. Cloudflare renames these menus now and then; look for "Tunnels" and "Published application".

## 4. Create the backup bucket (Cloudflare R2)

1. **R2 → Create bucket** named `property-game-backups`.
2. **R2 → Manage API tokens → Create token** with *Object Read & Write* on that bucket. Copy the access key ID and secret.
3. The endpoint is `https://<ACCOUNT_ID>.r2.cloudflarestorage.com`.

## 5. Start it

```sh
sudo mkdir -p /opt/property-game && sudo chown $USER /opt/property-game && cd /opt/property-game
# copy compose.yaml, update.sh, .env.example and server.env.example from this folder, then:
cp .env.example .env && cp server.env.example server.env
chmod 600 .env server.env && nano .env && nano server.env  # fill in every value
openssl rand -base64 32                                  # paste as GAME_SECRET_KEY in server.env; keep a copy
docker compose up -d
docker compose ps                                        # both services "Up", game-server "healthy"
curl https://rt.<your-domain>/healthz                    # {"ok":true,...}
```

If `docker compose pull` says *denied*, the image on GitHub is private. Either make it public
(GitHub → your profile → Packages → `…-server` → Package settings → Change visibility), or log in once with a
token that has `read:packages`: `docker login ghcr.io -u <github-user>`.

## 6. Turn on automatic updates

```sh
chmod +x /opt/property-game/update.sh
sudo touch /var/log/property-game-update.log && sudo chown $USER /var/log/property-game-update.log
( crontab -l 2>/dev/null; echo '*/5 * * * * /opt/property-game/update.sh >> /var/log/property-game-update.log 2>&1' ) | crontab -
```

The updater waits while anyone is connected (a dropped player's seat counts for its reconnect time),
but never more than 6 hours. If a new image fails its health check, the updater rolls back to the previous
one and skips that image until a newer one is published.

- Update right away: `FORCE=1 ./update.sh`
- Pause automatic updates: `touch /opt/property-game/.update-paused` (delete the file to resume)
- A server you stopped yourself (`docker compose stop game-server`) is left stopped.

## 7. Point the website at it (Vercel project settings → Environment Variables)

```
NEXT_PUBLIC_API_URL=https://rt.<your-domain>
NEXT_PUBLIC_RT_URL=wss://rt.<your-domain>
```

`ALLOWED_ORIGINS` in `server.env` must list the website's address, for example `https://<project>.vercel.app`.

## Everyday commands

| | |
|---|---|
| Logs | `docker compose logs -f game-server` |
| Restart | `docker compose restart game-server` (games resume, players reconnect) |
| Status | `curl https://rt.<your-domain>/healthz` shows rooms and players |
| Update log | `tail /var/log/property-game-update.log` |

## Restore from backup (disk lost, new VM)

Do steps 2–5 on the new VM with the same `.env` and `server.env`. On first start, the server sees an empty volume and
restores the database from R2 before it starts. To check a backup without touching the live server:

```sh
docker compose run --rm --entrypoint litestream game-server restore -config /etc/litestream.yml -o /tmp/check.db /data/game.db
```

## Security notes

- No ports are opened on the home router or the VM. Only the tunnel connects out.
- The containers run without admin rights, and `.env` / `server.env` are readable only by their owner (`chmod 600`).
- The tunnel token lives only in `.env` and the `cloudflared` container, never in the game server.
- Whoever runs the PC can read the game database (nicknames and game history only, no passwords or emails).
- Optional, to keep the VM away from other devices at home: use the hypervisor's NAT mode (not bridged), and if
  the router supports it, put the PC on a guest network. Don't block private address ranges with a firewall inside the VM:
  NAT gateways and DNS live in those ranges, and the VM would lose internet.
