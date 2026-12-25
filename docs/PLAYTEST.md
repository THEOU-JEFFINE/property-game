# Rough playtest (Stage 2)

Goal: 4-6 friends play a whole game on the unstyled debug board and write down what feels wrong. The board is ugly on purpose. We test the rules, the pacing and the flow, not the looks.

## Before you start

- Needs Node 26 and pnpm 11. Run `pnpm install` once.
- Plan about 60-90 minutes for 4-6 players. The game ends when one player is left (or by an end vote).
- One person keeps notes, or everyone notes their own. File them as issues afterwards (see the end of this page).

## Hot-seat: everyone around one screen

The engine runs inside the browser tab. No server needed.

```sh
pnpm --filter @game/web dev
```

1. Open http://localhost:3000/debug and keep the mode on **hot-seat**.
2. Type the names (2-12, comma separated). A seed is optional; write it down if you set one, so a game can be replayed later.
3. Click **Open hot-seat table**. Each player gets a control panel with one button per legal command.
4. Every non-host clicks **SetReady**, then the host (seat 0) clicks **HostStart**.
5. Play. Roll, buy or decline, bid, build, trade, end turn. The forms under each panel cover bids, trades, shuttle steps, mortgage transfers and rules.

A hot-seat table is saved in the browser after every move. After a reload, press "Resume saved table". Quit clears the save.

## Online: each player on their own device

### Same Wi-Fi

One laptop runs both the server and the web app. Find its LAN address (for example `192.168.1.20`), then:

```sh
NEXT_PUBLIC_API_URL=http://192.168.1.20:2567 NEXT_PUBLIC_RT_URL=ws://192.168.1.20:2567 pnpm build
pnpm --filter @game/server start &
pnpm --filter @game/web start
```

The `NEXT_PUBLIC_*` addresses are fixed at build time, so rebuild if the address changes. Everyone opens `http://192.168.1.20:3000/debug` and picks **online**.

### Across the internet

Use the home server ([deploy/home/README.md](../deploy/home/README.md)) with the web app on Vercel, and open `/debug` on the web address.

### In the room

1. One player enters a nickname and creates a room. Share the 6-letter room code.
2. The others enter a nickname and the code, then join.
3. The host can change the rules before start (preset and overrides JSON), for example a shorter reconnect timer.
4. Everyone else clicks **SetReady**; the host clicks **HostStart**.
5. Try the rough edges on purpose at least once: lock a phone for a minute, reload the page, open your seat link on a second device, let a timer run out, pause and resume.

## What to note

Write down the round number (top of the board) with each note. For a bug, also copy the last lines of the event log.

- **Rules:** anything that felt unfair, surprising or wrong. Rent, auctions, the holding cell, debts, bankruptcy, the end vote.
- **Pacing:** turns that dragged, timers that were too short or too long, waiting on one player.
- **Flow:** moments when nobody knew whose move it was, or what they could do.
- **Trades and auctions:** were they used? Did anything get stuck?
- **Disconnects (online):** what happened when a phone locked or a page reloaded? Did the player get their seat back?
- **Bugs:** a button that did nothing, an error message, two screens that disagree (compare `data-state-hash` in the page source or the seq numbers).
- **Length:** how long the game took, and whether it ended by last player standing or by vote.

## Filing notes

File each note as its own GitHub issue with the **Playtest note** template (`.github/ISSUE_TEMPLATE/playtest.md`, label `playtest`): New issue, then pick "Playtest note". One issue per problem makes them easier to sort. Don't paste seat links or recovery links into issues: they let anyone take your seat.
