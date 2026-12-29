// setTimeout holds at most 2^31-1 ms (about 24.8 days); a longer delay fires at once. Wait in steps instead.
const MAX = 2 ** 31 - 1;

export function stopAfter(ms: number, fn: () => void): void {
  const end = Date.now() + ms;
  const step = () => {
    const left = end - Date.now();
    if (left <= 0) fn();
    else setTimeout(step, Math.min(left, MAX));
  };
  setTimeout(step, Math.min(Math.max(ms, 0), MAX));
}
