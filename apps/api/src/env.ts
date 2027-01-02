/**
 * Environment configuration
 * -------------------------
 * All process.env reads MUST go through this module. Anything else is a bug.
 *
 * On import, this validates the environment with Zod and throws synchronously
 * if anything required is missing or malformed. That means a misconfigured
 * deployment fails fast at startup instead of mysteriously breaking later.
 *
 * Defaults are sized for self-host on a small box; tighten in production via
 * env overrides.
 */

import { z } from 'zod';

const RegistrationMode = z.enum(['open', 'invite-only', 'closed']);
export type RegistrationMode = z.infer<typeof RegistrationMode>;

const LogLevel = z.enum(['trace', 'debug', 'info', 'warn', 'error']);
export type LogLevel = z.infer<typeof LogLevel>;

const NodeEnv = z.enum(['development', 'test', 'production']);

/**
 * Treat an empty-string env var as absent.
 *
 * docker-compose passes unset optionals as `${VAR:-}`, which reaches the
 * process as `''` — NOT undefined. A bare `z.string().email().optional()`
 * (or `.url()`, etc.) then runs its validator on `''` and fails, crash-looping
 * the API on the default self-host path. Wrapping the field so `'' → undefined`
 * lets `.optional()` and the validators behave as intended. This mirrors the
 * inline `z.preprocess((v) => (v === '' ? undefined : v), …)` already used for
 * the APNS, SMTP, FIELD_ENCRYPTION_KEY, and BOOTSTRAP_ADMIN_EMAIL fields.
 */
const emptyAsUndefined = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((v) => (v === '' ? undefined : v), schema);

export const envSchema = z.object({
  // ── Runtime ────────────────────────────────────────────────────────────
  NODE_ENV: NodeEnv.default('development'),
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  // The app's public-facing absolute URL. Used to build outgoing links
  // (CDN, invites, email) and the same-origin LiveKit signaling URL.
  PUBLIC_URL: z.string().url().default('http://localhost:3000'),
  /** Trust X-Forwarded-* headers when running behind a reverse proxy. */
  TRUST_PROXY: z
    .string()
    .default('false')
    .transform((v) => v === 'true' || v === '1'),

  // ── Logging ────────────────────────────────────────────────────────────
  LOG_LEVEL: LogLevel.default('info'),

  // ── Snowflake ──────────────────────────────────────────────────────────
  /** Per-process worker id (0..1023). Each running api replica MUST set a unique value. */
  WORKER_ID: z.coerce.number().int().min(0).max(1023).default(0),

  // ── Database ───────────────────────────────────────────────────────────
  DATABASE_URL: z.string().url(),

  // ── Cache / pubsub ─────────────────────────────────────────────────────
  REDIS_URL: emptyAsUndefined(z.string().url().optional()),

  /**
   * Who holds the apps' live connections. `node` (the default): this process.
   * `external`: the Rust gateway (rust/, docs/GATEWAY.md); this process then
   * only publishes, and needs REDIS_URL to do so.
   *
   * The value is COMPOSE_PROFILES, which also starts the gateway's container
   * and points Caddy at it. All three have to agree, so nothing is trimmed or
   * guessed here: with `a, gateway` Compose starts the container, but Caddy
   * goes on sending everyone to this process.
   *
   * Never `rust-gateway`: the versions 6a2f8f98 to 3d47c852 believed that name
   * already, but had no gateway. Whoever went back to one of them would be left
   * without live connections.
   */
  GATEWAY: z
    .string()
    .default('')
    .transform((v) => (v.split(',').includes('gateway') ? ('external' as const) : ('node' as const))),

  /**
   * What the Rust server answers instead of this process: `all`, names of areas
   * with commas between them, or `none` to have it in front without an answer of
   * its own (rust/docs/server.md). Empty, the default, or `off`: it isn't
   * started. It needs the Rust gateway (GATEWAY) and is left out without it: this
   * process, holding the connections, would miss what follows a change made by
   * another. scripts/rust.sh sets both. With `alone` this process isn't even
   * started, unless the gateway is missing (ops/api-entrypoint.sh).
   */
  RUST_AREAS: z
    .string()
    .default('')
    .transform((v) => v.trim().replace(/^off$/, '')),
  /**
   * The background jobs that zk-server does in place of this process: `all`, `none`,
   * or names (src/jobs.ts) with commas between them. Empty, the default: all of them
   * if it answers everything (RUST_AREAS=all), else none. While no zk-server is
   * there, they are done here all the same.
   */
  RUST_JOBS: z
    .string()
    .default('')
    .transform((v) => v.split(',').map((name) => name.trim()).filter(Boolean)),

  // ── Observability ──────────────────────────────────────────────────────
  /**
   * Opt-in bearer token for the Prometheus scrape endpoint GET /metrics.
   * When UNSET the endpoint is disabled entirely (responds 404) so operational
   * data is never exposed by accident. When set, scrapers must send
   * `Authorization: Bearer <token>`. The admin JSON metrics (/api/v1/admin/metrics)
   * are always available to instance admins regardless of this. Note: the
   * bundled Caddy does not proxy /metrics, so it's reachable only on the
   * internal network unless an operator adds a route.
   */
  METRICS_TOKEN: emptyAsUndefined(z.string().min(16).optional()),

  // Where this server's source code lives. Zekktris is AGPL-3.0: if you run a
  // MODIFIED version for other people, point this at your changed source
  // (the web app links to it). Unset = the upstream repository.
  SOURCE_CODE_URL: emptyAsUndefined(
    z.string().url().optional(),
  ).transform((v) => v ?? 'https://github.com/Eternus-Nox/zekktris'),

  // ── Auth ───────────────────────────────────────────────────────────────
  /** HS256 signing key for short-lived access tokens. Min 32 bytes. */
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  /**
   * HS256 signing key for refresh-token derivation. MUST differ from JWT_SECRET
   * so a compromise of one doesn't compromise the other.
   */
  JWT_REFRESH_SECRET: z
    .string()
    .min(32, 'JWT_REFRESH_SECRET must be at least 32 characters'),
  /** Lifetime of access tokens, in seconds. */
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).default(900), // 15 min
  /** Lifetime of refresh tokens, in seconds. */
  REFRESH_TOKEN_TTL_SECONDS: z.coerce.number().int().min(3600).default(60 * 60 * 24 * 30), // 30 days

  // ── Field encryption at rest ───────────────────────────────────────────
  /**
   * Optional 32-byte key (hex = 64 chars, or base64 = 44 chars) used to
   * encrypt sensitive columns at rest — currently the TOTP 2FA secret and
   * the bot event-signing secret — with AES-256-GCM. Generate with
   * `openssl rand -hex 32`.
   *
   * When UNSET, those fields are stored in plaintext (the pre-feature
   * behavior), so existing deployments keep working on upgrade; setting
   * the key turns encryption on. Keep the key STABLE and backed up — if
   * it's lost, already-encrypted secrets can't be decrypted (users would
   * have to re-enroll 2FA / regenerate bot secrets). It MUST differ from
   * the JWT secrets.
   */
  FIELD_ENCRYPTION_KEY: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z
      .string()
      .refine(
        (s) => /^[0-9a-fA-F]{64}$/.test(s) || Buffer.from(s, 'base64').length === 32,
        'FIELD_ENCRYPTION_KEY must be 32 bytes: 64 hex chars or base64 of 32 bytes',
      )
      .optional(),
  ),

  /**
   * Optional comma-separated list of PREVIOUS field-encryption keys (each the
   * same 32-byte hex/base64 format as FIELD_ENCRYPTION_KEY). Used for safe key
   * rotation: writes use the primary key above, but decryption falls back to
   * these so already-stored 2FA/bot secrets keep working after the primary is
   * rotated. After running the re-encrypt script (everything is now under the
   * new primary) you can drop the old key from this list.
   */
  FIELD_ENCRYPTION_KEYS_OLD: z.preprocess(
    (v) =>
      typeof v === 'string' && v.trim() !== ''
        ? v
            .split(',')
            .map((s) => s.trim())
            .filter((s) => s.length > 0)
        : undefined,
    z
      .array(
        z
          .string()
          .refine(
            (s) => /^[0-9a-fA-F]{64}$/.test(s) || Buffer.from(s, 'base64').length === 32,
            'each FIELD_ENCRYPTION_KEYS_OLD entry must be 32 bytes: 64 hex chars or base64 of 32 bytes',
          ),
      )
      .optional(),
  ),

  // ── Registration ───────────────────────────────────────────────────────
  ALLOW_REGISTRATION: RegistrationMode.default('open'),

  // ── Account inactivity sweep ───────────────────────────────────────────
  // Hard-delete user accounts that haven't refreshed an access token
  // (i.e. opened the app) in this many days. Set to 0 to disable. The
  // 365-day default mirrors common platform retention policies and
  // gives long-absent users a generous window to come back before
  // their data is removed. Cascade rules in the schema preserve
  // message history (authorId set null) but drop everything tied
  // to the user's identity (sessions, memberships, DMs, etc).
  INACTIVITY_TTL_DAYS: z.coerce.number().int().min(0).default(365),
  /** How often the sweep runs, in hours. Default: once per day. */
  INACTIVITY_SWEEP_INTERVAL_HOURS: z.coerce.number().min(0.25).default(24),

  // ── DM streak-expiry warning ───────────────────────────────────────────
  /** Post a "your DM streak ends soon" notice this many hours before a streak
   *  resets (streaks reset at UTC midnight). Default 6 → warns at/after
   *  18:00 UTC. Set STREAK_WARN_ENABLED=false to disable the sweep entirely. */
  STREAK_WARN_ENABLED: z
    .string()
    .default('true')
    .transform((v) => v !== 'false' && v !== '0'),
  STREAK_WARN_HOURS_BEFORE: z.coerce.number().int().min(1).max(23).default(6),

  // ── Invite cleanup ─────────────────────────────────────────────────────
  /** Periodically hard-delete invites that are permanently dead (expired, or
   *  spent their max uses) and have been dead longer than the grace window.
   *  Recently-dead invites stay visible in the invite manager; this just keeps
   *  the table from growing without bound (most invites carry a 24h TTL). Set
   *  INVITE_PRUNE_ENABLED=false to disable the sweep. */
  INVITE_PRUNE_ENABLED: z
    .string()
    .default('true')
    .transform((v) => v !== 'false' && v !== '0'),
  /** Days a dead invite is retained (still listed in the manager) before it's
   *  swept. 0 = delete on the next sweep with no retention. */
  INVITE_PRUNE_GRACE_DAYS: z.coerce.number().int().min(0).max(365).default(7),

  /** Supervision auto-release: periodically revoke parent/child links whose
   *  child has turned 18. Hygiene only — 18+ release is computed on the fly,
   *  so disabling this just leaves stale 'active' rows in the table. */
  PARENT_LINK_AGE_CHECK_ENABLED: z
    .string()
    .default('true')
    .transform((v) => v !== 'false' && v !== '0'),
  PARENT_LINK_AGE_CHECK_INTERVAL_HOURS: z.coerce.number().min(0.25).default(24),

  // ── Uploads ────────────────────────────────────────────────────────────
  UPLOAD_DIR: z.string().default('/data/uploads'),
  MAX_UPLOAD_SIZE_MB: z.coerce.number().int().min(1).max(10_000).default(100),
  /** Optional per-VIDEO upload cap in MB. 0 (default) = no separate cap
   *  (videos still bounded by MAX_UPLOAD_SIZE_MB). A single large clip can
   *  dwarf hundreds of compressed images; set this to reject oversized videos
   *  without lowering the overall limit. Rejects new uploads above it; never
   *  mutates existing files. */
  MAX_VIDEO_UPLOAD_SIZE_MB: z.coerce.number().int().min(0).max(10_000).default(0),
  MAX_FILES_PER_MESSAGE: z.coerce.number().int().min(1).max(100).default(10),
  /** Age out the FULL-SIZE bytes of message attachments older than this many
   *  days. Default 90 = ENABLED; set 0 to disable.
   *
   *  This expires BLOBS, not messages: the message, its text, the attachment
   *  row (filename/size/dimensions) and the small thumbnail are all kept
   *  forever — only the original object is removed, and clients render an
   *  "original expired, thumbnail kept" state from `blobExpiredAt`.
   *
   *  Never touches a thumbnail row, and never touches an attachment that has
   *  NO thumbnail (there the full blob is the only copy — see
   *  ATTACHMENT_RETENTION_REAP_UNTHUMBED). Also excludes pinned messages.
   *  E2EE channels ARE included: encrypted originals are the bulk of stored
   *  bytes, and their client-encrypted thumbnails are separate self-contained
   *  objects that keep decrypting fine once the original is gone.
   *  ENABLED at 90 days (user decision, 2026-08-14). ~96% of stored bytes are
   *  E2EE originals from native clients, so this is the only lever that moves
   *  the storage bill. Set to 0 to disable.
   *
   *  NOTE FOR ANYONE CHANGING THIS: the compose file pins the same two vars
   *  (docker-compose.yml, `ATTACHMENT_RETENTION_DAYS` / `..._DRY_RUN`), so a
   *  compose deployment takes ITS defaults, not these. Both must agree or the
   *  code default is silently dead. That mismatch already caused one false
   *  "retention is on" report.
   *
   *  Safe against shipped clients — verified, not assumed. Both native apps now
   *  render inline from the thumbnail and never fall back to an expired
   *  original: iOS MessageViews.swift (`att.thumbnailUrl.flatMap { assetURL($0) }
   *  ?? url`) and Android `inlineImageUrl` (ChatScreen.kt:2131,
   *  `thumbnailUrl ?: if (blobExpired) null else url`). An earlier revert
   *  happened precisely because Android was NOT thumbnail-first at the time. */
  ATTACHMENT_RETENTION_DAYS: z.coerce.number().int().min(0).default(90),
  /** Where scripts/backup.sh writes its bundles, as seen FROM THIS CONTAINER.
   *  Mounted read-only in docker-compose.yml — the API reports on backups, it
   *  never takes or deletes one (that needs the host, and giving this process
   *  the Docker socket to reach it would be a root-equivalent handle behind an
   *  HTTP endpoint). */
  BACKUP_DIR: z.string().default('/data/backups'),
  /** Where admin-triggered maintenance requests are dropped for the host agent
   *  (scripts/agent.sh) to pick up. Writable, unlike BACKUP_DIR — but only ever
   *  written with a JSON file naming one of a fixed set of actions. */
  CONTROL_DIR: z.string().default('/data/control'),
  /** Whether the sweep only LOGS what it would reclaim (true) or actually
   *  deletes (false). Defaults to 'false' — it really deletes — since retention
   *  is enabled above and a permanently-dry sweep reclaims nothing.
   *
   *  The safety is not this flag: it is that a blob is only expired when a
   *  surviving thumbnail proves the image is still viewable, and that
   *  thumbnail-less attachments are skipped unless
   *  ATTACHMENT_RETENTION_REAP_UNTHUMBED is separately turned on.
   *
   *  To PREVIEW: set ATTACHMENT_RETENTION_DRY_RUN=true for one cycle. The sweep
   *  logs candidates, reclaimable bytes and skip counts, and touches nothing. */
  ATTACHMENT_RETENTION_DRY_RUN: z
    .string()
    .default('false')
    .transform((v) => v !== 'false' && v !== '0'),
  /** Opt-in: also expire originals that have NO thumbnail (attachments that
   *  predate thumbnails, plus files/voice notes that never get one). OFF by
   *  default, and deliberately separate from enabling retention at all —
   *  because for those rows the full-size object is the ONLY copy, so reaping
   *  it destroys the image outright instead of downgrading it to a preview.
   *  With this off the sweep SKIPS them and reports how many/how much it left
   *  behind, so the operator can see the trade before opting in. */
  ATTACHMENT_RETENTION_REAP_UNTHUMBED: z
    .string()
    .default('false')
    .transform((v) => v === 'true' || v === '1'),
  /**
   * Periodic image-compression sweep: re-encodes attachments older
   * than 7 days at lower quality to reduce disk footprint. Does nothing
   * where zk-media isn't installed (lib/media.ts).
   *
   * IMAGE_COMPRESS_QUALITY: JPEG/WebP quality target (1-100). Default
   *   75 saves ~30-50% on typical phone-camera output without visible
   *   loss; photography-focused communities may prefer 85.
   * IMAGE_COMPRESS_SWEEP_INTERVAL_HOURS: how often to run.
   * IMAGE_COMPRESS_ENABLED: master off-switch; '0' or 'false' disables
   *   the sweep.
   */
  IMAGE_COMPRESS_QUALITY: z.coerce.number().int().min(1).max(100).default(75),
  IMAGE_COMPRESS_SWEEP_INTERVAL_HOURS: z.coerce.number().min(0.25).default(24),
  IMAGE_COMPRESS_ENABLED: z
    .string()
    .default('true')
    .transform((v) => v !== 'false' && v !== '0'),

  // ── Gateway abuse limits ───────────────────────────────────────────────
  /**
   * WebSocket upgrades to /gateway accepted per client IP per minute; over it
   * the upgrade is refused with HTTP 429 and the client's normal reconnect
   * backoff retries. Clients back off exponentially (1s → 30s), so one device
   * reconnects a handful of times a minute even in a storm; 120 leaves room
   * for a household or office behind one NAT, each with several tabs, a phone
   * and a desktop app, all reconnecting at once (e.g. a rolling deploy). Keyed
   * on the TRUST_PROXY-aware client IP (an IPv6 client's /64), so set
   * TRUST_PROXY behind a reverse proxy or every client shares the proxy's
   * address. 0 disables. Shared across replicas when REDIS_URL is set (fails
   * open on Redis errors).
   */
  GATEWAY_CONNECTS_PER_MINUTE_PER_IP: emptyAsUndefined(
    z.coerce.number().int().min(0).default(120),
  ),
  /**
   * IDENTIFY + RESUME attempts per user per minute (counted after the token
   * verifies, before any DB work). Over it the socket is closed with 4008
   * RATE_LIMITED — never INVALID_SESSION, which clients treat as fatal — and
   * the client's backoff retries. A reconnect costs at most two attempts (a
   * RESUME that falls back to IDENTIFY), so 60 covers ~30 sockets for one
   * account reconnecting together (many tabs plus phone and desktop) while
   * capping a connect/IDENTIFY loop at one snapshot load per second. 0
   * disables.
   */
  GATEWAY_IDENTIFIES_PER_MINUTE_PER_USER: emptyAsUndefined(
    z.coerce.number().int().min(0).default(60),
  ),

  // ── Cookies ────────────────────────────────────────────────────────────
  /** Domain set on the refresh-token cookie. Leave empty to default to the request host. */
  COOKIE_DOMAIN: emptyAsUndefined(z.string().optional()),
  /**
   * Whether to send `Secure` on cookies. Should be 'true' in production with TLS;
   * 'false' on plain-HTTP local dev so cookies aren't dropped by the browser.
   */
  COOKIE_SECURE: z
    .string()
    .default('false')
    .transform((v) => v === 'true' || v === '1'),

  // ── Voice / video (LiveKit) ────────────────────────────────────────────
  // All three are independently optional; voice token minting requires
  // ALL of them to be set. Missing any one causes joinVoice to return
  // a null token and the client falls back to presence-only mode. The
  // api still boots in either configuration — no startup-check failure.
  LIVEKIT_API_KEY: emptyAsUndefined(z.string().optional()),
  LIVEKIT_API_SECRET: emptyAsUndefined(z.string().optional()),
  LIVEKIT_WS_URL: emptyAsUndefined(z.string().optional()),
  // LiveKit's server-side admin APIs (RoomServiceClient — used to
  // forcibly evict banned/kicked users from voice rooms) speak HTTPS,
  // not WSS. Most LiveKit deployments serve both on the same host —
  // when this env var is unset, the eviction helper derives an
  // http(s) URL from LIVEKIT_WS_URL automatically. Override here only
  // if your deployment runs the admin API on a separate hostname.
  LIVEKIT_HTTP_URL: emptyAsUndefined(z.string().optional()),

  // ── Web Push (notifications) ───────────────────────────────────────────
  // VAPID keys identify the application server to push gateways. Both
  // public and private must be set together; missing either disables
  // push at runtime (subscribe endpoint returns 503, send is a no-op).
  // The contact email is included in the JWT VAPID claim — gateways
  // use it to reach the operator if their service abuses push.
  // install.sh makes the keys; by hand: scripts/vapid-keys.ts
  VAPID_PUBLIC_KEY: emptyAsUndefined(z.string().optional()),
  VAPID_PRIVATE_KEY: emptyAsUndefined(z.string().optional()),
  // `''` (docker-compose's `${VAPID_CONTACT_EMAIL:-}` default) must become
  // undefined BEFORE `.email()` runs, or the API crash-loops on boot for every
  // self-host that hasn't configured Web Push.
  VAPID_CONTACT_EMAIL: emptyAsUndefined(z.string().email().optional()),

  // ── APNs (native iOS push) ──────────────────────────────────────────────
  // Token-based Apple Push Notification service for the native iOS app
  // (a native app has no Web Push). All four key
  // fields must be set to enable APNs; missing any disables it (send is a
  // no-op, the device-token endpoint 503s). Create the .p8 + Key ID at
  // developer.apple.com → Keys → enable "Apple Push Notifications service".
  //   APNS_KEY_P8     — the .p8 contents: PEM text, or base64 of the file
  //                     (base64 avoids newline headaches in env files).
  //   APNS_KEY_ID     — 10-char Key ID shown when you create the key.
  //   APNS_TEAM_ID    — your 10-char Apple Team ID.
  //   APNS_BUNDLE_ID  — the app bundle id, e.g. com.zekktris.app.
  //   APNS_PRODUCTION — "true" for TestFlight/App Store (default), "false"
  //                     only for Xcode debug "Run" builds (sandbox host).
  APNS_KEY_P8: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
  // Alternative to APNS_KEY_P8: absolute path to the .p8 file (bind-mount
  // it into the container). Sidesteps every multiline/quoting pitfall of
  // stuffing PEM or base64 into env files. If both are set, APNS_KEY_P8
  // wins.
  APNS_KEY_P8_FILE: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
  APNS_KEY_ID: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
  APNS_TEAM_ID: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
  APNS_BUNDLE_ID: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
  APNS_PRODUCTION: z.preprocess((v) => {
    if (v === undefined || v === '') return true; // TestFlight/App Store default
    if (typeof v === 'string') return !/^(false|0|no|off)$/i.test(v.trim());
    return Boolean(v);
  }, z.boolean()),

  // Firebase Cloud Messaging (FCM HTTP v1) for the native Android app, which
  // registers an FCM token (a native app has no Web Push). Supply a Firebase
  // service account so the server can mint OAuth tokens and send. All three
  // fields required to enable FCM; missing any disables it (send is a no-op,
  // 'android' device-token register still succeeds so the column is filled,
  // just never delivered).
  // Get them from the Firebase console → Project settings → Service accounts →
  // "Generate new private key" (a JSON file with these three fields):
  //   FCM_PROJECT_ID    — the Firebase project id (== google-services project).
  //   FCM_CLIENT_EMAIL  — service-account email (…@<project>.iam.gserviceaccount.com).
  //   FCM_PRIVATE_KEY   — the service account's PEM private key. Use base64 of
  //                       the PEM to avoid newline headaches in env files (the
  //                       sender accepts raw PEM or base64).
  FCM_PROJECT_ID: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
  FCM_CLIENT_EMAIL: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
  FCM_PRIVATE_KEY: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),

  // ── First-install bootstrap ────────────────────────────────────────────
  // Optional email address. On startup (and at signup / email
  // verification), if no user has is_admin=true yet AND a user with this
  // email has VERIFIED it, that user is promoted to admin. Idempotent:
  // once any admin exists, this env var has no effect, so it's safe to
  // leave set across restarts (e.g. in docker-compose.yml). Empty/unset →
  // no bootstrap attempt at all. Without SMTP every signup counts as
  // verified, so this then means "first to register the address" —
  // install.sh doesn't set it; it creates the admin directly with
  // scripts/create-admin.ts (see bootstrap-admin.ts).
  BOOTSTRAP_ADMIN_EMAIL: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.string().email().optional(),
  ),

  // ── Email (SMTP) ───────────────────────────────────────────────────────
  // Outbound email config. Used currently by password-reset; future
  // notifications (email digests, account-activity alerts) will use
  // the same channel. All keys are optional — missing SMTP_HOST
  // disables email-dependent features (forgot-password returns 503).
  //
  // For self-host operators, point these at any SMTP relay: Mailgun,
  // SendGrid, AWS SES, Postmark, or a local Postfix instance. The
  // server doesn't care which.
  //
  // SMTP_SECURE controls TLS:
  //   - true:  implicit TLS (typically port 465)
  //   - false: STARTTLS upgrade if available (typically port 587)
  //
  // SMTP_FROM is the From: header on outbound mail. Must be an
  // address the relay is willing to send for — typically a verified
  // sender or your domain's postmaster address.
  SMTP_HOST: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.string().optional(),
  ),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
  SMTP_USER: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.string().optional(),
  ),
  SMTP_PASS: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.string().optional(),
  ),
  SMTP_FROM: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.string().email().optional(),
  ),
  SMTP_SECURE: z
    .string()
    .default('false')
    .transform((v) => v === 'true' || v === '1'),
  // Max Postgres connections PER API PROCESS. CLUSTER-WIDE budget: keep
  // (replicas × DB_POOL_MAX) + reserved(migrations/admin) <= Postgres
  // max_connections (default 100). One replica → 20 is plenty; with several
  // replicas, lower this / raise max_connections / front with pgBouncer.
  DB_POOL_MAX: z.coerce.number().int().positive().default(20),
  // Prepared statements for the raw `sql` helper of the driver. OFF by default
  // for pgBouncer transaction-pooling safety. Drizzle never asks for prepared
  // statements, and nearly every query goes through it: setting this true
  // makes next to no difference.
  DB_PREPARED: z
    .string()
    .default('false')
    .transform((v) => v === 'true' || v === '1'),
});

export type Env = z.infer<typeof envSchema>;

// ── Placeholder secrets ───────────────────────────────────────────────────
// `cp .env.example .env` without the "replace these placeholders" step boots
// on a JWT signing key that anyone can read in the public repo: with it, they
// can mint an access token for any user id, admins included. install.sh and
// scripts/generate-secrets.sh write real values; this stops a by-hand setup
// that skipped that step, the way startup-checks.ts refuses published
// LiveKit secrets.

/** The secrets as .env.example ships them. */
const EXAMPLE_SECRETS = {
  JWT_SECRET: 'replace-with-32-bytes-of-random-hex',
  JWT_REFRESH_SECRET: 'replace-with-different-32-bytes-of-random-hex',
  DB_PASSWORD: 'change-me-to-a-long-random-string',
} as const;

export type PlaceholderSecret = keyof typeof EXAMPLE_SECRETS;

/** How a placeholder reads: "replace-with…", "change-me…", "CHANGE_ME".
 *  Letters may not touch the phrase on either side, so a real password like
 *  "exchangemeeting" isn't caught; hex and base64 secrets never match. */
const PLACEHOLDER_PHRASE = /(?<![a-z])(?:replace[-_ ]?with|change[-_ ]?me)(?![a-z])/i;

/** The password in DATABASE_URL, which is where docker-compose puts
 *  DB_PASSWORD (the api container never sees DB_PASSWORD itself). */
function databasePassword(databaseUrl: string): string | null {
  try {
    const password = new URL(databaseUrl).password;
    return password ? decodeURIComponent(password) : null;
  } catch {
    return null;
  }
}

/** Which of JWT_SECRET, JWT_REFRESH_SECRET and DB_PASSWORD are still the
 *  .env.example value or read like a placeholder. */
export function placeholderSecrets(
  e: Pick<Env, 'JWT_SECRET' | 'JWT_REFRESH_SECRET' | 'DATABASE_URL'>,
): PlaceholderSecret[] {
  const values: Record<PlaceholderSecret, string | null> = {
    JWT_SECRET: e.JWT_SECRET,
    JWT_REFRESH_SECRET: e.JWT_REFRESH_SECRET,
    DB_PASSWORD: databasePassword(e.DATABASE_URL),
  };
  return (Object.keys(EXAMPLE_SECRETS) as PlaceholderSecret[]).filter((name) => {
    const value = values[name];
    return value !== null && (value === EXAMPLE_SECRETS[name] || PLACEHOLDER_PHRASE.test(value));
  });
}

/** The startup error for placeholderSecrets(): what is wrong, why it matters
 *  and how to fix it, including the change inside Postgres that editing .env
 *  alone doesn't make. */
export function placeholderSecretsMessage(names: PlaceholderSecret[], databaseUrl: string): string {
  const lines = [`✗ Refusing to start: ${names.join(', ')} still hold placeholder values (see .env.example).`];
  const jwt = names.filter((n) => n !== 'DB_PASSWORD');
  if (jwt.length > 0) {
    lines.push(
      `  ${jwt.join(' and ')}: the placeholder is public, so anyone could sign in as any`,
      '  user on this server, admins included. Give each its own random value in .env',
      '  (they must differ):',
      '      openssl rand -hex 32',
      '  Everyone will have to sign in again afterwards.',
    );
  }
  if (names.includes('DB_PASSWORD')) {
    let user = 'commune';
    try {
      user = decodeURIComponent(new URL(databaseUrl).username) || user;
    } catch {
      // keep the default user name in the hint
    }
    lines.push(
      '  DB_PASSWORD (the password in DATABASE_URL): set a new one in .env,',
      '      openssl rand -hex 24',
      '  and in Postgres too, which keeps the password it was created with. With the',
      '  bundled database:',
      `      docker compose exec db psql -U ${user} -d postgres -c "ALTER USER ${user} PASSWORD '<new password>'"`,
    );
  }
  lines.push('  Then restart.');
  return lines.join('\n');
}

function loadEnv(): Env {
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join('.')}: ${i.message}`)
      .join('\n');
    // Fail loudly. Do not start the server with a bad config.
    console.error('✗ Invalid environment configuration:\n' + issues);
    process.exit(1);
  }
  if (parsed.data.JWT_SECRET === parsed.data.JWT_REFRESH_SECRET) {
    console.error('✗ JWT_SECRET and JWT_REFRESH_SECRET must differ.');
    process.exit(1);
  }
  // Not under test: a test run is no deployment, and its database may well
  // use the example password.
  const placeholders = parsed.data.NODE_ENV === 'test' ? [] : placeholderSecrets(parsed.data);
  if (placeholders.length > 0) {
    console.error(placeholderSecretsMessage(placeholders, parsed.data.DATABASE_URL));
    process.exit(1);
  }
  if (
    parsed.data.FIELD_ENCRYPTION_KEY &&
    (parsed.data.FIELD_ENCRYPTION_KEY === parsed.data.JWT_SECRET ||
      parsed.data.FIELD_ENCRYPTION_KEY === parsed.data.JWT_REFRESH_SECRET)
  ) {
    console.error('✗ FIELD_ENCRYPTION_KEY must differ from the JWT secrets.');
    process.exit(1);
  }
  if (parsed.data.GATEWAY === 'external' && !parsed.data.REDIS_URL) {
    console.error('✗ GATEWAY=gateway needs REDIS_URL: that is how events reach the gateway.');
    process.exit(1);
  }
  const { RUST_AREAS, RUST_JOBS } = parsed.data;
  return { ...parsed.data, RUST_JOBS: RUST_JOBS.length === 0 && RUST_AREAS === 'all' ? ['all'] : RUST_JOBS };
}

export const env: Env = loadEnv();

export const isProd = env.NODE_ENV === 'production';
export const isDev = env.NODE_ENV === 'development';
export const isTest = env.NODE_ENV === 'test';
/** zk-server has PORT and passes on to this process (zkServer.ts). It makes ids
 *  of its own, with the worker numbers from 512 on (cluster.ts). */
export const behindZkServer = env.GATEWAY === 'external' && env.RUST_AREAS !== '' && env.WORKER_ID < 512;
