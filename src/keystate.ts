// What the canary remembers between runs: for every Bonsai key it has seen, the counts the oracle's keyHealth reports and,
// per (layer, tree, leaf) position, a SHA-256 of each distinct one-time signature found there. Two different one-time
// signatures at one position mean one one-time key signed twice (ZIP 274's second signer rule); a counter that isn't the
// smallest qualifying one breaks the first. Plain JSON, so it can be published and reloaded; adding a signature twice
// (a rescan) changes nothing.
import { createHash } from 'node:crypto';
import { toHex } from '../oracle/src/bytes.ts';
import { bonsaiTrace } from '../oracle/src/bonsai.ts';
import { signatureHealth } from '../oracle/src/bonsai-health.ts';
import { signatureId, type FoundSignature } from './signatures.ts';

export interface KeyState {
  signatures: number;
  invalid: number;
  nonCanonical: number;
  regularPositions: number;
  positions: Record<string, string[]>; // "layer/tree/leaf" -> sorted SHA-256 hex of each distinct one-time signature
}
export interface CanaryState { version: 1; seen: string[]; keys: Record<string, KeyState> }
export interface KeySummary {
  publicKey: string; signatures: number; invalid: number; nonCanonical: number; regularPositions: number;
  positionsSeen: number; signedTwice: Array<{ layer: number; tree: number; leaf: number; versions: number }>;
}

export const emptyState = (): CanaryState => ({ version: 1, seen: [], keys: {} });

/** Adds signatures not seen before. Returns the new state (the input is not modified) and how many were new. */
export function addSignatures(prev: CanaryState, sigs: FoundSignature[]): { state: CanaryState; added: number } {
  const state: CanaryState = structuredClone(prev);
  const seen = new Set(state.seen);
  let added = 0;
  for (const s of sigs) {
    const id = signatureId(s);
    if (seen.has(id)) continue;
    seen.add(id); state.seen.push(id); added++;
    const r = s.record;
    const pk = toHex(r.publicKey);
    const k = (state.keys[pk] ??= { signatures: 0, invalid: 0, nonCanonical: 0, regularPositions: 0, positions: {} });
    k.signatures++;
    const h = signatureHealth(r.publicKey, r.message, r.context, r.signature);
    if (!h.valid) { k.invalid++; continue; }
    if (!h.canonical) k.nonCanonical++;
    if (h.regularPosition) k.regularPositions++;
    const t = bonsaiTrace(r.publicKey, r.message, r.context, r.signature)!;
    t.layers.forEach((l, layer) => {
      const p = `${layer}/${l.tree}/${l.leaf}`;
      const digest = createHash('sha256').update(l.ots).digest('hex');
      const list = (k.positions[p] ??= []);
      if (!list.includes(digest)) { list.push(digest); list.sort(); }
    });
  }
  return { state, added };
}

/** Per-key verdicts in the oracle's keyHealth shape (without the budgets), keys in first-seen order. */
export function summarize(state: CanaryState): KeySummary[] {
  return Object.entries(state.keys).map(([publicKey, k]) => ({
    publicKey, signatures: k.signatures, invalid: k.invalid, nonCanonical: k.nonCanonical, regularPositions: k.regularPositions,
    positionsSeen: Object.keys(k.positions).length,
    signedTwice: Object.entries(k.positions)
      .filter(([, ots]) => ots.length > 1)
      .map(([p, ots]) => { const [layer, tree, leaf] = p.split('/').map(Number); return { layer, tree, leaf, versions: ots.length }; })
      .sort((a, b) => a.layer - b.layer || a.tree - b.tree || a.leaf - b.leaf),
  }));
}

/** Keys that broke a signer rule: a counter off the smallest, or a one-time key that signed twice. */
export const flagged = (state: CanaryState): KeySummary[] => summarize(state).filter((k) => k.nonCanonical > 0 || k.signedTwice.length > 0);
