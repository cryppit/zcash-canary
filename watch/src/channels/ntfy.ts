// Push to Cryppit's own ntfy server only (a fixed origin from config, never a URL from a user). Public ntfy.sh topics are
// world-writable, so the server must be ours: readable by anyone, writable only with the watcher's token.
import type { PushItem } from '../push.ts';

export interface NtfyConfig { base: string; token?: string }
export interface Request { url: string; headers: Record<string, string>; body: string }

const topicName = (t: string) => {
  const raw = t === 'all' ? 'zcw-all' : t.startsWith('address:') ? `zcw-${t.slice(8)}` : `zcw-${t.replace(':', '-')}`;
  return raw.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 64);
};

export function ntfyRequests(item: PushItem, title: string, cfg: NtfyConfig): Request[] {
  const u = new URL(cfg.base);
  if (u.protocol !== 'https:') throw new Error('ntfy base must be https');
  if (u.pathname !== '/' || u.search || u.hash || u.username) throw new Error('ntfy base must be a bare origin');
  const a = item.alert;
  const lines = [`${a.txids.join(', ')}`, `from ${a.sources.join(', ') || a.cluster}`];
  if (item.moreSince) lines.push(`${item.moreSince} more since the last push: see the feed`);
  const headers: Record<string, string> = { Title: title.slice(0, 250), Tags: `zcash,${a.rule}`, Priority: a.rule === 'drain' || a.rule === 'escalation' ? '5' : '4' };
  if (cfg.token) headers.Authorization = `Bearer ${cfg.token}`;
  return item.topics.map((t) => ({ url: `${u.origin}/${topicName(t)}`, headers, body: lines.join('\n') }));
}
