/**
 * Runs `work` while no other tab of this browser is in the middle of the same.
 * Never waits long: a tab that was put to sleep may still hold its turn.
 */
export async function oneTabAtATime<T>(name: string, work: () => Promise<T>, longestWaitMs = 5_000): Promise<T> {
  // Not there on a server without HTTPS.
  if (!navigator.locks) return work();
  let started = false;
  const mine = () => {
    started = true;
    return work();
  };
  try {
    return await navigator.locks.request(name, { signal: AbortSignal.timeout(longestWaitMs) }, mine);
  } catch (err) {
    if (started) throw err;
    return work();
  }
}
