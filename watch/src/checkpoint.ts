// Lossless text form for the watcher's saved state: JSON with tagged Maps, Sets and bigints. Deterministic (Map and Set
// keep insertion order), so the same state always gives the same bytes.
type Tagged = { $t: 'm' | 's' | 'b'; v: unknown };
const isTagged = (x: unknown): x is Tagged =>
  !!x && typeof x === 'object' && !Array.isArray(x) && Object.keys(x).length === 2 && '$t' in x && 'v' in x;

export function encode(value: unknown): string {
  return JSON.stringify(value, (_k, x: unknown) => {
    if (typeof x === 'bigint') return { $t: 'b', v: x.toString() };
    if (x instanceof Map) return { $t: 'm', v: [...x] };
    if (x instanceof Set) return { $t: 's', v: [...x] };
    return x;
  });
}

export function decode(text: string): unknown {
  return JSON.parse(text, (_k, x: unknown) => {
    if (!isTagged(x)) return x;
    if (x.$t === 'b') return BigInt(x.v as string);
    if (x.$t === 'm') return new Map(x.v as Array<[unknown, unknown]>);
    return new Set(x.v as unknown[]);
  });
}
