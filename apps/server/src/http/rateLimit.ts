import type { Request } from "express";

/** In-memory token bucket per key. One server machine, so no shared store is needed. */
export class RateLimiter {
  private buckets = new Map<string, { tokens: number; at: number }>();
  constructor(
    private readonly capacity: number,
    private readonly refillPerSec: number,
    private readonly now: () => number = Date.now,
  ) {}

  take(key: string): boolean {
    const t = this.now();
    const b = this.buckets.get(key) ?? { tokens: this.capacity, at: t };
    b.tokens = Math.min(this.capacity, b.tokens + ((t - b.at) / 1000) * this.refillPerSec);
    b.at = t;
    if (this.buckets.size > 10_000) this.buckets.clear(); // crude memory bound
    if (b.tokens < 1) {
      this.buckets.set(key, b);
      return false;
    }
    b.tokens -= 1;
    this.buckets.set(key, b);
    return true;
  }
}

export function clientIp(req: Request, header: string | null): string {
  const v = header ? req.headers[header] : undefined;
  if (typeof v === "string" && v) return v;
  return req.socket.remoteAddress ?? "unknown";
}
