/**
 * Email-verification gate + landing page.
 *
 * - VerifyEmailGate: a full-screen block shown by the Shell when the
 *   deployment requires email verification and the signed-in account
 *   hasn't verified yet. Offers resend, recheck, and sign-out.
 * - VerifyEmailPage: the /verify-email route the emailed link points at.
 *   Reads ?token (and takes it off the address bar, see lib/urlToken),
 *   confirms it from the account's own session, then sends the user into
 *   the app. Signed out, it sends them to sign in and back first.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate, Link } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { ApiError } from '@zekktris/client';
import { tokenRejected, useOneTimeUrlToken } from '../lib/urlToken';

export function VerifyEmailGate() {
  const { user, rest, logout, updateUser } = useAuth();
  const [sending, setSending] = useState(false);
  const [checking, setChecking] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  // "Wrong email?" inline correction — the escape hatch for a typo at signup,
  // which would otherwise strand the account behind this gate forever. It
  // asks for the password (and the 2FA code, once the server says one is
  // needed): the address is how the account is recovered, so a session
  // alone mustn't be enough to move it.
  const [editing, setEditing] = useState(false);
  const [newEmail, setNewEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [needsCode, setNeedsCode] = useState(false);
  const [savingEmail, setSavingEmail] = useState(false);

  function closeEditor() {
    setEditing(false);
    setNewEmail('');
    setPassword('');
    setCode('');
    setNeedsCode(false);
  }

  const canSaveEmail =
    !savingEmail && newEmail.trim() !== '' && password !== '' && (!needsCode || code.trim() !== '');

  async function saveEmail() {
    const next = newEmail.trim();
    if (!canSaveEmail) return;
    setSavingEmail(true);
    setNote(null);
    try {
      const r = await rest.changeUnverifiedEmail({
        email: next,
        currentPassword: password,
        ...(needsCode ? { code: code.trim() } : {}),
      });
      updateUser({ email: r.email });
      closeEditor();
      setNote(`Email updated — verification sent to ${r.email}. Check your inbox (and spam).`);
    } catch (e) {
      if (
        e instanceof ApiError &&
        (e.details as { requires2FA?: boolean } | undefined)?.requires2FA
      ) {
        setNeedsCode(true);
        setNote(
          'Enter the 6-digit code from your authenticator app, or one of your recovery codes.',
        );
      } else if (e instanceof ApiError && e.code === 'INVALID_CREDENTIALS') {
        // The server's wording is login's ("Email or password…"); this form
        // only asks for the password and the code.
        setNote(needsCode ? "That password or code isn't right." : "That password isn't right.");
      } else {
        setNote(
          e instanceof ApiError ? e.message : 'Could not update your email. Try again shortly.',
        );
      }
    } finally {
      setSavingEmail(false);
    }
  }

  async function resend() {
    setSending(true);
    setNote(null);
    try {
      await rest.resendVerification();
      setNote('Verification email sent — check your inbox (and spam).');
    } catch (e) {
      setNote(e instanceof ApiError ? e.message : 'Could not send the email. Try again shortly.');
    } finally {
      setSending(false);
    }
  }

  async function recheck() {
    setChecking(true);
    setNote(null);
    try {
      const r = await rest.getMe();
      updateUser(r.user);
      if (!r.user.emailVerified) {
        setNote("Not verified yet — click the link in your email, then try again.");
      }
      // If verified, updateUser flips the gate off and the app appears.
    } catch {
      setNote('Could not refresh. Try again.');
    } finally {
      setChecking(false);
    }
  }

  return (
    <div className="fixed inset-0 grid place-items-center bg-bg-0 p-6">
      <div className="w-full max-w-md rounded-2xl border border-line bg-bg-1 p-6 sm:p-8 shadow-2xl">
        <div className="w-12 h-12 rounded-2xl bg-gradient-to-br from-accent to-accent-2 grid place-items-center text-bg-0 mb-4 text-2xl">
          ✉️
        </div>
        <h1 className="text-xl font-semibold text-ink-1">Verify your email</h1>
        <p className="text-sm text-ink-2 leading-relaxed mt-2">
          We sent a verification link to{' '}
          <span className="font-medium text-ink-1">{user?.email}</span>. Click it to
          start using Zekktris. This keeps accounts secure and tied to a real inbox.
        </p>

        {/* Typo escape hatch — correct the address and re-send, so a mistyped
            email doesn't lock the account out of the app permanently. */}
        {editing ? (
          <form
            className="mt-3 flex flex-col gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void saveEmail();
            }}
          >
            <input
              type="email"
              autoFocus
              aria-label="New email address"
              autoComplete="email"
              value={newEmail}
              onChange={(e) => setNewEmail(e.target.value)}
              placeholder="you@example.com"
              className="w-full px-3 py-2 rounded-lg bg-bg-2 border border-line text-ink-1 text-sm focus:outline-none focus:border-accent"
            />
            <input
              type="password"
              aria-label="Current password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Current password"
              className="w-full px-3 py-2 rounded-lg bg-bg-2 border border-line text-ink-1 text-sm focus:outline-none focus:border-accent"
            />
            {needsCode && (
              <input
                type="text"
                autoFocus
                aria-label="Two-factor code"
                autoComplete="one-time-code"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                placeholder="Authenticator or recovery code"
                className="w-full px-3 py-2 rounded-lg bg-bg-2 border border-line text-ink-1 text-sm focus:outline-none focus:border-accent"
              />
            )}
            <div className="flex gap-2">
              <button
                type="submit"
                disabled={!canSaveEmail}
                className="flex-1 px-3 py-2 rounded-lg bg-accent text-bg-0 text-sm font-semibold hover:brightness-110 disabled:opacity-60 transition-all"
              >
                {savingEmail ? 'Saving…' : 'Update & resend'}
              </button>
              <button
                type="button"
                onClick={closeEditor}
                className="px-3 py-2 rounded-lg border border-line bg-bg-2 text-ink-2 hover:text-ink-1 text-sm transition-colors"
              >
                Cancel
              </button>
            </div>
          </form>
        ) : (
          <button
            type="button"
            onClick={() => { setEditing(true); setNewEmail(user?.email ?? ''); setNote(null); }}
            className="mt-2 text-xs text-accent hover:underline"
          >
            Wrong email address?
          </button>
        )}

        {note && (
          <p className="text-xs mt-3 px-3 py-2 rounded-lg bg-bg-2 border border-line text-ink-2">
            {note}
          </p>
        )}

        <div className="mt-5 space-y-2">
          <button
            type="button"
            onClick={() => void recheck()}
            disabled={checking}
            className="w-full px-4 py-2.5 rounded-lg bg-gradient-to-br from-accent to-accent-2 text-bg-0 font-semibold hover:brightness-110 disabled:opacity-60 transition-all"
          >
            {checking ? 'Checking…' : "I've verified — continue"}
          </button>
          <button
            type="button"
            onClick={() => void resend()}
            disabled={sending}
            className="w-full px-4 py-2.5 rounded-lg border border-line bg-bg-2 text-ink-1 hover:bg-bg-3 disabled:opacity-60 transition-colors text-sm"
          >
            {sending ? 'Sending…' : 'Resend verification email'}
          </button>
        </div>

        <button
          type="button"
          onClick={() => void logout()}
          className="mt-4 w-full text-xs text-ink-3 hover:text-ink-1 transition-colors"
        >
          Sign out
        </button>
      </div>
    </div>
  );
}

/** Where the "Sign in" button sends a signed-out reader, and back here
 *  afterwards (LoginPage honours same-origin `?next=`). The link's token waits
 *  in this tab's sessionStorage meanwhile (lib/urlToken). */
const SIGN_IN_AND_RETURN = `/login?next=${encodeURIComponent('/verify-email')}`;

type VerifyStatus =
  | { kind: 'waiting' }
  | { kind: 'pending' }
  | { kind: 'ok' }
  /** The server wants a session (401): sign in, then come back. */
  | { kind: 'signin' }
  /** Signed in as someone other than the link's account (403). */
  | { kind: 'wrong-account'; message: string }
  /** The link itself is unknown, used or expired: no point trying again. */
  | { kind: 'invalid'; message: string }
  /** No answer, a rate limit, a server error: the link is still good. */
  | { kind: 'retry'; message: string };

export function VerifyEmailPage() {
  const { rest, token: authToken, updateUser, logout } = useAuth();
  const nav = useNavigate();
  const { token, forget } = useOneTimeUrlToken();
  const [status, setStatus] = useState<VerifyStatus>({ kind: 'waiting' });
  // The link is used up by the first answer, so it is sent once per visit on
  // its own; another try is the reader's ("Try again"). A ref, not state: it
  // survives StrictMode's remount and the session token rotating mid-request
  // (each rotation changes authToken), neither of which may send it twice.
  const attempted = useRef(false);

  const attempt = useCallback(async () => {
    setStatus({ kind: 'pending' });
    try {
      await rest.verifyEmail(token);
      forget();
      setStatus({ kind: 'ok' });
      // Refresh self so the verification gate clears immediately.
      try {
        const r = await rest.getMe();
        updateUser(r.user);
      } catch {
        /* non-fatal */
      }
    } catch (e) {
      if (e instanceof ApiError && e.code === 'WRONG_ACCOUNT') {
        setStatus({ kind: 'wrong-account', message: e.message });
      } else if (e instanceof ApiError && e.status === 401) {
        setStatus({ kind: 'signin' });
      } else if (tokenRejected(e)) {
        forget();
        setStatus({ kind: 'invalid', message: (e as ApiError).message });
      } else {
        setStatus({
          kind: 'retry',
          message: e instanceof ApiError ? e.message : 'Verification failed. Try again.',
        });
      }
    }
  }, [rest, token, forget, updateUser]);

  // Sent as soon as there is both a link and a session: on arrival when
  // signed in, or when this tab picks up a sign-in made in another tab.
  // Signing out (say after WRONG_ACCOUNT) gives the next session its own try;
  // a token rotation never passes through signed out, so it can't resend.
  useEffect(() => {
    if (!authToken) {
      attempted.current = false;
      return;
    }
    if (!token || attempted.current) return;
    attempted.current = true;
    void attempt();
  }, [token, authToken, attempt]);

  let view: 'missing' | 'ok' | 'invalid' | 'signin' | 'wrong-account' | 'retry' | 'pending';
  if (!token) view = 'missing';
  else if (status.kind === 'ok') view = 'ok';
  else if (status.kind === 'invalid') view = 'invalid';
  else if (!authToken || status.kind === 'signin') view = 'signin';
  else if (status.kind === 'wrong-account') view = 'wrong-account';
  else if (status.kind === 'retry') view = 'retry';
  else view = 'pending';

  const primaryButton =
    'mt-5 inline-block w-full px-4 py-2.5 rounded-lg bg-gradient-to-br from-accent to-accent-2 text-bg-0 font-semibold hover:brightness-110 transition-all';
  const secondaryButton =
    'mt-3 inline-block w-full px-4 py-2.5 rounded-lg border border-line bg-bg-2 text-ink-1 hover:bg-bg-3 transition-colors';

  return (
    <div className="fixed inset-0 grid place-items-center bg-bg-0 p-6">
      <div className="w-full max-w-md rounded-2xl border border-line bg-bg-1 p-8 text-center shadow-2xl">
        {view === 'pending' && <p className="text-sm text-ink-2">Verifying your email…</p>}
        {view === 'ok' && (
          <>
            <div className="text-3xl mb-3">✅</div>
            <h1 className="text-xl font-semibold text-ink-1">Email verified</h1>
            <p className="text-sm text-ink-2 mt-2">Your account is ready to go.</p>
            <button type="button" onClick={() => nav('/')} className={primaryButton}>
              Continue
            </button>
          </>
        )}
        {view === 'signin' && (
          <>
            <div className="text-3xl mb-3">✉️</div>
            <h1 className="text-xl font-semibold text-ink-1">Sign in to confirm your email</h1>
            <p className="text-sm text-ink-2 mt-2">
              Sign in to the account this email is for. You&apos;ll come straight back here and your
              email will be confirmed.
            </p>
            <Link to={SIGN_IN_AND_RETURN} className={primaryButton}>
              Sign in
            </Link>
          </>
        )}
        {view === 'wrong-account' && status.kind === 'wrong-account' && (
          <>
            <div className="text-3xl mb-3">⚠️</div>
            <h1 className="text-xl font-semibold text-ink-1">Different account</h1>
            <p className="text-sm text-ink-2 mt-2">{status.message}</p>
            {/* Signed out, this page asks to sign in and comes back here. */}
            <button type="button" onClick={() => void logout()} className={primaryButton}>
              Sign out
            </button>
            <Link to="/" className={secondaryButton}>
              Back to app
            </Link>
          </>
        )}
        {view === 'retry' && status.kind === 'retry' && (
          <>
            <div className="text-3xl mb-3">⚠️</div>
            <h1 className="text-xl font-semibold text-ink-1">Couldn&apos;t verify yet</h1>
            <p className="text-sm text-ink-2 mt-2">{status.message}</p>
            <button type="button" onClick={() => void attempt()} className={primaryButton}>
              Try again
            </button>
          </>
        )}
        {(view === 'invalid' || view === 'missing') && (
          <>
            <div className="text-3xl mb-3">⚠️</div>
            <h1 className="text-xl font-semibold text-ink-1">Couldn&apos;t verify</h1>
            <p className="text-sm text-ink-2 mt-2">
              {status.kind === 'invalid'
                ? status.message
                : 'No verification token in the link. Open the link from your email again.'}
            </p>
            <Link to="/" className={secondaryButton}>
              Back to app
            </Link>
          </>
        )}
      </div>
    </div>
  );
}
