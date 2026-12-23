/** How long a scenario waits for something that should happen right away. */
export const PATIENCE_MS = 5_000;

/** Not getting what one waited for is a failed expectation, not a broken rig:
 *  itFailsOnNode goes by the name. Made before the wait, it points to the line
 *  of the scenario. */
export class GaveUp extends Error {
  override readonly name = 'AssertionError';

  constructor(private readonly what: string) {
    super(what);
    const lines = this.stack?.split('\n').filter((line) => !line.includes('/conformance/rig/'));
    this.stack = lines?.join('\n');
  }

  because(why: string): this {
    this.message = `gave up on ${this.what} ${why}`;
    return this;
  }
}

type Found<T> = Exclude<Awaited<T>, null | undefined | false | 0 | ''>;

/** Asks again and again until `probe` finds something, and returns that. For
 *  what the database, Redis or a log shows; clients have their own waits. */
export async function eventually<T>(
  what: string,
  probe: () => T,
  ms = PATIENCE_MS,
): Promise<Found<T>> {
  const failure = new GaveUp(what);
  const deadline = Date.now() + ms;
  for (;;) {
    const found = await probe();
    if (found) return found as Found<T>;
    if (Date.now() > deadline) throw failure.because(`after ${ms} ms`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
