/**
 * Minimal timer driver for `CacheTaxTracker`: wakes at `tracker.nextWakeAt`, runs
 * `tracker.tick(now)` and hands the resulting events to the host. Injectable timer API so
 * tests can run a deterministic fake clock. Desktop hosts can implement the same loop with
 * `task.delay` (seconds).
 */

import type { CacheTaxTracker, TrackerEvent } from "./tracker"

export interface TimerApi {
  now(): number
  setTimeout(callback: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export class CacheTaxTimer {
  private handle: unknown = null
  private stopped = true

  constructor(
    private readonly tracker: CacheTaxTracker,
    private readonly api: TimerApi,
    private readonly onEvents: (events: readonly TrackerEvent[], at: number) => void,
  ) {}

  /** Starts (or restarts) the wake loop. Safe to call after any state change. */
  start(): void {
    this.stopped = false
    this.reschedule()
  }

  /** Cancels the pending wake. No further events fire until `start`/`reschedule`. */
  stop(): void {
    this.stopped = true
    this.clear()
  }

  /** Runs due events at the current time and schedules the next wake, cancelling any prior one. */
  reschedule(): void {
    this.clear()
    if (this.stopped) return
    const now = this.api.now()
    const events = this.tracker.tick(now)
    if (events.length > 0) this.onEvents(events, now)
    if (this.stopped) return
    const at = this.tracker.nextWakeAt(now)
    if (at == null) return
    const delay = Math.max(0, at - now)
    this.handle = this.api.setTimeout(() => {
      this.handle = null
      this.reschedule()
    }, delay)
  }

  private clear(): void {
    if (this.handle != null) {
      this.api.clearTimeout(this.handle)
      this.handle = null
    }
  }
}
