import { Limits } from "@game/protocol";

interface Sample {
  rtt: number;
  offset: number;
}

/**
 * Server clock estimate (docs/stage1-design.md §9.5): offset = serverNow - (t0 + rtt/2)
 * from the sample with the smallest RTT among the last CLOCK_SAMPLES. Display only.
 */
export class ClockSync {
  private samples: Sample[] = [];

  constructor(private readonly keep: number = Limits.CLOCK_SAMPLES) {}

  /** t0 = local send time, serverNow = server's answer, t1 = local receive time. */
  add(t0: number, serverNow: number, t1: number): void {
    const rtt = Math.max(0, t1 - t0);
    this.samples.push({ rtt, offset: serverNow - (t0 + rtt / 2) });
    if (this.samples.length > this.keep) this.samples.shift();
  }

  private best(): Sample | undefined {
    let best: Sample | undefined;
    for (const s of this.samples) if (!best || s.rtt < best.rtt) best = s;
    return best;
  }

  /** Server time minus local time, in ms. 0 before the first sample. */
  get offset(): number {
    return this.best()?.offset ?? 0;
  }

  get rtt(): number | null {
    return this.best()?.rtt ?? null;
  }

  get size(): number {
    return this.samples.length;
  }
}
