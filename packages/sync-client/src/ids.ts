/**
 * Random id for clientId, cmdId and handover instances. crypto.randomUUID exists only in
 * secure contexts (https, localhost); getRandomValues works everywhere, so plain-http
 * LAN testing (http://192.168.x.x) still works. 32 hex chars match CmdId and ClientId.
 */
export function randomId(): string {
  const c = globalThis.crypto;
  if (typeof c?.randomUUID === "function") return c.randomUUID();
  const b = new Uint8Array(16);
  c.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}
