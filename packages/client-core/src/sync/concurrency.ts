/**
 * Bounded-concurrency map. A vault can hold tens of thousands of files, so downloads run
 * in parallel — but with a fixed worker pool rather than `Promise.all` over everything,
 * which would open one socket per file and get us rate-limited.
 */
export async function mapWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<void>,
  options: { signal?: AbortSignal | undefined } = {},
): Promise<void> {
  let index = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
    while (index < items.length) {
      if (options.signal?.aborted) return;
      const current = index;
      index += 1;
      await mapper(items[current] as T, current);
    }
  });
  await Promise.all(workers);
}
