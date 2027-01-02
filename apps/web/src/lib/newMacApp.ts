/**
 * The Mac app that is built with Electron can't replace itself. Whoever has it reads where the new one is, as soon as
 * this server has that one, and once a week at most.
 */
const PLACE = '/desktop/updates/';
const LATER = 'zekktris.newMacApp.later';
const WEEK = 7 * 24 * 60 * 60 * 1000;

export const isOldMacApp = (userAgent: string): boolean => userAgent.includes('Electron/') && userAgent.includes('Macintosh');

/** `feed`: the file by which the new apps learn of their next version (desktop-native/README.md). null: nothing for a Mac. */
export function macDownload(feed: { text?: string }): string | null {
  const { version, share, mac } = JSON.parse(feed.text ?? '{}');
  // The file's name is the same for every version, so a copy of the last one may still be on the way.
  return mac && share > 0 ? `${PLACE}Zekktris.dmg?version=${encodeURIComponent(version)}` : null;
}

export async function findNewMacApp(): Promise<string | null> {
  try {
    if (!isOldMacApp(navigator.userAgent) || Date.now() < Number(localStorage.getItem(LATER))) return null;
    const answer = await fetch(`${PLACE}desktop.json`, { cache: 'no-store' });
    return answer.ok ? macDownload(await answer.json()) : null;
  } catch {
    // No network, or a server that has no such file and answers with its page.
    return null;
  }
}

export function askInAWeek(): void {
  try {
    localStorage.setItem(LATER, String(Date.now() + WEEK));
  } catch {
    // Then it asks at the next start.
  }
}
