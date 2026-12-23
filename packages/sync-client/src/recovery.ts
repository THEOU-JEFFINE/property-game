import { RoomCode, SeatToken } from "@game/protocol";

/** `<origin>/r/CODE#k=<seatToken>`. The token is in the fragment, so it never reaches a server log. */
export function buildRecoveryLink(origin: string, code: string, seatToken: string): string {
  return `${origin.replace(/\/+$/, "")}/r/${encodeURIComponent(code)}#k=${encodeURIComponent(seatToken)}`;
}

/** Reads a recovery link (absolute or relative). Returns null unless both parts are valid. */
export function parseRecoveryLink(href: string): { code: string; seatToken: string } | null {
  let url: URL;
  try {
    url = new URL(href, "http://local.invalid");
  } catch {
    return null;
  }
  const m = /^\/r\/([^/]+)\/?$/.exec(url.pathname);
  if (!m?.[1]) return null;
  const code = RoomCode.safeParse(decodeURIComponent(m[1]).toUpperCase());
  const token = SeatToken.safeParse(new URLSearchParams(url.hash.replace(/^#/, "")).get("k") ?? "");
  if (!code.success || !token.success) return null;
  return { code: code.data, seatToken: token.data };
}

/** The same URL without the token fragment, for history.replaceState. */
export function stripRecoveryToken(href: string): string {
  const i = href.indexOf("#");
  return i < 0 ? href : href.slice(0, i);
}
