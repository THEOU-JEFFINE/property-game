// Production clock and scheduler.
import { performance } from "node:perf_hooks";
import type { MonotonicClock, Scheduler, TimerHandle } from "./ports";

export const systemClock: MonotonicClock = {
  mono: () => performance.now(),
  wall: () => Date.now(),
};

/** setTimeout on the monotonic clock. Rounds up so a timer never fires before monoMs. */
export function createScheduler(clock: MonotonicClock = systemClock): Scheduler {
  let next = 1;
  const live = new Map<number, ReturnType<typeof setTimeout>>();
  return {
    at(monoMs: number, fn: () => void): TimerHandle {
      const id = next++;
      const t = setTimeout(() => {
        live.delete(id);
        fn();
      }, Math.max(0, Math.ceil(monoMs - clock.mono())));
      live.set(id, t);
      return { id };
    },
    cancel(h: TimerHandle) {
      const t = live.get(h.id);
      if (t !== undefined) clearTimeout(t);
      live.delete(h.id);
    },
  };
}
