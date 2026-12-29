// Pure summary of a latency recording: how many block transactions each server showed in its mempool before the block,
// how many seconds of warning that gave, and how far apart the servers are. No clock, no I/O.
export type Event =
  | { t: 'start'; at: number }
  | { t: 'mempool'; host: string; txid: string; at: number }
  | { t: 'block'; host: string; height: number; seenAt: number; time: number; txids: string[] };

export interface HostSummary { blocks: number; blockTxs: number; seenFirst: number; leadSeconds: number[] }
export interface Summary {
  hosts: Record<string, HostSummary>;
  crossHostSeconds: Record<string, number[]>;     // "a->b": how much later b first saw a txid than a did (negative = earlier)
  blockSeenDeltaSeconds: Record<string, number[]>; // "a->b": how much later b saw each block than a did
}

const secs = (ms: number) => Math.round(ms) / 1000;

/** `warmupMs`: blocks first seen within this long after the recording's start are skipped (their transactions entered the
 * mempool before anyone was listening). */
export function summarize(events: Event[], warmupMs = 0): Summary {
  const start = events.find((e) => e.t === 'start')?.at ?? -Infinity;
  const first = new Map<string, Map<string, number>>(); // host -> txid -> first seen
  const blocks = new Map<string, Map<number, { seenAt: number; txids: string[] }>>(); // host -> height -> first sighting
  for (const e of events) {
    if (e.t === 'start') continue;
    if (e.t === 'mempool') {
      const m = first.get(e.host) ?? new Map<string, number>(); first.set(e.host, m);
      const prev = m.get(e.txid);
      if (prev === undefined || e.at < prev) m.set(e.txid, e.at);
    } else {
      if (e.seenAt < start + warmupMs) continue;
      const m = blocks.get(e.host) ?? new Map(); blocks.set(e.host, m);
      const prev = m.get(e.height);
      if (!prev || e.seenAt < prev.seenAt) m.set(e.height, { seenAt: e.seenAt, txids: e.txids });
    }
  }
  const hosts: Record<string, HostSummary> = {};
  const hostNames = [...new Set([...first.keys(), ...blocks.keys()])].sort();
  for (const h of hostNames) {
    const s: HostSummary = { blocks: 0, blockTxs: 0, seenFirst: 0, leadSeconds: [] };
    const seen = first.get(h) ?? new Map<string, number>();
    for (const b of (blocks.get(h) ?? new Map()).values()) {
      s.blocks++;
      for (const txid of b.txids.slice(1)) { // the first transaction of a block is the coinbase: never in a mempool
        s.blockTxs++;
        const at = seen.get(txid);
        if (at !== undefined && at <= b.seenAt) { s.seenFirst++; s.leadSeconds.push(secs(b.seenAt - at)); }
      }
    }
    s.leadSeconds.sort((x, y) => x - y);
    hosts[h] = s;
  }
  const crossHostSeconds: Record<string, number[]> = {};
  const blockSeenDeltaSeconds: Record<string, number[]> = {};
  for (let i = 0; i < hostNames.length; i++) for (let j = i + 1; j < hostNames.length; j++) {
    const [a, b] = [hostNames[i], hostNames[j]], key = `${a}->${b}`;
    const fa = first.get(a) ?? new Map(), fb = first.get(b) ?? new Map();
    crossHostSeconds[key] = [...fa].filter(([t]) => fb.has(t)).map(([t, at]) => secs(fb.get(t)! - at)).sort((x, y) => x - y);
    const ba = blocks.get(a) ?? new Map(), bb = blocks.get(b) ?? new Map();
    blockSeenDeltaSeconds[key] = [...ba].filter(([hgt]) => bb.has(hgt)).map(([hgt, v]) => secs(bb.get(hgt)!.seenAt - v.seenAt)).sort((x, y) => x - y);
  }
  return { hosts, crossHostSeconds, blockSeenDeltaSeconds };
}

export function quantile(sorted: number[], q: number): number | null {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
}
