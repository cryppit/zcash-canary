// Step 7: which alerts are pushed (ntfy / Nostr / self-host channels) and which only go to the feed. The feed is the
// record of every alert; push is capped per window so a flood can't bury people, and what was held back is announced as
// "N more, see feed". Escalations and drains always break through: a bigger band for an open incident is never muted.
// Pure: block height is the clock.
import type { Alert } from './engine.ts';

export interface PushItem { alert: Alert; topics: string[]; moreSince: number; breakthrough: boolean }
export interface PushOptions { maxPerWindow: number; windowBlocks: number }
const PUSHED: ReadonlySet<Alert['rule']> = new Set(['first_move', 'escalation', 'drain', 'burst', 'deshield', 'whale_drain']);
const BREAKTHROUGH: ReadonlySet<Alert['rule']> = new Set(['escalation', 'drain']);

type Cap = { recent: number[]; held: number }; // heights of capped pushes in the window; pushes held back since the last
const restoreCap = (c: unknown): Cap | undefined => {
  const x = c as Partial<Cap> | undefined;
  return x && Array.isArray(x.recent) && Number.isFinite(x.held) ? { recent: x.recent.filter(Number.isFinite), held: x.held as number } : undefined;
};

export class PushPolicy {
  private o: PushOptions;
  private recent: number[] = []; // heights of capped pushes in the window
  private held = 0;
  // Whale drains have a cap of their own, so the current rules push exactly as they did before the tier existed.
  private whale: Cap = { recent: [], held: 0 };
  constructor(o: Partial<PushOptions> = {}, saved?: { recent: number[]; held: number; whale?: Cap }) {
    this.o = { maxPerWindow: 6, windowBlocks: 144, ...o }; // 6 an hour
    const main = restoreCap(saved);
    if (main) { this.recent = main.recent; this.held = main.held; }
    this.whale = restoreCap(saved?.whale) ?? this.whale;
  }

  /** What a restart needs to keep the caps (saved next to the checkpoint). */
  state(): { recent: number[]; held: number; whale: Cap } { return { recent: [...this.recent], held: this.held, whale: { recent: [...this.whale.recent], held: this.whale.held } }; }

  suppressed(_topic: 'all'): number { return this.held; }

  offer(a: Alert): PushItem[] {
    if (!PUSHED.has(a.rule)) return [];
    const topics = ['all', `cluster:${a.cluster}`, ...a.sources.map((s) => `address:${s}`)];
    if (a.rule === 'whale_drain') {
      const w = this.whale;
      w.recent = w.recent.filter((h) => a.height - h < this.o.windowBlocks);
      if (w.recent.length >= this.o.maxPerWindow) { w.held++; return []; }
      w.recent.push(a.height);
      const moreSince = w.held; w.held = 0;
      return [{ alert: a, topics, moreSince, breakthrough: false }];
    }
    this.recent = this.recent.filter((h) => a.height - h < this.o.windowBlocks);
    const breakthrough = BREAKTHROUGH.has(a.rule);
    if (!breakthrough && this.recent.length >= this.o.maxPerWindow) { this.held++; return []; }
    if (!breakthrough) this.recent.push(a.height);
    const moreSince = this.held; this.held = 0;
    return [{ alert: a, topics, moreSince, breakthrough }];
  }
}
