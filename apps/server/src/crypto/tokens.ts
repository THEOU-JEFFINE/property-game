// Seat tokens and spectator tickets (docs/stage1-design.md §12.3).
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { TicketSigner } from "../runtime/ports";

/** 16 random bytes, base64url without padding (22 chars). */
export const newSeatToken = (): string => randomBytes(16).toString("base64url");

/** Only this is stored (32 bytes). */
export const hashToken = (token: string): Buffer => createHash("sha256").update(token, "utf8").digest();

/** Index of the hash that matches, or -1. Compares against every entry. */
export function matchTokenHash(token: string, hashes: readonly Buffer[]): number {
  const h = hashToken(token);
  let found = -1;
  for (let i = 0; i < hashes.length; i++) {
    const other = hashes[i]!;
    if (other.length === h.length && timingSafeEqual(other, h) && found === -1) found = i;
  }
  return found;
}

/** v1.<base64url(JSON {gid, exp, jti})>.<base64url(HMAC-SHA256(k_ticket, first two parts))> */
export function createTicketSigner(gameSecretKey: Buffer): TicketSigner {
  const k = createHmac("sha256", gameSecretKey).update("spectator-ticket").digest();
  const sign = (head: string) => createHmac("sha256", k).update(head).digest();
  return {
    issue(gameId: string, expMs: number): string {
      const body = Buffer.from(JSON.stringify({ gid: gameId, exp: expMs, jti: randomUUID() })).toString("base64url");
      const head = `v1.${body}`;
      return `${head}.${sign(head).toString("base64url")}`;
    },
    verify(ticket: string, gameId: string, nowMs: number): boolean {
      const parts = ticket.split(".");
      if (parts.length !== 3 || parts[0] !== "v1") return false;
      const head = `${parts[0]}.${parts[1]}`;
      const want = sign(head);
      const got = Buffer.from(parts[2]!, "base64url");
      if (got.length !== want.length || !timingSafeEqual(got, want)) return false;
      try {
        const p = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as { gid?: unknown; exp?: unknown };
        return p.gid === gameId && typeof p.exp === "number" && p.exp > nowMs;
      } catch {
        return false;
      }
    },
  };
}
