import { useEffect, useRef, useState } from 'react';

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
    /** What the account has, for all we know. */
    private readonly ofAccount: () => T,
    /** Nothing waits any more. The value as the account has it now. */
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
    const ours = [this.ofAccount()];
    let failed: { error: unknown } | null = null;
    while (this.waiting) {
      const { value } = this.waiting;
      this.waiting = null;
      failed = null;
      try {
        ours.push(await this.save(value));
      } catch (error) {
        failed = { error };
      }
    }
    this.saving = false;
    // Another device changed it meanwhile: the account's is the last word.
    const now = this.ofAccount();
    const news = !ours.some((one) => JSON.stringify(one) === JSON.stringify(now));
    if (ours.length > 1) this.onSaved(news ? now : ours.at(-1)!);
    if (failed) this.onFailed(failed.error);
  }
}

/**
 * A setting of the account that one can change here: seen at once, then saved.
 * If it can't be saved, it is again what the account has.
 */
export function useLatestSave<T>(
  ofAccount: T,
  save: (value: T) => Promise<T>,
  /** Has to put it into the account that `ofAccount` comes from. */
  onSaved: (value: T) => void,
  onFailed: (error: unknown) => void,
): [T, (value: T) => void] {
  const [value, setValue] = useState(ofAccount);
  const now = useRef({ ofAccount, save, onSaved, onFailed });
  now.current = { ofAccount, save, onSaved, onFailed };
  const [saver] = useState(
    () =>
      new LatestSave<T>(
        (next) => now.current.save(next),
        () => now.current.ofAccount,
        (saved) => {
          setValue(saved);
          now.current.onSaved(saved);
        },
        (error) => {
          setValue(now.current.ofAccount);
          now.current.onFailed(error);
        },
      ),
  );
  useEffect(() => {
    if (!saver.busy) setValue(ofAccount);
  }, [ofAccount, saver]);
  const change = (next: T) => {
    setValue(next);
    saver.push(next);
  };
  return [value, change];
}
