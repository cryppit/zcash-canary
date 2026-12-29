// Webhooks for SELF-HOSTED copies only (the hosted service accepts no URLs). Defences from the OWASP SSRF cheat sheet and
// Stripe's webhook practice: https only, a host allowlist, every resolved address checked (no private, loopback,
// link-local, CGNAT, metadata, IPv4-mapped or NAT64 ranges), connect only to a checked address, no redirects, a short
// timeout, only the status code is read, and the body is signed with a timestamp.
import { createHmac } from 'node:crypto';
import { isIP } from 'node:net';

function v4Reserved(ip: string): boolean {
  const [a, b] = ip.split('.').map(Number);
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
    || (a === 100 && b >= 64 && b <= 127) || a >= 224;
}
function v6Reserved(ip: string): boolean {
  const s = ip.toLowerCase();
  if (s === '::' || s === '::1') return true;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (mapped) return v4Reserved(mapped[1]);
  return /^f[cd]/.test(s) || /^fe[89ab]/.test(s) || s.startsWith('64:ff9b:') || s.startsWith('ff');
}

/** null if the target may be called; otherwise why not. `resolved` = every address the host name resolved to. */
export function checkTarget(url: string, resolved: string[], allowHosts: string[]): string | null {
  let u: URL; try { u = new URL(url); } catch { return 'not a URL'; }
  if (u.protocol !== 'https:') return 'webhooks must use https';
  if (!allowHosts.includes(u.hostname)) return `host ${u.hostname} is not on the allowlist`;
  if (!resolved.length) return 'host did not resolve';
  for (const ip of resolved) {
    const v = isIP(ip);
    if (!v) return `not an IP: ${ip}`;
    if (v === 4 ? v4Reserved(ip) : v6Reserved(ip)) return `resolves to a private or reserved address (${ip})`;
  }
  return null;
}

/** Stripe-style signature header value: t=<unix seconds>,v1=<HMAC-SHA256 of "<t>.<body>">. */
export function signBody(body: string, secret: string, unixSeconds: number): string {
  return `t=${unixSeconds},v1=${createHmac('sha256', secret).update(`${unixSeconds}.${body}`).digest('hex')}`;
}
