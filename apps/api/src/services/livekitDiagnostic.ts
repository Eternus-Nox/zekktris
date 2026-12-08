/**
 * LiveKit / voice diagnostic
 * --------------------------
 * Self-host's #1 gotcha is a misconfigured LiveKit SFU — wrong host/port,
 * unreachable signaling, or mismatched keys — and the symptom (calls that
 * never connect) is opaque. This runs an end-to-end check of the instance's
 * LiveKit config and reports a clear pass/fail per step with the specific
 * problem, so an operator can fix "voice doesn't work" without reading logs.
 *
 * Steps:
 *   1. credentials present (else: presence-only voice, which is a valid mode)
 *   2. browser signaling URL resolvable (what clients connect to)
 *   3. server can mint a join token (verifies the secret is usable)
 *   4. server can REACH LiveKit signaling + auth (RoomServiceClient.listRooms)
 *
 * NOTE on scope: step 4 proves the api→SFU control-plane path. It does NOT
 * prove that browser↔SFU **media** (UDP 7882) works — that depends on the
 * client's network and can't be tested server-side. The result says so.
 *
 * Never returns secrets — only config URLs (host:port, not credentials) and
 * high-level, classified error messages.
 */

import { AccessToken, RoomServiceClient, TwirpError } from 'livekit-server-sdk';
import { env } from '../env';
import { browserLivekitWsUrl } from './voice';

export type CheckStatus = 'pass' | 'fail' | 'warn' | 'skip';

export interface LivekitCheck {
  id: string;
  label: string;
  status: CheckStatus;
  detail: string;
}

export interface LivekitDiagnostic {
  /** Whether LiveKit credentials are configured at all. */
  configured: boolean;
  /**
   * True iff every check that CAN run server-side passed (config, token
   * minting, api→SFU control plane). Deliberately NOT "voice works
   * end-to-end": browser↔SFU media (UDP 7882 / TCP 7881 + a routable
   * advertised IP) is untestable from the server and is the most common
   * real-world failure — the always-present `media_path` warn step keeps
   * that visible so a green control plane can't masquerade as working
   * audio.
   */
  ok: boolean;
  /** Browser-facing signaling URL (clients connect here). Config, not secret. */
  wsUrl: string | null;
  /** Server-facing admin/signaling URL the API uses, redacted of any userinfo
   *  and query string (see redactUrl). Config, not secret. */
  httpUrl: string | null;
  checks: LivekitCheck[];
  generatedAt: string;
}

/** Server-side admin/signaling URL. Mirrors the resolution voice.ts uses for
 *  RoomServiceClient: explicit LIVEKIT_HTTP_URL, else derive from the ws URL.
 *  Exported because the live voice monitor (livekitLive.ts) must resolve the
 *  SFU exactly the same way — two copies of this would drift the day someone
 *  changes the fallback. */
export function resolveHttpUrl(): string | null {
  if (env.LIVEKIT_HTTP_URL) return env.LIVEKIT_HTTP_URL;
  if (env.LIVEKIT_WS_URL) {
    return env.LIVEKIT_WS_URL.replace(/^wss?:/i, (m) =>
      m.toLowerCase() === 'wss:' ? 'https:' : 'http:',
    );
  }
  return null;
}

/**
 * Wall-clock guard around a promise. `ms` is MILLISECONDS — deliberately not
 * the same unit as the SDK's own `ClientOptions.requestTimeout`, which is in
 * SECONDS. Callers that mix the two get an 83-minute "timeout"; see the note
 * at the RoomServiceClient construction in livekitLive.ts.
 *
 * Note this only stops us WAITING — the underlying request keeps running. It's
 * the outer belt to the SDK's abort-backed braces.
 *
 * The timer is cleared whichever side wins, so a fast call leaves nothing
 * behind. That matters now that the live voice monitor calls this up to 41
 * times per snapshot (1 listRooms + ROOM_CAP listParticipants) on a 10s poll:
 * without the clear, every one of those held a pending timer — and the event
 * loop alive — for its full timeout after the work had already finished.
 */
export function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  // race() attaches handlers to BOTH inputs, so the loser settling later is
  // still consumed — no unhandled rejection either way. finally() passes the
  // winning value or error straight through, so the signature and the
  // behaviour every caller sees are unchanged.
  return Promise.race([p, guard]).finally(() => clearTimeout(timer));
}

/**
 * Strip credentials and query from a config URL before it is ever rendered or
 * interpolated into an error string. `https://key:secret@host:7880/?x=1`
 * becomes `https://host:7880`.
 *
 * LIVEKIT_HTTP_URL may legally carry userinfo, and both this diagnostic and
 * the live monitor put the URL in front of an admin (and into `classifyError`
 * text). Only the RoomServiceClient constructor should ever see the raw value.
 * Unparseable input emits nothing rather than falling back to the raw string —
 * failing closed is the whole point.
 */
export function redactUrl(u: string | null): string | null {
  if (!u) return null;
  try {
    const p = new URL(u);
    p.username = '';
    p.password = '';
    p.search = '';
    p.hash = '';
    return p.toString().replace(/\/$/, '');
  } catch {
    return null;
  }
}

// ── Classifying a failed SFU call ────────────────────────────────────────────
//
// ONE classification, read two ways: as operator prose (classifyError — the
// admin panel's diagnostic and live monitor) and as a short machine code
// (classifyErrorCode — scripts/voice-health.ts, which ops/livekit-guard.sh
// acts on). Two separately maintained sets of sniffing rules would drift, and
// the drift is not cosmetic: the guard may restart LiveKit over 'refused' or
// 'timeout' and never does over 'auth', so the panel saying one thing while
// the guard was told another would make a restart nobody can explain.

/**
 * What the LiveKit guard (ops/livekit-guard.sh) is told about a failed
 * control-plane call, via scripts/voice-health.ts. A fixed set, because a
 * shell script matches on these exact words:
 *   auth     the SFU answered 401/403: the api's key/secret aren't the SFU's.
 *            Never earns a restart — `docker restart` keeps the old env; the
 *            fix is `docker compose up -d livekit api`.
 *   refused  nothing listening where the api looks for the SFU.
 *   timeout  no answer in time.
 *   http5xx  the SFU (or a proxy in front of it) answered with a server error.
 *   error    anything else: DNS, TLS, a 404 from the wrong host/port, a reset.
 *            None of those is fixed by restarting the SFU.
 */
export type SfuErrorCode = 'auth' | 'refused' | 'timeout' | 'http5xx' | 'error';

type SfuFailure =
  | { kind: 'auth'; status: number | null }
  | { kind: 'not-found' }
  | { kind: 'http'; status: number }
  | { kind: 'refused' }
  | { kind: 'dns' }
  | { kind: 'timeout' }
  | { kind: 'tls' }
  | { kind: 'other' };

/**
 * The names, codes and messages of an error and of whatever caused it.
 *
 * The SDK's transport is global fetch, and fetch reports every network
 * failure as the same `TypeError: fetch failed`: the useful part — ECONNREFUSED,
 * ENOTFOUND, ECONNRESET — sits on `err.cause`, sometimes as an AggregateError
 * (one attempt per address `localhost` resolves to) whose own message is empty.
 * Reading only the top-level error, as this classifier once did, files a
 * refused connection under "could not reach LiveKit: fetch failed". Bounded,
 * so a cyclic `cause` can't loop.
 */
function errorFacts(err: unknown): { names: Set<string>; codes: Set<string>; text: string } {
  const names = new Set<string>();
  const codes = new Set<string>();
  const parts: string[] = [];
  const queue: unknown[] = [err];
  for (let seen = 0; queue.length > 0 && seen < 8; seen++) {
    const e = queue.shift();
    if (e === null || e === undefined) continue;
    if (typeof e !== 'object') {
      parts.push(String(e));
      continue;
    }
    const o = e as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown; errors?: unknown };
    if (typeof o.name === 'string') names.add(o.name);
    // A DOMException's `code` is a legacy number (TimeoutError is 23); only a
    // string code is an errno-style name worth matching.
    if (typeof o.code === 'string') codes.add(o.code.toUpperCase());
    if (typeof o.message === 'string' && o.message) parts.push(o.message);
    if (o.cause !== undefined) queue.push(o.cause);
    if (Array.isArray(o.errors)) queue.push(...o.errors.slice(0, 4));
  }
  return { names, codes, text: [...codes, ...parts].join(' ').toLowerCase() };
}

function classifySfuFailure(err: unknown): SfuFailure {
  // When the SFU (or a proxy in front of it) actually answered, its HTTP status
  // is the whole story. The message is not consulted: the substring rules
  // below used to read "invalid room name" as a credentials problem.
  if (err instanceof TwirpError) {
    if (err.status === 401 || err.status === 403) return { kind: 'auth', status: err.status };
    if (err.status === 404) return { kind: 'not-found' };
    return { kind: 'http', status: err.status };
  }
  const { names, codes, text } = errorFacts(err);
  const has = (...cs: string[]) => cs.some((c) => codes.has(c));
  if (has('ECONNREFUSED') || text.includes('econnrefused')) return { kind: 'refused' };
  if (has('ENOTFOUND', 'EAI_AGAIN') || text.includes('enotfound') || text.includes('eai_again')) {
    return { kind: 'dns' };
  }
  // The SDK's own requestTimeout aborts the fetch with a TimeoutError (some
  // fetch versions say AbortError; the only abort signal these calls carry is
  // that timeout). withTimeout's guard says "timed out after".
  if (
    names.has('TimeoutError') ||
    names.has('AbortError') ||
    has('ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT') ||
    text.includes('timed out') ||
    text.includes('etimedout')
  ) {
    return { kind: 'timeout' };
  }
  // Before the credentials sniff: Node's TLS codes include words like
  // ERR_TLS_CERT_ALTNAME_INVALID.
  if (
    [...codes].some((c) => c.startsWith('ERR_TLS') || c.startsWith('ERR_SSL') || c.includes('CERT')) ||
    text.includes('certificate') ||
    text.includes('self-signed') ||
    text.includes('self signed') ||
    text.includes('ssl')
  ) {
    return { kind: 'tls' };
  }
  // A transport error (the SFU never answered) that still reads like a
  // credentials problem. "invalid" is deliberately not one of the words any
  // more: the SFU's own answers are TwirpErrors, judged by status above, so a
  // transport error saying "invalid" is about our side — "Invalid URL" from a
  // malformed LIVEKIT_HTTP_URL — and calling that a key mismatch sends the
  // operator to the wrong setting.
  // \b401\b, not includes('401'): the cause messages read here carry
  // addresses, and a port like :4010 is not an HTTP status.
  if (/\b401\b/.test(text) || text.includes('unauthorized') || text.includes('permission')) {
    return { kind: 'auth', status: null };
  }
  return { kind: 'other' };
}

/**
 * Remove `user:password@` from every URL in a message before it is shown.
 * fetch refuses a URL with credentials and quotes it IN FULL in the error
 * ("Request cannot be constructed from a URL that includes credentials:
 * https://key:secret@host/…"), so redacting the configured URL (redactUrl) is
 * not enough on its own: the raw message the fallbacks below include would
 * echo the secret straight back into the admin panel.
 */
function scrubSecrets(text: string): string {
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]*@/gi, '$1');
}

/** The message worth showing for an error, with its cause when the top level
 *  is fetch's uninformative "fetch failed". */
function errorText(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  const cause = err instanceof Error ? (err as { cause?: unknown }).cause : undefined;
  const causeMsg = cause instanceof Error && cause.message && cause.message !== msg ? cause.message : '';
  return scrubSecrets(causeMsg ? `${msg} (${causeMsg})` : msg);
}

/** The guard's machine code for a failed SFU call. See SfuErrorCode. */
export function classifyErrorCode(err: unknown): SfuErrorCode {
  const f = classifySfuFailure(err);
  switch (f.kind) {
    case 'auth':
      return 'auth';
    case 'refused':
      return 'refused';
    case 'timeout':
      return 'timeout';
    case 'http':
      return f.status >= 500 ? 'http5xx' : 'error';
    default:
      return 'error';
  }
}

/** Map a raw RoomServiceClient error into clear operator guidance — without
 *  leaking secrets (the URL is config and must already be redacted by the
 *  caller; the message is classified, and any raw text it includes has URL
 *  credentials scrubbed). Same classification as classifyErrorCode. */
export function classifyError(err: unknown, httpUrl: string): string {
  const f = classifySfuFailure(err);
  switch (f.kind) {
    case 'auth':
      return f.status !== null
        ? `LiveKit rejected the credentials (HTTP ${f.status}) — LIVEKIT_API_KEY / LIVEKIT_API_SECRET don't match the SFU's keys.`
        : `LiveKit rejected the credentials — LIVEKIT_API_KEY / LIVEKIT_API_SECRET don't match the SFU's keys.`;
    case 'not-found':
      return `LiveKit returned 404 for the control API at ${httpUrl} — that host/port isn't serving the Twirp admin API. Point LIVEKIT_HTTP_URL at the SFU's HTTP port (no path).`;
    case 'http':
      return `LiveKit returned HTTP ${f.status} from ${httpUrl}: ${errorText(err).slice(0, 160)}`;
    case 'refused':
      return `Connection refused at ${httpUrl} — the SFU isn't listening there. Check it's running and that LIVEKIT_HTTP_URL host/port are correct.`;
    case 'dns':
      return `Hostname in ${httpUrl} does not resolve. Fix LIVEKIT_HTTP_URL (in Docker the api reaches the bundled SFU at host.docker.internal:7880).`;
    case 'timeout':
      return `Timed out reaching ${httpUrl}. The host/port may be wrong or a firewall is blocking the control connection.`;
    case 'tls':
      return `TLS error reaching ${httpUrl}. Use a valid cert, or point LIVEKIT_HTTP_URL at the plain-HTTP control port.`;
    default:
      // Generic fallback: a trimmed message, URL credentials scrubbed.
      return `Could not reach LiveKit at ${httpUrl}: ${errorText(err).slice(0, 200)}`;
  }
}

export async function diagnoseLivekit(): Promise<LivekitDiagnostic> {
  const checks: LivekitCheck[] = [];
  const apiKey = env.LIVEKIT_API_KEY;
  const apiSecret = env.LIVEKIT_API_SECRET;
  const wsUrl = browserLivekitWsUrl();
  const httpUrl = resolveHttpUrl();
  // Everything that leaves this function — the DTO field and every error
  // string below — uses the redacted form; only the RoomServiceClient
  // constructor sees `httpUrl` itself. An operator who embedded credentials in
  // LIVEKIT_HTTP_URL used to have them echoed straight back into the admin
  // panel by classifyError().
  const safeUrl = redactUrl(httpUrl);
  const errUrl = safeUrl ?? 'the configured LiveKit URL';
  const now = () => new Date().toISOString();

  // 1. Credentials present.
  const haveKeys = !!apiKey && !!apiSecret;
  checks.push({
    id: 'credentials',
    label: 'API key & secret configured',
    status: haveKeys ? 'pass' : 'warn',
    detail: haveKeys
      ? 'LIVEKIT_API_KEY and LIVEKIT_API_SECRET are set.'
      : 'Not set — voice runs in presence-only mode (you can see who is in a channel, but there is no audio/video). Set LIVEKIT_API_KEY / LIVEKIT_API_SECRET to enable calls.',
  });
  if (!haveKeys) {
    return { configured: false, ok: false, wsUrl, httpUrl: safeUrl, checks, generatedAt: now() };
  }

  // 2. Browser signaling URL resolvable.
  checks.push({
    id: 'ws_url',
    label: 'Browser signaling URL',
    status: wsUrl ? 'pass' : 'fail',
    detail: wsUrl
      ? `Clients connect to ${wsUrl}.`
      : 'Could not derive a client WebSocket URL — set LIVEKIT_WS_URL, or PUBLIC_URL (so the bundled SFU is reached at /livekit).',
  });

  // 3. Token minting (verifies the secret can sign join grants).
  let tokenOk = false;
  let tokenDetail = '';
  try {
    const at = new AccessToken(apiKey!, apiSecret!, { identity: 'zk-diagnostic', ttl: '1m' });
    at.addGrant({ roomJoin: true, room: 'zk-diagnostic' });
    const jwt = await at.toJwt();
    tokenOk = typeof jwt === 'string' && jwt.length > 0;
    tokenDetail = tokenOk ? 'Signed a join token successfully.' : 'Token minting returned an empty token.';
  } catch (e) {
    tokenDetail = `Failed to sign a token: ${e instanceof Error ? e.message.slice(0, 160) : String(e)}`;
  }
  checks.push({ id: 'token', label: 'Mint join token', status: tokenOk ? 'pass' : 'fail', detail: tokenDetail });

  // 4. Reach LiveKit signaling + auth (control-plane). This is the check that
  //    catches the #1 gotcha: api can't reach the SFU, or keys are wrong.
  let serverStatus: CheckStatus = 'fail';
  let serverDetail = '';
  if (!httpUrl) {
    serverDetail = 'No server URL — set LIVEKIT_HTTP_URL (or LIVEKIT_WS_URL) so the API can reach the SFU control API.';
  } else {
    try {
      const svc = new RoomServiceClient(httpUrl, apiKey!, apiSecret!);
      const rooms = await withTimeout(svc.listRooms(), 5000, 'LiveKit listRooms');
      serverStatus = 'pass';
      serverDetail = `Reached LiveKit at ${errUrl}; credentials accepted (${rooms.length} active room${rooms.length === 1 ? '' : 's'}). Note: this verifies api→SFU signaling; browser↔SFU media still needs UDP 7882 reachable from clients.`;
    } catch (e) {
      serverDetail = classifyError(e, errUrl);
    }
  }
  checks.push({ id: 'server', label: 'Reach LiveKit signaling + auth', status: serverStatus, detail: serverDetail });

  // 5. Media reachability — always-present and always 'warn', because the
  //    server CANNOT test it: WebRTC media flows browser↔SFU directly and
  //    its reachability depends on each client's network. This is the #1
  //    real-world voice failure ("connects but no audio" / endless
  //    reconnect), so the diagnostic must surface it explicitly instead of
  //    letting four green control-plane checks imply calls will work.
  checks.push({
    id: 'media_path',
    label: 'Media ports (cannot be tested server-side)',
    status: 'warn',
    detail:
      'Verify manually: UDP 7882 (media) and TCP 7881 (fallback) must be reachable from clients — open them in the host firewall and, behind NAT, forward both on the router. If remote users see "negotiation timed out" or connect with no audio, the SFU is likely advertising an unroutable/private IP: either let it STUN-discover the public IP (LIVEKIT_USE_EXTERNAL_IP=true, the default) or pin one via LIVEKIT_HOST with LIVEKIT_USE_EXTERNAL_IP=false. A quick end-to-end test is joining a voice channel from a phone on cellular (off the LAN).',
  });

  // 'warn' steps don't fail the diagnostic — they flag what couldn't be
  // verified. Only a hard 'fail' (bad config/creds/unreachable SFU) does.
  const ok = checks.every((c) => c.status !== 'fail');
  return { configured: true, ok, wsUrl, httpUrl: safeUrl, checks, generatedAt: now() };
}
