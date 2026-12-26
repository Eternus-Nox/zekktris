import { sessionOf } from '@zekktris/client';

const KEY = 'zekktris.drafts.over-reload';
const TOKEN_KEY = 'zekktris.accessToken';

const session = () => sessionOf(localStorage.getItem(TOKEN_KEY));

function kept(): [string, string][] {
  try {
    const saved = JSON.parse(sessionStorage.getItem(KEY) ?? 'null') as {
      session: string;
      drafts: [string, string][];
    } | null;
    sessionStorage.removeItem(KEY);
    return saved && saved.session === session() ? saved.drafts : [];
  } catch {
    return [];
  }
}

// What is typed and not sent, by channel, so that it is there again after a
// look at another one. It goes with the page.
const drafts = new Map<string, string>(kept());

export function readDraft(channelId: string): string {
  return drafts.get(channelId) ?? '';
}

export function writeDraft(channelId: string, value: string): void {
  if (value.length === 0) drafts.delete(channelId);
  else drafts.set(channelId, value);
}

export function clearDraft(channelId: string): void {
  drafts.delete(channelId);
}

/** For a reload that a new version asks for: what is typed stays. */
export function reloadWithDrafts(): void {
  try {
    const whose = session();
    if (whose && drafts.size > 0) sessionStorage.setItem(KEY, JSON.stringify({ session: whose, drafts: [...drafts] }));
  } catch {
    // Then it goes, as with any reload.
  }
  window.location.reload();
}
