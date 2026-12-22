/**
 * Saving a setting that is always sent whole (the order of the servers, the
 * folders), one request at a time.
 *
 * Two requests under way at once can reach the server in either order, and the
 * older one would be what it keeps. So the newest value waits for the request
 * before it, and whatever it replaces is never sent.
 */
export class LatestSave<T> {
  private saving = false;
  private waiting: { value: T } | null = null;

  constructor(
    private readonly save: (value: T) => Promise<T>,
    /** Everything is saved. The value as the server has it now. */
    private readonly onSaved: (value: T) => void,
    /** The newest value wasn't saved. */
    private readonly onFailed: (error: unknown) => void,
  ) {}

  /** What the server says meanwhile is older than what is on screen. */
  get busy(): boolean {
    return this.saving;
  }

  push(value: T): void {
    this.waiting = { value };
    if (!this.saving) void this.run();
  }

  private async run(): Promise<void> {
    this.saving = true;
    let outcome: { saved: T } | { error: unknown } | null = null;
    while (this.waiting) {
      const { value } = this.waiting;
      this.waiting = null;
      outcome = await this.save(value).then(
        (saved) => ({ saved }),
        (error: unknown) => ({ error }),
      );
    }
    this.saving = false;
    if (outcome && 'saved' in outcome) this.onSaved(outcome.saved);
    else if (outcome) this.onFailed(outcome.error);
  }
}
