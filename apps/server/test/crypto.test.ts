import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createHmacRng, newSalt, newSeed, seedCommitment, verifySeedReveal } from "../src/crypto/hmacRng";
import { createSecretBox } from "../src/crypto/secretBox";
import { createTicketSigner, hashToken, matchTokenHash, newSeatToken } from "../src/crypto/tokens";

describe("crypto", () => {
  it("HMAC RNG: one block per draw, counter based, reproducible", () => {
    const seed = "11".repeat(32);
    const rng = createHmacRng(seed, 0);
    const msg = Buffer.alloc(8);
    const u = createHmac("sha256", Buffer.from(seed, "hex")).update(msg).digest().readUInt32BE(0);
    expect(rng.int(2 ** 32)).toBe(u);
    expect(rng.counter).toBe(1);
    const a = Array.from({ length: 50 }, () => rng.int(6));
    const again = createHmacRng(seed, 1);
    expect(Array.from({ length: 50 }, () => again.int(6))).toEqual(a);
    expect(a.every((x) => x >= 0 && x < 6)).toBe(true);
    expect(() => rng.int(0)).toThrow();
  });

  it("seed commitment is sha256(seed || salt) and the reveal verifies", () => {
    const seed = newSeed();
    const salt = newSalt();
    expect(salt).toMatch(/^[0-9a-f]{32}$/);
    const c = seedCommitment(seed, salt);
    expect(c).toBe(createHash("sha256").update(Buffer.from(seed + salt, "hex")).digest("hex"));
    // Unsalted (the Stage 1 bug) differs.
    expect(c).not.toBe(createHash("sha256").update(Buffer.from(seed, "hex")).digest("hex"));
    expect(verifySeedReveal(c, `${seed}.${salt}`)).toBe(true);
    expect(verifySeedReveal(c, `${seed}.${newSalt()}`)).toBe(false);
    expect(verifySeedReveal(c, `${newSeed()}.${salt}`)).toBe(false);
    for (const bad of ["", seed, `${seed}.`, `${seed}.${salt}.x`, `${seed}.zz`]) expect(verifySeedReveal(c, bad)).toBe(false);
    expect(verifySeedReveal("nothex", `${seed}.${salt}`)).toBe(false);
  });

  it("secret box: round trip, AAD bound, tamper detected", () => {
    const box = createSecretBox(Buffer.alloc(32, 1));
    const sealed = box.seal('{"x":1}', "g:1");
    expect(sealed[0]).toBe(1);
    expect(sealed.length).toBe(1 + 12 + 7 + 16);
    expect(box.open(sealed, "g:1")).toBe('{"x":1}');
    expect(() => box.open(sealed, "g:2")).toThrow();
    const bad = Buffer.from(sealed);
    bad[14]! ^= 1;
    expect(() => box.open(bad, "g:1")).toThrow();
    expect(() => createSecretBox(Buffer.alloc(32, 2)).open(sealed, "g:1")).toThrow();
  });

  it("seat tokens: 22 url-safe chars, only the hash is compared", () => {
    const t = newSeatToken();
    expect(t).toMatch(/^[A-Za-z0-9_-]{22}$/);
    const hashes = [hashToken(newSeatToken()), hashToken(t), hashToken(newSeatToken())];
    expect(matchTokenHash(t, hashes)).toBe(1);
    expect(matchTokenHash(newSeatToken(), hashes)).toBe(-1);
  });

  it("spectator tickets: signed, bound to the game, expire", () => {
    const k = Buffer.alloc(32, 3);
    const signer = createTicketSigner(k);
    const t = signer.issue("game-1", 1_000);
    expect(t.startsWith("v1.")).toBe(true);
    expect(signer.verify(t, "game-1", 999)).toBe(true);
    expect(signer.verify(t, "game-1", 1_000)).toBe(false);
    expect(signer.verify(t, "game-2", 0)).toBe(false);
    expect(createTicketSigner(Buffer.alloc(32, 4)).verify(t, "game-1", 0)).toBe(false);
    const [v, body, sig] = t.split(".");
    const forged = Buffer.from(JSON.stringify({ gid: "game-1", exp: 9e15, jti: "x" })).toString("base64url");
    expect(signer.verify(`${v}.${forged}.${sig}`, "game-1", 0)).toBe(false);
    expect(signer.verify(`${v}.${body}`, "game-1", 0)).toBe(false);
  });
});
