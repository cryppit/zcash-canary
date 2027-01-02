// Step 8: the public feeds (JSON Feed 1.1 and Atom) built from the alert log: one for everything, one per source address.
// One entry per alert; later status updates (confirmed / dropped) change that entry. Titles state facts only (no
// "theft", "hack" or guesses about intent). Pure and deterministic: the same alerts always give the same bytes.
export const CAVEAT = 'Transparent and pool-boundary activity only: moves inside the shielded pools are invisible by design. Addresses only: the feed names no owners; who holds an address is for the reader to work out.';

export interface Stored {
  id: string; rule: string; cluster: string; height: number; status: string; sources: string[]; txids: string[];
  amountZat: string; cumulativeZat?: string; fractionOfPeak?: number; destination?: string; band?: string; incident?: string;
  probeTxid?: string; refersTo?: string; reason?: string; mimics?: string; receipt: string; observedAt: string;
  caughtUp?: boolean; // found after a restart, while replaying blocks the watcher had missed
  shape?: string; whaleReason?: string; shareBp?: number; history?: string; balanceFrom?: string; // whale_drain only (src/whale.ts)
}

const zec = (zat: string) => {
  const cents = (BigInt(zat) + 500_000n) / 1_000_000n;
  return `${(cents / 100n).toLocaleString('en-US')}.${(cents % 100n).toString().padStart(2, '0')}`;
};
const exact = (zat: string) => { const z = BigInt(zat); return `${z / 100_000_000n}.${(z % 100_000_000n).toString().padStart(8, '0')}`; };
const short = (a: string) => (a.length > 16 ? `${a.slice(0, 8)}…${a.slice(-4)}` : a);
const nameOf = (s: Stored) => (/^t[13]/.test(s.cluster) ? `address ${short(s.cluster)}` : s.cluster);
/** Basis points as a percent with two decimals, rounded down like the rule (8,999 bp: 89.99%). */
const bpText = (bp: number | undefined) => (typeof bp === 'number' && Number.isInteger(bp) && bp >= 0 ? `${Math.floor(bp / 100)}.${String(bp % 100).padStart(2, '0')}%` : '?%');
const DEST: Record<string, string> = { fresh: 'a new address', shielded: 'the shielded pool', probed: 'an address it tested earlier', known: 'a known address' };

function title(s: Stored): string {
  const n = nameOf(s), amt = `${zec(s.amountZat)} ZEC`;
  switch (s.rule) {
    case 'first_move': return `First move: ${amt} left ${n} to ${DEST[s.destination ?? 'known']}`;
    case 'escalation': return `Running total ${zec(s.cumulativeZat ?? s.amountZat)} ZEC left ${n} (crossed ${s.band})`;
    case 'drain': return `Drain: ${n} moved ${amt}, 90% or more of its balance, within an hour`;
    case 'burst': return `Burst: ${s.txids.length} outflows from ${n} in 15 minutes, ${amt}`;
    case 'deshield': return `Deshield: ${amt} left the shielded pools to new transparent addresses`;
    case 'whale_drain': return `Whale drain: ${n} moved ${bpText(s.shareBp)} of its balance, ${amt}, to ${DEST[s.destination ?? 'fresh'] ?? 'a new address'}`;
    case 'warning': return s.reason === 'lookalike'
      ? `Warning: ${amt} dust sent to ${n} from an address that looks like one it paid`
      : `Warning: ${n} sent ${amt} to a new address`;
    default: return `${s.rule}: ${amt}, ${n}`;
  }
}

function content(s: Stored, status: string): string {
  const lines = [title(s), `Rule: ${s.rule} · Status: ${status} · Height: ${s.height}`,
    `Amount: ${exact(s.amountZat)} ZEC${s.fractionOfPeak !== undefined ? ` (${(s.fractionOfPeak * 100).toFixed(2)}% of the 30-day peak)` : ''}`];
  if (s.cumulativeZat && s.rule === 'escalation') lines.push(`Running total: ${exact(s.cumulativeZat)} ZEC`);
  if (s.rule === 'whale_drain') {
    const basis = s.balanceFrom === 'coins' ? ' (the watcher\'s own count of its coins, the history not read)' : '';
    lines.push(`Share of the balance before${basis}: ${bpText(s.shareBp)} (${s.whaleReason === 'whitehat_split' ? 'in the 89.90 to 90.00% band, both included' : '99.90% or more'})`);
    lines.push(s.history !== 'checked' ? 'History: not read within the watcher\'s limits, so whether it paid this address before is not checked'
      : s.shape === 'bunker' ? 'History: read in full; its first send ever'
        : 'History: read in full; it had sent before, its last send more than 0.01 ZEC, and never paid this address');
  }
  if (s.sources.length) lines.push(`From: ${s.sources.join(', ')}`);
  lines.push(`Transactions: ${s.txids.join(', ')}`);
  if (s.destination) lines.push(`Destination: ${DEST[s.destination] ?? s.destination}`);
  if (s.band || s.incident) lines.push(`Band: ${s.band ?? '-'} · Incident: ${s.incident ?? '-'}`);
  if (s.probeTxid) lines.push(`Earlier small send to the same address: ${s.probeTxid}`);
  if (s.mimics) lines.push(`Looks like: ${s.mimics}`);
  if (s.caughtUp) lines.push('Found late: the watcher was restarted and caught up on blocks it had missed.');
  lines.push(`Receipt: ${s.receipt}`, CAVEAT);
  return lines.join('\n');
}

const xml = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

interface Entry { s: Stored; status: string; modified: string }
function feeds(name: string, idBase: string, entries: Entry[]): { json: string; atom: string } {
  const items = entries.map((e) => ({ id: e.s.id, title: title(e.s), content_text: content(e.s, e.status), date_published: e.s.observedAt, date_modified: e.modified,
    _canary: { rule: e.s.rule, status: e.status, cluster: e.s.cluster, sources: e.s.sources, txids: e.s.txids, amountZat: e.s.amountZat, height: e.s.height,
      destination: e.s.destination ?? null, fractionOfPeak: e.s.fractionOfPeak ?? null, cumulativeZat: e.s.rule === 'escalation' ? (e.s.cumulativeZat ?? null) : null, band: e.s.band ?? null, incident: e.s.incident ?? null, caughtUp: e.s.caughtUp === true, receipt: e.s.receipt,
      ...(e.s.rule === 'whale_drain' ? { shape: e.s.shape ?? null, whaleReason: e.s.whaleReason ?? null, shareBp: e.s.shareBp ?? null, history: e.s.history ?? null, balanceFrom: e.s.balanceFrom ?? null } : {}) } }));
  const updated = entries.reduce((m, e) => (e.modified > m ? e.modified : m), '1970-01-01T00:00:00.000Z');
  const json = JSON.stringify({ version: 'https://jsonfeed.org/version/1.1', title: name, description: CAVEAT, items }, null, 1) + '\n';
  const atom = ['<?xml version="1.0" encoding="utf-8"?>', '<feed xmlns="http://www.w3.org/2005/Atom">',
    `<id>${xml(idBase)}</id>`, `<title>${xml(name)}</title>`, `<subtitle>${xml(CAVEAT)}</subtitle>`, `<updated>${updated}</updated>`,
    ...items.map((i) => ['<entry>', `<id>urn:canary-watch:alert:${xml(i.id)}</id>`, `<title>${xml(i.title)}</title>`, `<published>${i.date_published}</published>`,
      `<updated>${i.date_modified}</updated>`, `<content type="text">${xml(i.content_text)}</content>`, '</entry>'].join('')),
    '</feed>', ''].join('\n');
  return { json, atom };
}

/** Builds every feed file from the alert log (in log order). Keys are paths relative to the feed root. */
export function renderFeeds(log: Stored[], o: { maxAll?: number; maxPerAddress?: number } = {}): Record<string, string> {
  const entries = new Map<string, Entry>();
  for (const s of log) {
    if (s.rule === 'status') {
      const e = s.refersTo ? entries.get(s.refersTo) : undefined;
      if (e) { e.status = s.status; e.modified = s.observedAt; }
      continue;
    }
    if (!entries.has(s.id)) entries.set(s.id, { s, status: s.status, modified: s.observedAt });
  }
  const sorted = [...entries.values()].sort((a, b) => (a.s.observedAt === b.s.observedAt ? a.s.id.localeCompare(b.s.id) : a.s.observedAt < b.s.observedAt ? 1 : -1));
  const out: Record<string, string> = {};
  const all = feeds('Zcash Canary Watch: large transparent ZEC moves', 'urn:canary-watch:all', sorted.slice(0, o.maxAll ?? 500));
  out['all.json'] = all.json; out['all.atom'] = all.atom;
  const byAddr = new Map<string, Entry[]>();
  for (const e of sorted) for (const a of e.s.sources) byAddr.set(a, [...(byAddr.get(a) ?? []), e]);
  for (const [a, es] of [...byAddr].sort(([x], [y]) => x.localeCompare(y))) {
    const f = feeds(`Zcash Canary Watch: ${a}`, `urn:canary-watch:address:${a}`, es.slice(0, o.maxPerAddress ?? 100));
    out[`address/${a}.json`] = f.json; out[`address/${a}.atom`] = f.atom;
  }
  return out;
}
