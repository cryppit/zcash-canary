// The public heartbeat (heartbeat.json next to the feeds): when the watcher last reported, how far it has confirmed,
// and each server's tip and error counts. No addresses and no counts of watched activity. The watch page (and anyone
// else) reads it to tell a quiet market from a dead watcher.
import type { Health } from './watcher.ts';

export interface Heartbeat {
  version: 1; at: string; safeHeight: number; chainTip: number; disagreements: number;
  servers: Record<string, { tip: number; errors: number; offHash: number; okAt: string | null }>; // okAt: last successful poll
  watching?: number; // how many addresses are watched: a count, never the addresses
}

export function heartbeat(h: Health, tips: Record<string, number>, at: string, okAt: Record<string, string> = {}, watching?: number): Heartbeat {
  const names = [...new Set([...Object.keys(tips), ...Object.keys(h.hosts), ...Object.keys(okAt)])].sort();
  const servers: Heartbeat['servers'] = {};
  for (const n of names) servers[n] = { tip: tips[n] ?? h.hosts[n]?.height ?? 0, errors: h.hosts[n]?.errors ?? 0, offHash: h.hosts[n]?.offHash ?? 0, okAt: okAt[n] ?? null };
  const chainTip = Math.max(0, ...Object.values(servers).map((s) => s.tip));
  return { version: 1, at, safeHeight: h.safeHeight, chainTip, disagreements: h.disagreements, servers, ...(Number.isFinite(watching) ? { watching } : {}) };
}
