const tails = new Map<string, Promise<void>>();
export async function withBrowserFallbackSlot<T>(key: string, signal: AbortSignal | undefined, operation: () => Promise<T>): Promise<T> {
  const previous = tails.get(key) || Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => { release = resolve; });
  tails.set(key, current);
  try {
    await previous;
    signal?.throwIfAborted();
    return await operation();
  } finally {
    release();
    if (tails.get(key) === current) tails.delete(key);
  }
}
