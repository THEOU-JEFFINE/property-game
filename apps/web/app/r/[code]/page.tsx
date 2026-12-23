"use client";

// Recovery link /r/CODE#k=<seatToken>: store the seat, drop the token from the URL, open the room.
import { RestClient, defaultStorage, parseRecoveryLink } from "@game/sync-client";
import { useEffect, useState } from "react";

const API = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:2567";

export default function RecoverSeat() {
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const link = parseRecoveryLink(window.location.href);
    // Never leave the token in the address bar or history.
    window.history.replaceState(null, "", window.location.pathname);
    if (!link) return setError("This seat link is not valid.");
    new RestClient(API)
      .rejoin(link.code, { seatToken: link.seatToken })
      .then((r) => {
        const storage = defaultStorage();
        storage.setSeatToken(r.gameId, link.seatToken);
        storage.setGameId(link.code, r.gameId);
        window.location.replace(`/?room=${link.code}`);
      })
      .catch(() => setError("This seat link is no longer valid."));
  }, []);
  return <main>{error ? <p role="alert">{error}</p> : <p>Restoring your seat…</p>}</main>;
}
