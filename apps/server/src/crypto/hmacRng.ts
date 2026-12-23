// HMAC-SHA256(seed, counter) RNG (docs/stage1-design.md §12.1).
import { createHash, createHmac, randomBytes } from "node:crypto";
import type { CountingRng } from "../runtime/ports";

const TWO_32 = 2 ** 32;

/** 32 random bytes as hex. */
export const newSeed = (): string => randomBytes(32).toString("hex");

/** sha256 of the seed bytes, hex. Published in rooms.seed_commitment at create. */
export const seedCommitment = (seedHex: string): string => createHash("sha256").update(Buffer.from(seedHex, "hex")).digest("hex");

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
