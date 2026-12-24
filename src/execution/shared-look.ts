/**
 * One look for all who ask together. An answer always comes from a look begun after the question, those who ask while one
 * is being made share the next, and they are answered in the order they asked.
 */
export function sharedLook<T>(look: () => Promise<T>): () => Promise<T> {
  let running: Promise<T> | null = null;
  let next: Promise<T> | null = null;
  const ask = (): Promise<T> => {
    if (running) return (next ??= running.catch(() => undefined).then(() => { next = null; return ask(); }));
    return (running = look().finally(() => { running = null; }));
  };
  return ask;
}
