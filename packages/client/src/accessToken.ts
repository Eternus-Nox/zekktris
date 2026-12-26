interface Claims {
  sub?: unknown;
  sid?: unknown;
  exp?: unknown;
}

function claims(token: string | null): Claims | null {
  try {
    return JSON.parse(atob(token!.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/'))) as Claims;
  } catch {
    return null; // the server will say
  }
}

/** Whether an access token has run out, or is about to, by this device's clock. */
export function hasRunOut(token: string | null): boolean {
  const exp = claims(token)?.exp;
  return typeof exp === 'number' && exp * 1000 < Date.now() + 10_000;
}

/** Two tokens of the same account? */
export function samePerson(one: string | null, other: string | null): boolean {
  return claims(one)?.sub === claims(other)?.sub;
}

/** The id of the session an access token belongs to; all that renew it have the same. */
export function sessionOf(token: string | null): string | null {
  const sid = claims(token)?.sid;
  return typeof sid === 'string' ? sid : null;
}
