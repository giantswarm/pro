/**
 * The time a lane paces by. Tests pass a fake clock that moves only when
 * they say so, so pacing and saturation are tested without waiting.
 */

import { setTimeout as sleep } from 'node:timers/promises';

export const systemClock = Object.freeze({
  now: () => Date.now(),
  /** Sleep for ms, ending early when signal aborts. */
  sleep: (ms, signal) => sleep(ms, undefined, { signal }).catch(error => {
    if (error.name !== 'AbortError') throw error;
  })
});

/**
 * A clock for tests: now() moves only through advance(), and sleepers wake
 * when the time they wait for is reached.
 */
export class FakeClock {
  constructor(start = Date.parse('2026-11-28T09:00:00Z')) {
    this.time = start;
    this.sleepers = [];
  }

  now() {
    return this.time;
  }

  sleep(ms, signal) {
    return new Promise(resolve => {
      const sleeper = { at: this.time + ms, resolve };
      this.sleepers.push(sleeper);
      signal?.addEventListener('abort', () => {
        this.sleepers = this.sleepers.filter(s => s !== sleeper);
        resolve();
      }, { once: true });
    });
  }

  /** Move the time forward, waking sleepers in order, and let them run. */
  async advance(ms) {
    const end = this.time + ms;
    for (;;) {
      await settle();
      const next = this.sleepers.filter(s => s.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      this.time = Math.max(this.time, next.at);
      this.sleepers = this.sleepers.filter(s => s !== next);
      next.resolve();
    }
    this.time = end;
    await settle();
  }
}

/** Let pending promise callbacks and I/O callbacks run. */
export async function settle() {
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
}
