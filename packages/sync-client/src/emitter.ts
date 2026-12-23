export type Unsub = () => void;

/** Minimal listener set. A throwing listener does not stop the others. */
export class Emitter<A extends unknown[]> {
  private cbs = new Set<(...a: A) => void>();

  on(cb: (...a: A) => void): Unsub {
    this.cbs.add(cb);
    return () => void this.cbs.delete(cb);
  }

  emit(...a: A): void {
    for (const cb of [...this.cbs]) {
      try {
        cb(...a);
      } catch (err) {
        queueMicrotask(() => {
          throw err;
        });
      }
    }
  }

  clear(): void {
    this.cbs.clear();
  }
}
