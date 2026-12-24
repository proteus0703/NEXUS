/**
 * Work done in steps (NEXUS-08): a generator that yields now and then. Taken in one go it is an ordinary function; taken in
 * slices it gives the event loop its turn in between, so that NEXUS goes on answering, the emergency halt above all.
 */
export type Steps<T> = Generator<void, T, void>;

/** How long the work goes on before the event loop is given a turn. */
const SLICE_MS = 20;

export function inOneGo<T>(steps: Steps<T>): T {
  let next = steps.next();
  while (!next.done) next = steps.next();
  return next.value;
}

export async function inSlices<T>(steps: Steps<T>): Promise<T> {
  let since = performance.now();
  let next = steps.next();
  while (!next.done) {
    if (performance.now() - since >= SLICE_MS) {
      await new Promise((resolve) => { setImmediate(resolve); });
      since = performance.now();
    }
    next = steps.next();
  }
  return next.value;
}
