import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";

type Bucket = { tokens: number; at: number };

/** In-memory token bucket per key. One server machine, so no shared store is needed. */
export class RateLimiter {
  private buckets = new Map<string, Bucket>();
  constructor(
    private readonly capacity: number,
    private readonly refillPerSec: number,
    private readonly now: () => number = Date.now,
    private readonly maxKeys = 10_000,
  ) {}

  take(key: string): boolean {
    const t = this.now();
    const b = this.buckets.get(key) ?? { tokens: this.capacity, at: t };
    b.tokens = Math.min(this.capacity, b.tokens + ((t - b.at) / 1000) * this.refillPerSec);
    b.at = t;
    const ok = b.tokens >= 1;
    if (ok) b.tokens -= 1;
    this.buckets.set(key, b);
    if (this.buckets.size > this.maxKeys) this.evict(t);
    return ok;
  }

  get size(): number {
    return this.buckets.size;
  }

  /**
   * Drops buckets that have refilled (the same as a new one). If that is not enough,
   * drops the fullest ones first: an empty bucket is a client being limited right now,
   * and dropping it would let it start over. Goes down to 90% so this runs rarely.
   */
  private evict(t: number) {
    const level = (b: Bucket) => b.tokens + ((t - b.at) / 1000) * this.refillPerSec;
    for (const [k, b] of this.buckets) if (level(b) >= this.capacity) this.buckets.delete(k);
    const target = Math.floor(this.maxKeys * 0.9);
    if (this.buckets.size <= target) return;
    const byLevel = [...this.buckets].sort((x, y) => level(y[1]) - level(x[1]));
    for (const [k] of byLevel.slice(0, this.buckets.size - target)) this.buckets.delete(k);
  }
}

/**
 * Rate-limit key for an address. IPv6 is grouped by its /64 (one subscriber usually gets
 * a whole /64), IPv4-mapped IPv6 counts as IPv4.
 */
export function ipKey(addr: string): string {
  const a = addr.trim();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(a);
  if (mapped) return mapped[1]!;
  if (isIP(a) !== 6) return a;
  const [head = "", tail = ""] = a.split("%")[0]!.toLowerCase().split("::");
  const h = head ? head.split(":") : [];
  const tl = tail ? tail.split(":") : [];
  const groups = a.includes("::") ? [...h, ...Array(8 - h.length - tl.length).fill("0"), ...tl] : h;
  return `${groups
    .slice(0, 4)
    .map((g) => g.replace(/^0+(?=.)/, ""))
    .join(":")}::/64`;
}

export function clientIp(req: IncomingMessage, header: string | null): string {
  const v = header ? req.headers[header] : undefined;
  if (typeof v === "string" && v) return ipKey(v.split(",")[0]!);
  return ipKey(req.socket.remoteAddress ?? "unknown");
}
