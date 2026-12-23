/**
 * Passkeys, the browser's half
 * ----------------------------
 * Hands what the API sends to the browser, and the browser's answer back, both
 * as the JSON that Web Authentication Level 3 (section 5.1) defines. The API
 * checks the answer; see its lib/webauthn.
 *
 * Newer browsers turn their objects into this JSON and back by themselves.
 * Older ones can't. Neither can some password managers, whose passkeys only
 * look like the browser's. So both directions also exist by hand, with the
 * parts the API sends and reads.
 *
 * An error is passed on as the browser threw it, because the pages go by its
 * name: NotAllowedError when the person said no or took too long, AbortError
 * when a second attempt ended this one. Those two aren't worth a message.
 */
import { fromBase64, toBase64 } from './bytes';

const fromBase64url = (text: string): Uint8Array<ArrayBuffer> =>
  fromBase64(
    text
      .replace(/-/g, '+')
      .replace(/_/g, '/')
      .padEnd(Math.ceil(text.length / 4) * 4, '='),
  );

const toBase64url = (bytes: ArrayBuffer): string =>
  toBase64(new Uint8Array(bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');

/** Makes a passkey on this device, or on one the person picks. */
export async function startRegistration(options: unknown): Promise<unknown> {
  const json = options as PublicKeyCredentialCreationOptionsJSON;
  const publicKey =
    PublicKeyCredential.parseCreationOptionsFromJSON?.(json) ??
    ({
      ...json,
      challenge: fromBase64url(json.challenge),
      user: { ...json.user, id: fromBase64url(json.user.id) },
      excludeCredentials: json.excludeCredentials?.map((c) => ({ ...c, id: fromBase64url(c.id) })),
    } as PublicKeyCredentialCreationOptions);
  return toJson(await navigator.credentials.create({ publicKey, signal: onlyAttempt() }));
}

/** Signs in with a passkey that this device, or another, has for this site. */
export async function startAuthentication(options: unknown): Promise<unknown> {
  const json = options as PublicKeyCredentialRequestOptionsJSON;
  const publicKey =
    PublicKeyCredential.parseRequestOptionsFromJSON?.(json) ??
    ({ ...json, challenge: fromBase64url(json.challenge) } as PublicKeyCredentialRequestOptions);
  return toJson(await navigator.credentials.get({ publicKey, signal: onlyAttempt() }));
}

let attempt: AbortController | undefined;

/** A browser refuses a second passkey dialog while one is open. So a new
    attempt ends the one before, which may be stuck out of sight. */
function onlyAttempt(): AbortSignal {
  attempt?.abort(new DOMException('Another attempt was started', 'AbortError'));
  attempt = new AbortController();
  return attempt.signal;
}

function toJson(credential: Credential | null): unknown {
  if (!credential) throw new Error('No passkey');
  const passkey = credential as PublicKeyCredential;
  try {
    const json = passkey.toJSON();
    if (typeof json.response.clientDataJSON === 'string') return json;
  } catch {
    // By hand, then.
  }
  const response = passkey.response as AuthenticatorAttestationResponse &
    AuthenticatorAssertionResponse;
  const part = (bytes: ArrayBuffer | null | undefined) => (bytes ? toBase64url(bytes) : undefined);
  return {
    id: passkey.id,
    rawId: toBase64url(passkey.rawId),
    type: passkey.type,
    response: {
      clientDataJSON: part(response.clientDataJSON),
      attestationObject: part(response.attestationObject),
      transports: response.getTransports?.(),
      authenticatorData: part(response.authenticatorData),
      signature: part(response.signature),
      userHandle: part(response.userHandle),
    },
  };
}
