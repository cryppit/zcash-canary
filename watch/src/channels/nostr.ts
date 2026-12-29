// Signed public alerts on Nostr (NIP-01 kind 1). The signature lets anyone check an alert came from the watcher's key.
// No key is created here: the caller passes it (a real key is the operator's to create and hold).
import { createHash } from 'node:crypto';
import { schnorr } from '@noble/curves/secp256k1';

export interface NostrEvent { id: string; pubkey: string; created_at: number; kind: 1; tags: string[][]; content: string; sig: string }
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const eventId = (pubkey: string, created_at: number, tags: string[][], content: string) =>
  createHash('sha256').update(JSON.stringify([0, pubkey, created_at, 1, tags, content])).digest('hex');

export function nostrEvent(content: string, tags: string[][], createdAt: number, secretKey: Uint8Array): NostrEvent {
  const pubkey = hex(schnorr.getPublicKey(secretKey));
  const id = eventId(pubkey, createdAt, tags, content);
  return { id, pubkey, created_at: createdAt, kind: 1, tags, content, sig: hex(schnorr.sign(id, secretKey)) };
}

export function verifyNostr(e: NostrEvent): boolean {
  if (eventId(e.pubkey, e.created_at, e.tags, e.content) !== e.id) return false;
  try { return schnorr.verify(e.sig, e.id, e.pubkey); } catch { return false; }
}
