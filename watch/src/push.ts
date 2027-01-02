// Step 7: which alerts are pushed (ntfy / Nostr / self-host channels) and which only go to the feed. The feed is the
// record of every alert; push is capped per window so a flood can't bury people, and what was held back is announced as
// "N more, see feed". Escalations and drains always break through: a bigger band for an open incident is never muted.
// Pure: block height is the clock.
import type { Alert } from './engine.ts';

export interface PushItem { alert: Alert; topics: string[]; moreSince: number; breakthrough: boolean }
export interface PushOptions { maxPerWindow: number; windowBlocks: number }
const PUSHED: ReadonlySet<Alert['rule']> = new Set(['first_move', 'escalation', 'drain', 'burst', 'deshield', 'whale_drain']);
const BREAKTHROUGH: ReadonlySet<Alert['rule']> = new Set(['escalation', 'drain']);

export class PushPolicy {
  private o: PushOptions;
  private recent: number[] = []; // heights of capped pushes in the window
  private held = 0;
  constructor(o: Partial<PushOptions> = {}, saved?: { recent: number[]; held: number }) {
    this.o = { maxPerWindow: 6, windowBlocks: 144, ...o }; // 6 an hour
    if (saved && Array.isArray(saved.recent) && Number.isFinite(saved.held)) { this.recent = saved.recent.filter(Number.isFinite); this.held = saved.held; }
  }

  /** What a restart needs to keep the cap (saved next to the checkpoint). */
  state(): { recent: number[]; held: number } { return { recent: [...this.recent], held: this.held }; }

  suppressed(_topic: 'all'): number { return this.held; }

  offer(a: Alert): PushItem[] {
    if (!PUSHED.has(a.rule)) return [];
    this.recent = this.recent.filter((h) => a.height - h < this.o.windowBlocks);
    const breakthrough = BREAKTHROUGH.has(a.rule);
    if (!breakthrough && this.recent.length >= this.o.maxPerWindow) { this.held++; return []; }
    if (!breakthrough) this.recent.push(a.height);
    const moreSince = this.held; this.held = 0;
    const topics = ['all', `cluster:${a.cluster}`, ...a.sources.map((s) => `address:${s}`)];
    return [{ alert: a, topics, moreSince, breakthrough }];
  }
}
