/**
 * Signing out counts in this browser at once. The server has to hear of it
 * too: until then the session lives on for a month, and its notifications
 * still come up here. So it is noted, and the server told until it has heard,
 * also after the page was closed.
 *
 * The answer takes the session's cookie away. That must never be the next
 * person's: the session is named (`endedSession` of the RestClient), and nothing
 * is asked any more once somebody signs in. A tab that slept hears of that late.
 */
const NOTE = 'zekktris.signOutOwed';
const LONGEST_WAIT_MS = 20_000;
const FIRST_PAUSE_MS = 10_000;
const LONGEST_PAUSE_MS = 5 * 60_000;

export class OwedSignOut {
  private run = new AbortController();
  /** As noted on this page: some browsers keep no notes. */
  private noted: string | null = null;

  constructor(
    private readonly tell: (signal: AbortSignal) => Promise<unknown>,
    private readonly storage: {
      get(key: string): string | null;
      set(key: string, value: string): void;
      remove(key: string): void;
    },
    /** Until the line may be back, `ms` at the most. */
    private readonly pause: (ms: number, stopped: AbortSignal) => Promise<void> = untilOnline,
  ) {}

  note(session: string): void {
    this.noted = session;
    this.storage.set(NOTE, session);
  }

  /** The id of the session whose end the server may not have heard of. */
  session(): string | null {
    return this.noted ?? this.storage.get(NOTE);
  }

  /** Somebody signed in: the server has ended the session before that. */
  settled(): void {
    this.stop();
    this.noted = null;
    this.storage.remove(NOTE);
  }

  /** Another tab may have noted the next one by now. */
  private heard(session: string): void {
    if (this.noted === session) this.noted = null;
    if (this.storage.get(NOTE) === session) this.storage.remove(NOTE);
  }

  stop(): void {
    this.run.abort();
  }

  /** Tells the server what is noted until it has heard. `another` tab is at it
      already, but may be closed before it is done. */
  async keepTelling(another = false): Promise<void> {
    this.stop();
    const { signal: stopped } = (this.run = new AbortController());
    if (another) await this.pause(FIRST_PAUSE_MS, stopped);
    for (let ms = FIRST_PAUSE_MS; !stopped.aborted; ms = Math.min(ms * 2, LONGEST_PAUSE_MS)) {
      const session = this.session();
      if (session === null) return;
      if (await this.told(stopped)) this.heard(session);
      else await this.pause(ms, stopped);
    }
  }

  private async told(stopped: AbortSignal): Promise<boolean> {
    const request = new AbortController();
    const end = () => request.abort();
    const limit = setTimeout(end, LONGEST_WAIT_MS);
    stopped.addEventListener('abort', end);
    try {
      await this.tell(request.signal);
      return true;
    } catch {
      return false;
    } finally {
      clearTimeout(limit);
      stopped.removeEventListener('abort', end);
    }
  }
}

function untilOnline(ms: number, stopped: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const on = () => {
      clearTimeout(timer);
      window.removeEventListener('online', on);
      stopped.removeEventListener('abort', on);
      resolve();
    };
    const timer = setTimeout(on, stopped.aborted ? 0 : ms);
    window.addEventListener('online', on);
    stopped.addEventListener('abort', on);
  });
}
