// The watch list from the label table (labels/labels.json): addresses only. Each address is its own unit and carries no
// owner name or exchange flag (forum t/60424 post 17: let the reader work out who owns it; exchanges rotate keys anyway).
// The table is still where the addresses and their balances come from.
import type { Watch } from './engine.ts';

export interface LabelTable { addresses: Array<{ address: string }> }

export function watchList(labels: LabelTable): Watch[] {
  return labels.addresses.map((a) => ({ address: a.address, cluster: a.address }));
}
