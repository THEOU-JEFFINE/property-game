import { describe, expect, it } from "vitest";
import { ipKey, RateLimiter } from "../src/http/rateLimit";

describe("RateLimiter", () => {
  it("keys IPv6 by /64 and IPv4-mapped IPv6 as IPv4", () => {
    expect(ipKey("2001:db8:1:2:aaaa::1")).toBe("2001:db8:1:2::/64");
    expect(ipKey("2001:0db8:0001:0002:ffff:ffff:ffff:fffe")).toBe("2001:db8:1:2::/64");
    expect(ipKey("2001:db8::5")).toBe("2001:db8:0:0::/64");
    expect(ipKey("::1")).toBe("0:0:0:0::/64");
    expect(ipKey("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
    expect(ipKey("::ffff:203.0.113.4")).toBe("203.0.113.4");
    expect(ipKey("203.0.113.4")).toBe("203.0.113.4");
  });

  it("one /64 shares a bucket", () => {
    const l = new RateLimiter(2, 0, () => 0);
    const take = (a: string) => l.take(ipKey(a));
    expect([take("2001:db8::1"), take("2001:db8::2"), take("2001:db8::3")]).toEqual([true, true, false]);
    expect(take("2001:db8:0:1::1")).toBe(true); // the next /64 is someone else
  });

  it("a flood of new keys evicts idle buckets, never resets an active one", () => {
    let now = 0;
    const l = new RateLimiter(2, 1, () => now, 100);
    l.take("victim");
    l.take("victim"); // empty now
    for (let i = 0; i < 500; i++) l.take(`k${i}`);
    expect(l.size).toBeLessThanOrEqual(100);
    // The old code cleared every bucket, which gave the limited client a full one back.
    expect(l.take("victim")).toBe(false);
    now = 2_000; // everything refilled: all are idle and go first
    for (let i = 0; i < 200; i++) l.take(`n${i}`);
    expect(l.size).toBeLessThanOrEqual(100);
  });
});
