// HMAC-SHA256(seed, counter) RNG (docs/stage1-design.md §12.1).
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { CountingRng } from "../runtime/ports";

const TWO_32 = 2 ** 32;

/** 32 random bytes as hex. */
export const newSeed = (): string => randomBytes(32).toString("hex");

/** 16 random bytes as hex. Salts the seed commitment. */
export const newSalt = (): string => randomBytes(16).toString("hex");

/**
 * sha256(seed bytes || salt bytes), hex. Published in rooms.seed_commitment and in state at
 * create; seed and salt are revealed in GameEnded.seedReveal ("<seedHex>.<saltHex>").
 */
export const seedCommitment = (seedHex: string, saltHex: string): string =>
  createHash("sha256")
    .update(Buffer.concat([Buffer.from(seedHex, "hex"), Buffer.from(saltHex, "hex")]))
    .digest("hex");

const HEX = /^(?:[0-9a-f]{2})+$/;

/** True when reveal is "<seedHex>.<saltHex>" and sha256(seed || salt) equals the commitment. */
export function verifySeedReveal(commitment: string, reveal: string): boolean {
  const parts = reveal.split(".");
  if (parts.length !== 2 || !HEX.test(parts[0]!) || !HEX.test(parts[1]!) || !/^[0-9a-f]{64}$/.test(commitment)) return false;
  const got = Buffer.from(seedCommitment(parts[0]!, parts[1]!), "hex");
  return timingSafeEqual(got, Buffer.from(commitment, "hex"));
}

/** One HMAC block per draw attempt; the counter only goes up. */
export function createHmacRng(seedHex: string, counter: number): CountingRng {
  const key = Buffer.from(seedHex, "hex");
  if (key.length !== 32) throw new Error("seed must be 32 bytes");
  if (!Number.isSafeInteger(counter) || counter < 0) throw new Error("bad rng counter");
  let c = counter;
  const msg = Buffer.alloc(8);
  return {
    get counter() {
      return c;
    },
    int(n: number): number {
      if (!Number.isInteger(n) || n < 1 || n > TWO_32) throw new RangeError(`bad rng bound ${n}`);
      const limit = Math.floor(TWO_32 / n) * n;
      for (;;) {
        msg.writeBigUInt64BE(BigInt(c));
        c++;
        const u = createHmac("sha256", key).update(msg).digest().readUInt32BE(0);
        if (u < limit) return u % n;
      }
    },
  };
}
