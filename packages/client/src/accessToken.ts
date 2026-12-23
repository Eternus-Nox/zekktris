/** Whether an access token has run out, or is about to, by this device's clock. */
export function hasRunOut(token: string | null): boolean {
  try {
    const claims = JSON.parse(atob(token!.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/'))) as { exp?: unknown };
    return typeof claims.exp === 'number' && claims.exp * 1000 < Date.now() + 10_000;
  } catch {
    return false; // the server will say
  }
}
