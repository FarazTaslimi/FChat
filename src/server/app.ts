import { Hono } from 'hono'
import type { Context, MiddlewareHandler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import {
  generateCode,
  hashCode,
  hashPassword,
  timingSafeEqual,
  verifyPassword,
} from './accounts'
import {
  addChatMember,
  addContact,
  addFchatMessage,
  canForwardMedia,
  createGroupOrChannel,
  DEFAULT_MEMBER_PERMISSIONS,
  deleteChatData,
  deleteMessageById,
  discoverPublicChats,
  editMessageBody,
  ensureFchatChat,
  ensureUserChats,
  FCHAT_KIND,
  findMessageByClientId,
  findOrCreateDirectChat,
  getChatItem,
  getChatMessages,
  getChatRow,
  getHydratedMessage,
  getMembership,
  getMessageRow,
  isBlockedBetween,
  isChatBanned,
  isContact,
  leaveChat,
  listChatMemberIds,
  listChatMembers,
  listChats,
  listContacts,
  listPinnedMessages,
  markChatRead,
  markChatUnread,
  MESSAGE_MAX_LENGTH,
  MESSAGE_MEDIA_KINDS,
  parseAllowedReactions,
  parseDefaultPermissions,
  REACTION_EMOJIS,
  removeChatMember,
  removeContact,
  searchChatsAndMessages,
  searchUsersByUsername,
  sendMessage,
  setChatMuted,
  setMemberRole,
  setMessagePinned,
  toggleReaction,
  updateChatRow,
  type ChatRow,
  type Membership,
  type MessageRow,
} from './chats'
import { ALL_PERMISSIONS, canPostMessage, memberCan } from './chats'
import { checkApiAccess } from './api-access'
import { afterNewMessage } from './message-hooks'
import { checkChatModeration, touchLastSent } from './moderation'
import { purgeAccount } from './account-purge'
import { registerMessageFeatures } from './features/messages'
import { registerChatFeatures } from './features/chats'
import { registerStoryFeatures } from './features/stories'
import { registerCallFeatures } from './features/calls'
import { registerSocialFeatures } from './features/social'
import { registerProductivityFeatures } from './features/productivity'
import { registerBotFeatures } from './features/bots'
import { registerAiFeatures } from './features/ai'
import { registerMediaExtraFeatures } from './features/media-extra'
import { registerPushFeatures } from './features/push'
import { registerAdvantageFeatures } from './features/advantage'
import { registerQrAuthFeatures } from './features/qr-auth'
import {
  MEDIA_LIMITS,
  loadConfig,
  type Config,
  type MediaKind,
  type MessageKind,
} from './config'
import {
  ensureSchema,
  mapUser,
  USER_COLUMNS,
  type Db,
  type UserRow,
  type VerificationCodeRow,
} from './db'
import { sendVerificationEmail, type Mailer } from './mail'
import {
  activeMediaBytes,
  cleanupMedia,
  createMediaRow,
  dailyUploadBytes,
  deleteMediaRecord,
  getMediaRow,
  getMediaRows,
  isMediaGone,
  mediaUrl,
  removeMedia,
  verifyMediaUploaded,
  type Core,
  type MediaRow,
} from './media'
import { RateLimiter } from './ratelimit'
import type { Hub } from './realtime'
import {
  clearSessionCookie,
  createSession,
  getAccountSession,
  getSessionByToken,
  hasActiveSession,
  listSessions,
  readRequestToken,
  revokeAllSessions,
  revokeOtherSessions,
  revokeSession,
  sessionCookie,
  type AccountSession,
} from './sessions'
import { LocalStorage, type Storage } from './storage'
import type { User } from '../shared/types'

export type AppDeps = {
  core: Core
  hub: Hub
  mailer?: Mailer
  limiter?: RateLimiter
}

type CodePurpose = 'signup' | 'login' | 'reset'

const CODE_TTL_MS = 10 * 60 * 1000
const CODE_COOLDOWN_MS = 60 * 1000
const CODE_WINDOW_MS = 60 * 60 * 1000
const MAX_CODES_PER_WINDOW = 5
const MAX_VERIFY_ATTEMPTS = 5
const CODE_KEEP_MS = 24 * 60 * 60 * 1000
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const CODE_PATTERN = /^\d{6}$/
const USERNAME_PATTERN = /^[a-z][a-z0-9_]{2,31}$/
const PASSWORD_MIN_LENGTH = 8
const PASSWORD_MAX_LENGTH = 200
const DISPLAY_NAME_MIN_LENGTH = 2
const DISPLAY_NAME_MAX_LENGTH = 30
const TITLE_MAX_LENGTH = 60
const MAX_INITIAL_MEMBERS = 200
const PRESENCE_TOUCH_MS = 30 * 1000
const FILE_NAME_MAX_LENGTH = 200
const CLIENT_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/
const REPORT_REASONS = ['spam', 'abuse', 'scam', 'impersonation', 'other']
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

function readEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const email = value.trim().toLowerCase()
  if (email.length > 254 || !EMAIL_PATTERN.test(email)) return null
  return email
}

function readCode(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number') return String(value).padStart(6, '0')
  return ''
}

function readPassword(value: unknown): string | null {
  if (typeof value !== 'string') return null
  if (value.length < PASSWORD_MIN_LENGTH || value.length > PASSWORD_MAX_LENGTH)
    return null
  if (value.trim().length === 0) return null
  return value
}

function readDisplayName(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const name = value.trim().replace(/\s+/g, ' ')
  if (
    name.length < DISPLAY_NAME_MIN_LENGTH ||
    name.length > DISPLAY_NAME_MAX_LENGTH
  )
    return null
  if (/[\u0000-\u001f\u007f]/.test(name)) return null
  return name
}

function readUsername(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const username = value
    .trim()
    .replace(/^@/, '')
    .toLowerCase()
  if (!USERNAME_PATTERN.test(username)) return null
  return username
}

function readTitle(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const title = value.trim().replace(/\s+/g, ' ')
  if (title.length < 1 || title.length > TITLE_MAX_LENGTH) return null
  if (/[\u0000-\u001f\u007f]/.test(title)) return null
  return title
}

const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/

/** Text of a text message: 1 to 2000 characters. */
function readMessageBody(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const body = value.replace(/\r\n/g, '\n').trim()
  if (body.length < 1 || body.length > MESSAGE_MAX_LENGTH) return null
  if (CONTROL_CHARS.test(body)) return null
  return body
}

/** Caption of a media message: empty allowed, up to 2000 characters. */
function readCaption(value: unknown): string | null {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') return null
  const body = value.replace(/\r\n/g, '\n').trim()
  if (body.length > MESSAGE_MAX_LENGTH) return null
  if (CONTROL_CHARS.test(body)) return null
  return body
}

function readFileName(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') return null
  const name = value
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/]/g, '_')
    .trim()
    .slice(0, FILE_NAME_MAX_LENGTH)
  return name || null
}

function readMemberIds(value: unknown, ownerId: string): string[] | null {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > MAX_INITIAL_MEMBERS) return null
  const ids: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0 || item.length > 64)
      return null
    if (item !== ownerId && !ids.includes(item)) ids.push(item)
  }
  return ids
}

function parseBody(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function onlyKeys(body: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(body).every((key) => keys.includes(key))
}

function normalizeMime(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const mime = value.split(';')[0]!.trim().toLowerCase()
  if (!mime || mime.length > 100 || !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(mime))
    return null
  return mime
}

function errorCode(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'code' in error) {
    return String((error as { code?: unknown }).code)
  }
  return undefined
}

function isUniqueViolation(error: unknown): boolean {
  return errorCode(error) === '23505'
}

/** Validates a media upload request against the per-kind limits. */
function validateMediaInput(
  kind: MediaKind,
  mimeType: string,
  sizeBytes: number,
  durationMs: number | null,
): string | null {
  const limit = MEDIA_LIMITS[kind]
  if (
    !Number.isInteger(sizeBytes) ||
    sizeBytes <= 0 ||
    sizeBytes > limit.maxBytes
  ) {
    return `The file is too large. The limit is ${Math.floor(limit.maxBytes / (1024 * 1024))} MB.`
  }
  if (limit.mimeTypes && !limit.mimeTypes.includes(mimeType))
    return `This file type is not allowed for ${kind}.`
  if (kind === 'avatar' && mimeType.startsWith('video/')) {
    if (
      durationMs === null ||
      !Number.isFinite(durationMs) ||
      durationMs <= 0 ||
      durationMs > 5000
    ) {
      return 'Video avatars must be 5 seconds or shorter.'
    }
  } else if (limit.maxDurationMs !== null) {
    if (
      durationMs === null ||
      !Number.isFinite(durationMs) ||
      durationMs <= 0 ||
      durationMs > limit.maxDurationMs
    ) {
      const seconds = Math.floor(limit.maxDurationMs / 1000)
      return `The ${kind} must be ${seconds} seconds or shorter.`
    }
  } else if (
    durationMs !== null &&
    (!Number.isFinite(durationMs) || durationMs < 0 || durationMs > 24 * 60 * 60_000)
  ) {
    return 'Send a valid duration.'
  }
  return null
}

export function createApp(deps: AppDeps) {
  const { core, hub } = deps
  const { db, storage, config } = core
  const mailer = deps.mailer ?? sendVerificationEmail
  const limiter = deps.limiter ?? new RateLimiter()
  const presenceTouched = new Map<string, number>()

  // Persist non-ephemeral realtime events per user so /api/sync can catch up.
  hub.setSink?.(async (userId, event) => {
    const row = await db.one<{ seq: string | number }>(
      'INSERT INTO user_events (user_id, event, created_at) VALUES ($1, $2, $3) RETURNING seq',
      [userId, JSON.stringify(event), Date.now()],
    )
    return row ? Number(row.seq) : null
  })

  const app = new Hono()

  // Every API route needs the Android app key and source. This is registered
  // before the first route so no endpoint can skip it.
  app.use('/api/*', async (c, next) => {
    const denied = checkApiAccess(config, c.req.raw.headers)
    if (denied)
      return c.json({ error: denied.error, code: denied.code }, denied.status)
    await next()
  })

  app.get('/api/health', (c) =>
    c.json({ ok: true, database: true, storage: storage.driver }),
  )

  app.use('/api/*', async (c, next) => {
    c.header('Cache-Control', 'private, no-store')
    await next()
  })

  const jsonLimit = bodyLimit({
    maxSize: 16 * 1024,
    onError: (c) => c.json({ error: 'Request is too large.' }, 413),
  })
  app.use('/api/*', async (c, next) => {
    // Signed local uploads carry the file bytes, not JSON.
    if (c.req.path === '/api/media/upload') return next()
    return jsonLimit(c, next)
  })

  const apiGuard: MiddlewareHandler = async (c, next) => {
    const path = c.req.path
    const signedRoute = path === '/api/media/upload' || path === '/api/media/file'
    if (
      !signedRoute &&
      !['GET', 'HEAD'].includes(c.req.method) &&
      !isAllowedRequestOrigin(c.req.raw)
    )
      return c.json({ error: 'Cross-origin request refused.' }, 403)
    await ensureSchema(db)
    await next()
  }
  app.use('/api/*', apiGuard)

  function isAllowedRequestOrigin(request: Request): boolean {
    if (request.headers.get('authorization')?.toLowerCase().startsWith('bearer '))
      return true
    const origin = request.headers.get('origin')
    const site = request.headers.get('sec-fetch-site')
    // Native apps (Android, iOS) send neither header. They cannot be the
    // target of a cross-site form post, so they pass.
    if (!origin && !site) return true
    if (config.appOrigin) return origin === config.appOrigin
    if (origin) {
      try {
        const url = new URL(origin)
        if (LOOPBACK.has(url.hostname)) return true
      } catch {
        return false
      }
    }
    return site === 'same-origin'
  }

  async function userView(session: AccountSession): Promise<User> {
    const row = await db.one<{ avatar_media_id: string | null }>(
      'SELECT avatar_media_id FROM users WHERE id = $1',
      [session.user.id],
    )
    let avatarUrl: string | null = null
    if (row?.avatar_media_id) {
      const media = await getMediaRow(db, row.avatar_media_id)
      if (media) avatarUrl = await mediaUrl(core, media, Date.now())
    }
    return { ...session.user, avatarUrl }
  }

  /**
   * Returns the signed-in account, or the error response to send. Every chat
   * feature needs a display name. `needPassword` also enforces the password
   * gate that keeps FChat messages readable without a password.
   */
  async function account(
    c: Context,
    needPassword = false,
  ): Promise<AccountSession | Response> {
    const session = await getAccountSession(db, c.req.raw)
    if (!session) return c.json({ error: 'Sign in to continue.' }, 401)
    const now = Date.now()
    const last = presenceTouched.get(session.user.id) ?? 0
    if (now - last > PRESENCE_TOUCH_MS) {
      presenceTouched.set(session.user.id, now)
      await db.run('UPDATE users SET last_seen_at = $1 WHERE id = $2', [
        now,
        session.user.id,
      ])
    }
    if (!session.user.displayName)
      return c.json(
        { error: 'Choose a display name first.', code: 'display_name_required' },
        403,
      )
    if (needPassword && !session.user.hasPassword)
      return c.json(
        {
          error: 'Create a password first to use FChat features.',
          code: 'password_required',
        },
        403,
      )
    return session
  }

  function limited(
    c: Context,
    key: string,
    limit: number,
    windowMs: number,
  ): Response | null {
    const wait = limiter.hit(key, limit, windowMs)
    if (wait === null) return null
    c.header('Retry-After', String(wait))
    return c.json(
      { error: 'Too many requests. Please slow down.', code: 'rate_limited' },
      429,
    )
  }

  function clientIp(c: Context): string {
    return (
      c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ||
      c.req.header('x-real-ip')?.trim() ||
      'local'
    )
  }

  async function notifyChat(
    chatId: string,
    event: Record<string, unknown>,
    excludeUserId?: string,
  ): Promise<void> {
    const ids = await listChatMemberIds(db, chatId)
    hub.push(
      excludeUserId ? ids.filter((id) => id !== excludeUserId) : ids,
      event,
    )
  }

  async function sendPasswordRequired(c: Context): Promise<Response> {
    return c.json(
      {
        error: 'Create a password first to use FChat features.',
        code: 'password_required',
      },
      403,
    )
  }

  /* ------------------------------------------------------------- Auth */

  /**
   * The 1-minute cooldown applies per email and delivery method: a code just
   * sent to an active device does not block asking for one by email, and the
   * other way round. The hourly cap stays per email.
   */
  async function checkSendLimit(
    email: string,
    now: number,
    delivery: 'email' | 'session' = 'email',
  ): Promise<{ error: string; retryAfter: number; code: string } | null> {
    const latest = await db.one<{ created_at: number }>(
      'SELECT created_at FROM verification_codes WHERE email = $1 AND delivery = $2 ORDER BY created_at DESC LIMIT 1',
      [email, delivery],
    )
    if (latest && now - latest.created_at < CODE_COOLDOWN_MS) {
      const retryAfter = Math.ceil(
        (CODE_COOLDOWN_MS - (now - latest.created_at)) / 1000,
      )
      return {
        error: `Wait ${retryAfter} seconds before you request another code.`,
        retryAfter,
        code: 'code_cooldown',
      }
    }
    const recent = await db.one<{ count: number }>(
      'SELECT COUNT(*) AS count FROM verification_codes WHERE email = $1 AND created_at > $2',
      [email, now - CODE_WINDOW_MS],
    )
    if (Number(recent?.count ?? 0) >= MAX_CODES_PER_WINDOW)
      return {
        error: 'Too many codes requested. Please try again later.',
        retryAfter: 3600,
        code: 'too_many_codes',
      }
    return null
  }

  async function consumeCodes(email: string, now: number): Promise<void> {
    await db.run(
      'UPDATE verification_codes SET consumed_at = $1 WHERE email = $2 AND consumed_at IS NULL',
      [now, email],
    )
  }

  /**
   * Stores a code. When the account has an active device, a login code goes
   * to that device as an FChat message and no email is sent.
   */
  async function issueCode(
    email: string,
    options: { purpose: CodePurpose; user: UserRow | null },
  ): Promise<
    | {
        ok: true
        body: {
          ok: true
          expiresIn: number
          deliveredTo: 'email' | 'session'
          devCode?: string
        }
      }
    | { ok: false; error: string }
  > {
    const now = Date.now()
    const code = generateCode()
    const codeHash = await hashCode(email, code)
    const deliveredToSession =
      options.user !== null && options.purpose === 'login'
    const delivery = deliveredToSession ? 'session' : 'email'
    await db.run(
      'UPDATE verification_codes SET consumed_at = $1 WHERE email = $2 AND consumed_at IS NULL',
      [now, email],
    )
    await db.run(
      'INSERT INTO verification_codes (id, email, code_hash, purpose, delivery, attempts, expires_at, created_at) VALUES ($1, $2, $3, $4, $5, 0, $6, $7)',
      [
        crypto.randomUUID(),
        email,
        codeHash,
        options.purpose,
        delivery,
        now + CODE_TTL_MS,
        now,
      ],
    )
    await db.run('DELETE FROM verification_codes WHERE created_at < $1', [
      now - CODE_KEEP_MS,
    ])
    let devCode: string | undefined
    if (deliveredToSession && options.user) {
      await addFchatMessage(
        db,
        options.user,
        `Login code: ${code}\nIt expires in 10 minutes. Enter it on the device where you are logging in.`,
        now,
      )
      hub.push([options.user.id], { type: 'chat.refresh' })
    } else {
      let mode: 'sent' | 'logged' = 'logged'
      try {
        mode = await mailer(config, email, code, options.purpose)
      } catch {
        await consumeCodes(email, now)
        return {
          ok: false,
          error: 'We could not send the code email. Please try again.',
        }
      }
      if (mode === 'logged' && config.devCodes) devCode = code
    }
    return {
      ok: true,
      body: {
        ok: true,
        expiresIn: CODE_TTL_MS / 1000,
        deliveredTo: delivery,
        ...(devCode ? { devCode } : {}),
      },
    }
  }

  type StartOutcome =
    | {
        ok: true
        body: {
          ok: true
          expiresIn: number
          deliveredTo: 'email' | 'session'
          devCode?: string
        }
      }
    | {
        ok: false
        status: 400 | 403 | 409 | 429 | 502
        error: string
        code?: string
        retryAfter?: string
        retryAfterSeconds?: number
      }

  type StartOptions = {
    delivery?: 'email' | 'session'
    password?: string
  }

  /** Reads the optional delivery choice and password from a start/resend body. */
  function readStartOptions(
    body: Record<string, unknown>,
  ): { ok: true; options: StartOptions } | { ok: false; error: string } {
    const options: StartOptions = {}
    if (body.delivery !== undefined) {
      if (body.delivery !== 'email' && body.delivery !== 'session')
        return { ok: false, error: 'delivery must be email or session.' }
      options.delivery = body.delivery
    }
    if (body.password !== undefined) {
      if (
        typeof body.password !== 'string' ||
        body.password.length > PASSWORD_MAX_LENGTH
      )
      return { ok: false, error: 'Send a valid password.' }
      options.password = body.password
    }
    return { ok: true, options }
  }

  /**
   * The one entry for signup and login. A new email gets a signup code by
   * email. A known email gets a login code:
   * - Default: on an active device when one exists, by email otherwise.
   * - `delivery: "email"`: always by email.
   * - Accounts without a password never need a password for an email code.
   * - Accounts with a password must prove it before an email code is sent.
   *   A code to an active device still needs no password.
   */
  async function startForRequest(
    raw: Request,
    email: string,
    requirePending: boolean,
    options: StartOptions = {},
  ): Promise<StartOutcome> {
    const now = Date.now()
    if (requirePending) {
      const pending = await db.one<{ id: string }>(
        'SELECT id FROM verification_codes WHERE email = $1 AND consumed_at IS NULL LIMIT 1',
        [email],
      )
      if (!pending)
        return { ok: false, status: 400, error: 'Request a code first.' }
    }
    const user = await db.one<UserRow>(
      `SELECT ${USER_COLUMNS} FROM users WHERE email = $1`,
      [email],
    )
    if (user) {
      const current = await getAccountSession(db, raw, now)
      if (current?.user.id === user.id)
        return { ok: false, status: 409, error: 'You are already logged in.' }
    }
    const activeDevice = user
      ? await hasActiveSession(db, user.id, now)
      : false
    const deliverToSession =
      user !== null && activeDevice && options.delivery !== 'email'
    const limit = await checkSendLimit(
      email,
      now,
      deliverToSession ? 'session' : 'email',
    )
    if (limit)
      return {
        ok: false,
        status: 429,
        error: limit.error,
        code: limit.code,
        retryAfter: String(limit.retryAfter),
        retryAfterSeconds: limit.retryAfter,
      }
    if (user && !deliverToSession && user.password_hash) {
      if (!options.password)
        return {
          ok: false,
          status: 403,
          error: 'Enter your password to get a code by email.',
          code: 'email_code_password_required',
        }
      if (!(await verifyPassword(options.password, user.password_hash)))
        return {
          ok: false,
          status: 403,
          error: 'The password is not correct.',
          code: 'password_incorrect',
        }
    }
    const issued = await issueCode(email, {
      purpose: user ? 'login' : 'signup',
      user: deliverToSession ? user : null,
    })
    return issued.ok
      ? { ok: true, body: issued.body }
      : {
          ok: false,
          status: 502,
          error: issued.error,
          code: 'email_send_failed',
        }
  }

  /** Checks a pending code and counts a wrong attempt. */
  async function checkCode(
    email: string,
    code: string,
    now: number,
    expectedPurpose?: CodePurpose,
  ): Promise<{ ok: true; purpose: CodePurpose } | { ok: false; error: string }> {
    const row = await db.one<VerificationCodeRow>(
      'SELECT id, email, code_hash, purpose, delivery, attempts, expires_at, consumed_at, created_at FROM verification_codes WHERE email = $1 AND consumed_at IS NULL ORDER BY created_at DESC LIMIT 1',
      [email],
    )
    if (!row || row.expires_at <= now)
      return {
        ok: false,
        error: 'This code is invalid or expired. Request a new one.',
      }
    if (expectedPurpose && row.purpose !== expectedPurpose)
      return {
        ok: false,
        error: 'This code is invalid or expired. Request a new one.',
      }
    if (row.attempts >= MAX_VERIFY_ATTEMPTS)
      return { ok: false, error: 'Too many attempts. Request a new code.' }
    const expected = await hashCode(email, code)
    if (!timingSafeEqual(expected, row.code_hash)) {
      await db.run(
        'UPDATE verification_codes SET attempts = attempts + 1 WHERE id = $1',
        [row.id],
      )
      return { ok: false, error: 'The code is not correct.' }
    }
    return { ok: true, purpose: row.purpose }
  }

  app.post('/api/auth/start', async (c) => {
    const blocked = limited(c, `auth:${clientIp(c)}`, 20, 10 * 60_000)
    if (blocked) return blocked
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['email', 'delivery', 'password']))
      return c.json({ error: 'Send an email address.' }, 400)
    const email = readEmail(body.email)
    if (!email) return c.json({ error: 'Enter a valid email address.' }, 400)
    const parsed = readStartOptions(body)
    if (!parsed.ok) return c.json({ error: parsed.error }, 400)
    const outcome = await startForRequest(
      c.req.raw,
      email,
      false,
      parsed.options,
    )
    if (!outcome.ok)
      return c.json(
        {
          error: outcome.error,
          ...(outcome.code ? { code: outcome.code } : {}),
          ...(outcome.retryAfterSeconds
            ? { retryAfter: outcome.retryAfterSeconds }
            : {}),
        },
        outcome.status,
        outcome.retryAfter ? { 'Retry-After': outcome.retryAfter } : undefined,
      )
    return c.json(outcome.body)
  })

  app.post('/api/auth/resend', async (c) => {
    const blocked = limited(c, `auth:${clientIp(c)}`, 20, 10 * 60_000)
    if (blocked) return blocked
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['email', 'delivery', 'password']))
      return c.json({ error: 'Send an email address.' }, 400)
    const email = readEmail(body.email)
    if (!email) return c.json({ error: 'Enter a valid email address.' }, 400)
    const parsed = readStartOptions(body)
    if (!parsed.ok) return c.json({ error: parsed.error }, 400)
    const outcome = await startForRequest(
      c.req.raw,
      email,
      true,
      parsed.options,
    )
    if (!outcome.ok)
      return c.json(
        {
          error: outcome.error,
          ...(outcome.code ? { code: outcome.code } : {}),
          ...(outcome.retryAfterSeconds
            ? { retryAfter: outcome.retryAfterSeconds }
            : {}),
        },
        outcome.status,
        outcome.retryAfter ? { 'Retry-After': outcome.retryAfter } : undefined,
      )
    return c.json(outcome.body)
  })

  app.post('/api/auth/verify', async (c) => {
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['email', 'code']))
      return c.json({ error: 'Send an email and a code.' }, 400)
    const email = readEmail(body.email)
    const code = readCode(body.code)
    if (!email) return c.json({ error: 'Enter a valid email address.' }, 400)
    if (!CODE_PATTERN.test(code))
      return c.json({ error: 'Enter the 6-digit code.' }, 400)
    const now = Date.now()
    const checked = await checkCode(email, code, now)
    if (!checked.ok) return c.json({ error: checked.error }, 400)
    if (checked.purpose === 'reset')
      return c.json(
        { error: 'Use this code on the password reset screen.' },
        400,
      )
    const userAgent = c.req.header('user-agent')?.slice(0, 200) ?? null

    if (checked.purpose === 'signup') {
      const existing = await db.one<{ id: string }>(
        'SELECT id FROM users WHERE email = $1',
        [email],
      )
      if (existing) {
        await consumeCodes(email, now)
        return c.json({ error: 'An account with this email already exists.' }, 409)
      }
      const newUser = { id: crypto.randomUUID(), email, created_at: now }
      try {
        await db.transaction(async (tx) => {
          await tx.run(
            'INSERT INTO users (id, email, email_verified_at, created_at) VALUES ($1, $2, $3, $4)',
            [newUser.id, email, now, now],
          )
          await tx.run(
            'UPDATE verification_codes SET consumed_at = $1 WHERE email = $2 AND consumed_at IS NULL',
            [now, email],
          )
        })
      } catch (error) {
        if (isUniqueViolation(error))
          return c.json({ error: 'An account with this email already exists.' }, 409)
        throw error
      }
      await ensureUserChats(db, newUser, now)
      const session = await createSession(db, newUser.id, now, userAgent)
      c.header('Set-Cookie', sessionCookie(session.token, c.req.raw))
      return c.json(
        {
          user: mapUser({
            id: newUser.id,
            email,
            email_verified_at: now,
            display_name: null,
            username: null,
            last_seen_at: null,
            password_hash: null,
            password_set_at: null,
            avatar_media_id: null,
            discoverable: true,
            dm_policy: 'everyone',
            bio: null,
            emoji_status: null,
            created_at: now,
          }),
          token: session.token,
          expiresAt: session.expiresAt,
          created: true,
        },
        201,
      )
    }

    const user = await db.one<UserRow>(
      `SELECT ${USER_COLUMNS} FROM users WHERE email = $1`,
      [email],
    )
    if (!user) {
      await consumeCodes(email, now)
      return c.json({ error: 'No account with this email.' }, 404)
    }
    await consumeCodes(email, now)
    const session = await createSession(db, user.id, now, userAgent)
    c.header('Set-Cookie', sessionCookie(session.token, c.req.raw))
    try {
      await db.run(
        'INSERT INTO security_log (id, user_id, event, ip, user_agent, details, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
        [
          crypto.randomUUID(),
          user.id,
          'login',
          clientIp(c),
          userAgent,
          JSON.stringify({ sessionId: session.id }),
          now,
        ],
      )
      hub.push([user.id], {
        type: 'security.login',
        sessionId: session.id,
        userAgent,
        ip: clientIp(c),
        createdAt: now,
      })
    } catch {
      // Security logging is best effort.
    }
    const view = await userView({
      sessionId: session.id,
      user: mapUser(user),
      token: session.token,
      passwordHash: user.password_hash,
    })
    return c.json({
      user: view,
      token: session.token,
      expiresAt: session.expiresAt,
      created: false,
    })
  })

  app.post('/api/auth/password/reset/start', async (c) => {
    const blocked = limited(c, `auth:${clientIp(c)}`, 20, 10 * 60_000)
    if (blocked) return blocked
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['email']))
      return c.json({ error: 'Send an email address.' }, 400)
    const email = readEmail(body.email)
    if (!email) return c.json({ error: 'Enter a valid email address.' }, 400)
    const now = Date.now()
    const user = await db.one<UserRow>(
      `SELECT ${USER_COLUMNS} FROM users WHERE email = $1`,
      [email],
    )
    // The answer is the same for unknown emails so the endpoint does not
    // reveal which emails have accounts.
    const generic = {
      ok: true as const,
      expiresIn: CODE_TTL_MS / 1000,
      deliveredTo: 'email' as const,
    }
    if (!user || !user.password_hash) return c.json(generic)
    const limit = await checkSendLimit(email, now)
    if (limit)
      return c.json(
        { error: limit.error },
        429,
        { 'Retry-After': String(limit.retryAfter) },
      )
    const issued = await issueCode(email, { purpose: 'reset', user: null })
    if (!issued.ok) return c.json({ error: issued.error }, 502)
    return c.json({ ...generic, ...(issued.body.devCode ? { devCode: issued.body.devCode } : {}) })
  })

  app.post('/api/auth/password/reset/verify', async (c) => {
    const blocked = limited(c, `auth:${clientIp(c)}`, 30, 10 * 60_000)
    if (blocked) return blocked
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['email', 'code', 'password']))
      return c.json({ error: 'Send the code and a new password.' }, 400)
    const email = readEmail(body.email)
    const code = readCode(body.code)
    const password = readPassword(body.password)
    if (!email) return c.json({ error: 'Enter a valid email address.' }, 400)
    if (!CODE_PATTERN.test(code))
      return c.json({ error: 'Enter the 6-digit code.' }, 400)
    if (!password)
      return c.json(
        { error: `Use at least ${PASSWORD_MIN_LENGTH} characters for your password.` },
        400,
      )
    const now = Date.now()
    const checked = await checkCode(email, code, now, 'reset')
    if (!checked.ok) return c.json({ error: checked.error }, 400)
    const user = await db.one<UserRow>(
      `SELECT ${USER_COLUMNS} FROM users WHERE email = $1`,
      [email],
    )
    if (!user) {
      await consumeCodes(email, now)
      return c.json({ error: 'No account with this email.' }, 404)
    }
    const hash = await hashPassword(password)
    await db.run(
      'UPDATE users SET password_hash = $1, password_set_at = $2 WHERE id = $3',
      [hash, now, user.id],
    )
    await consumeCodes(email, now)
    await revokeAllSessions(db, user.id, now)
    hub.closeUser?.(user.id)
    c.header('Set-Cookie', clearSessionCookie(c.req.raw))
    return c.json({ ok: true })
  })

  app.post('/api/auth/display-name', async (c) => {
    const session = await getAccountSession(db, c.req.raw)
    if (!session) return c.json({ error: 'Sign in to continue.' }, 401)
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['displayName']))
      return c.json({ error: 'Send a display name.' }, 400)
    const displayName = readDisplayName(body.displayName)
    if (!displayName)
      return c.json(
        {
          error: `Use ${DISPLAY_NAME_MIN_LENGTH} to ${DISPLAY_NAME_MAX_LENGTH} characters for your display name.`,
        },
        400,
      )
    await db.run('UPDATE users SET display_name = $1 WHERE id = $2', [
      displayName,
      session.user.id,
    ])
    session.user = { ...session.user, displayName }
    return c.json({ user: await userView(session) })
  })

  app.post('/api/auth/username', async (c) => {
    const session = await account(c)
    if (session instanceof Response) return session
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['username']))
      return c.json({ error: 'Send a username.' }, 400)
    const username = readUsername(body.username)
    if (!username)
      return c.json(
        {
          error:
            'Use 3 to 32 characters. Start with a letter. Use only letters, numbers and _.',
        },
        400,
      )
    try {
      await db.run('UPDATE users SET username = $1 WHERE id = $2', [
        username,
        session.user.id,
      ])
    } catch (error) {
      if (isUniqueViolation(error))
        return c.json({ error: 'This username is taken.' }, 409)
      throw error
    }
    session.user = { ...session.user, username }
    return c.json({ user: await userView(session) })
  })

  app.post('/api/auth/password', async (c) => {
    const session = await getAccountSession(db, c.req.raw)
    if (!session) return c.json({ error: 'Sign in to continue.' }, 401)
    if (session.user.hasPassword)
      return c.json({ error: 'This account already has a password.' }, 409)
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['password']))
      return c.json({ error: 'Send a password.' }, 400)
    const password = readPassword(body.password)
    if (!password)
      return c.json(
        { error: `Use at least ${PASSWORD_MIN_LENGTH} characters for your password.` },
        400,
      )
    const hash = await hashPassword(password)
    const now = Date.now()
    await db.run(
      'UPDATE users SET password_hash = $1, password_set_at = $2 WHERE id = $3',
      [hash, now, session.user.id],
    )
    session.user = { ...session.user, hasPassword: true }
    return c.json({ user: await userView(session) })
  })

  app.post('/api/auth/password/change', async (c) => {
    const session = await account(c)
    if (session instanceof Response) return session
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['currentPassword', 'newPassword']))
      return c.json({ error: 'Send your current and new password.' }, 400)
    if (typeof body.currentPassword !== 'string')
      return c.json({ error: 'Send your current password.' }, 400)
    const password = readPassword(body.newPassword)
    if (!password)
      return c.json(
        { error: `Use at least ${PASSWORD_MIN_LENGTH} characters for your password.` },
        400,
      )
    const blocked = limited(c, `pwchange:${session.user.id}`, 10, 15 * 60_000)
    if (blocked) return blocked
    if (!(await verifyPassword(body.currentPassword, session.passwordHash)))
      return c.json({ error: 'The current password is not correct.' }, 403)
    const hash = await hashPassword(password)
    await db.run(
      'UPDATE users SET password_hash = $1, password_set_at = $2 WHERE id = $3',
      [hash, Date.now(), session.user.id],
    )
    await revokeOtherSessions(db, session.user.id, session.token)
    return c.json({ ok: true, user: await userView(session) })
  })

  app.get('/api/auth/me', async (c) => {
    const session = await getAccountSession(db, c.req.raw)
    if (!session) return c.json({ error: 'Sign in to continue.' }, 401)
    return c.json({ user: await userView(session) })
  })

  app.get('/api/session', async (c) => {
    const session = await getAccountSession(db, c.req.raw)
    return c.json({
      user: session ? await userView(session) : null,
      mode: 'accounts',
      database: true,
    })
  })

  app.post('/api/auth/logout', async (c) => {
    const token = readRequestToken(c.req.raw)
    if (token) await revokeSession(db, token)
    c.header('Set-Cookie', clearSessionCookie(c.req.raw))
    return c.json({ ok: true })
  })

  app.post('/api/auth/logout-all', async (c) => {
    const session = await getAccountSession(db, c.req.raw)
    if (!session) return c.json({ error: 'Sign in to continue.' }, 401)
    await revokeAllSessions(db, session.user.id)
    hub.closeUser?.(session.user.id)
    c.header('Set-Cookie', clearSessionCookie(c.req.raw))
    return c.json({ ok: true })
  })

  app.get('/api/auth/sessions', async (c) => {
    const session = await getAccountSession(db, c.req.raw)
    if (!session) return c.json({ error: 'Sign in to continue.' }, 401)
    return c.json({
      sessions: await listSessions(db, session.user.id, session.sessionId),
    })
  })

  app.delete('/api/auth/sessions/:id', async (c) => {
    const session = await getAccountSession(db, c.req.raw)
    if (!session) return c.json({ error: 'Sign in to continue.' }, 401)
    const sessionId = c.req.param('id')
    const changed = await db.run(
      'UPDATE sessions SET revoked_at = $1 WHERE id = $2 AND user_id = $3 AND revoked_at IS NULL',
      [Date.now(), sessionId, session.user.id],
    )
    if (changed === 0) return c.json({ error: 'Session not found.' }, 404)
    if (sessionId === session.sessionId)
      c.header('Set-Cookie', clearSessionCookie(c.req.raw))
    return c.json({ ok: true })
  })

  app.post('/api/auth/avatar', async (c) => {
    const session = await getAccountSession(db, c.req.raw)
    if (!session) return c.json({ error: 'Sign in to continue.' }, 401)
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['mediaId']) || typeof body.mediaId !== 'string')
      return c.json({ error: 'Send an avatar image.' }, 400)
    const media = await getMediaRow(db, body.mediaId)
    if (!media || media.owner_id !== session.user.id || media.kind !== 'avatar')
      return c.json({ error: 'Avatar image not found.' }, 404)
    if (isMediaGone(media, Date.now()) || !(await verifyMediaUploaded(core, media)))
      return c.json({ error: 'Upload the avatar image first.' }, 400)
    const old = await db.one<{ avatar_media_id: string | null }>(
      'SELECT avatar_media_id FROM users WHERE id = $1',
      [session.user.id],
    )
    await db.run('UPDATE users SET avatar_media_id = $1 WHERE id = $2', [
      media.id,
      session.user.id,
    ])
    if (old?.avatar_media_id && old.avatar_media_id !== media.id)
      await removeMedia(core, old.avatar_media_id, Date.now())
    return c.json({ user: await userView(session) })
  })

  app.delete('/api/auth/avatar', async (c) => {
    const session = await getAccountSession(db, c.req.raw)
    if (!session) return c.json({ error: 'Sign in to continue.' }, 401)
    const old = await db.one<{ avatar_media_id: string | null }>(
      'SELECT avatar_media_id FROM users WHERE id = $1',
      [session.user.id],
    )
    await db.run('UPDATE users SET avatar_media_id = NULL WHERE id = $1', [
      session.user.id,
    ])
    await removeMedia(core, old?.avatar_media_id ?? null, Date.now())
    return c.json({ user: await userView(session) })
  })

  app.patch('/api/settings', async (c) => {
    const session = await account(c, true)
    if (session instanceof Response) return session
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['discoverable', 'dmPolicy']))
      return c.json({ error: 'Send privacy settings.' }, 400)
    const hasDiscoverable = body.discoverable !== undefined
    const hasDmPolicy = body.dmPolicy !== undefined
    if (!hasDiscoverable && !hasDmPolicy)
      return c.json({ error: 'Send privacy settings.' }, 400)
    if (hasDiscoverable && typeof body.discoverable !== 'boolean')
      return c.json({ error: 'discoverable must be true or false.' }, 400)
    if (
      hasDmPolicy &&
      body.dmPolicy !== 'everyone' &&
      body.dmPolicy !== 'contacts'
    )
      return c.json({ error: 'dmPolicy must be everyone or contacts.' }, 400)
    if (hasDiscoverable) {
      await db.run('UPDATE users SET discoverable = $1 WHERE id = $2', [
        body.discoverable,
        session.user.id,
      ])
      session.user = {
        ...session.user,
        discoverable: body.discoverable as boolean,
      }
    }
    if (hasDmPolicy) {
      await db.run('UPDATE users SET dm_policy = $1 WHERE id = $2', [
        body.dmPolicy,
        session.user.id,
      ])
      session.user = {
        ...session.user,
        dmPolicy: body.dmPolicy as User['dmPolicy'],
      }
    }
    return c.json({ user: await userView(session) })
  })

  app.delete('/api/auth/account', async (c) => {
    const session = await getAccountSession(db, c.req.raw)
    if (!session) return c.json({ error: 'Sign in to continue.' }, 401)
    const body = parseBody(await c.req.json().catch(() => null))
    if (session.user.hasPassword) {
      const password =
        body && typeof body.password === 'string' ? body.password : ''
      if (!(await verifyPassword(password, session.passwordHash)))
        return c.json({ error: 'The password is not correct.' }, 403)
    }
    await purgeAccount(core, session.user.id, Date.now())
    hub.closeUser?.(session.user.id)
    c.header('Set-Cookie', clearSessionCookie(c.req.raw))
    return c.json({ ok: true })
  })

  async function deleteAccountData(userId: string): Promise<void> {
    const now = Date.now()
    const owned = await db.query<{ id: string; kind: string }>(
      'SELECT id, kind FROM chats WHERE user_id = $1',
      [userId],
    )
    for (const chat of owned) {
      if (chat.kind === 'fchat' || chat.kind === 'saved' || chat.kind === 'group' || chat.kind === 'channel' || chat.kind === 'direct') {
        await deleteChatData(core, chat.id, now)
      }
    }
    // Messages the user sent in chats owned by other people become deleted.
    const sent = await db.query<{ id: string; chat_id: string }>(
      'SELECT id, chat_id FROM messages WHERE sender_id = $1 AND deleted_at IS NULL',
      [userId],
    )
    for (const row of sent) await deleteMessageById(core, row.id, row.chat_id, now)
    await db.run('DELETE FROM reactions WHERE user_id = $1', [userId])
    await db.run(
      'DELETE FROM contacts WHERE owner_id = $1 OR contact_id = $1',
      [userId],
    )
    await db.run(
      'DELETE FROM blocks WHERE blocker_id = $1 OR blocked_id = $1',
      [userId],
    )
    await db.run('DELETE FROM chat_members WHERE user_id = $1', [userId])
    await db.run('DELETE FROM chat_bans WHERE user_id = $1', [userId])
    await db.run('DELETE FROM sessions WHERE user_id = $1', [userId])
    const user = await db.one<{ email: string }>(
      'SELECT email FROM users WHERE id = $1',
      [userId],
    )
    if (user)
      await db.run('DELETE FROM verification_codes WHERE email = $1', [
        user.email,
      ])
    const media = await db.query<MediaRow>(
      `SELECT id, owner_id, kind, mime_type, size_bytes, file_name, duration_ms, width, height, storage_key, status, expires_at, deleted_at, created_at
       FROM media WHERE owner_id = $1 AND deleted_at IS NULL`,
      [userId],
    )
    for (const row of media) await deleteMediaRecord(core, row, now)
    await db.run('DELETE FROM media WHERE owner_id = $1', [userId])
    await db.run('DELETE FROM users WHERE id = $1', [userId])
  }

  // Realtime WebSocket. Web sends the session cookie; mobile sends ?token=.
  // The actual upgrade is handled by the HTTP server (see index.ts).
  app.get('/api/ws', async (c) => {
    const url = new URL(c.req.url)
    const token =
      readRequestToken(c.req.raw) || url.searchParams.get('token') || ''
    if (!token) return c.json({ error: 'Sign in to continue.' }, 401)
    const session = await getSessionByToken(db, token)
    if (!session) return c.json({ error: 'Sign in to continue.' }, 401)
    if (!session.user.displayName)
      return c.json(
        { error: 'Choose a display name first.', code: 'display_name_required' },
        403,
      )
    return c.json({ error: 'Expected a WebSocket upgrade.' }, 426)
  })

  /* ------------------------------------------------------------ Media */

  app.post('/api/media', async (c) => {
    const raw = parseBody(await c.req.json().catch(() => null))
    const kindValue = raw?.kind
    const isAvatar = kindValue === 'avatar'
    const session = await account(c, !isAvatar)
    if (session instanceof Response) return session
    if (
      !raw ||
      !onlyKeys(raw, [
        'kind',
        'mimeType',
        'sizeBytes',
        'fileName',
        'durationMs',
        'width',
        'height',
      ])
    )
      return c.json({ error: 'Send the file details.' }, 400)
    const kind = raw.kind as MediaKind
    if (!Object.prototype.hasOwnProperty.call(MEDIA_LIMITS, kind))
      return c.json({ error: 'Choose a valid media kind.' }, 400)
    const mimeType = normalizeMime(raw.mimeType)
    if (!mimeType) return c.json({ error: 'Send a valid file type.' }, 400)
    if (
      typeof raw.sizeBytes !== 'number' ||
      !Number.isInteger(raw.sizeBytes)
    )
      return c.json({ error: 'Send the file size.' }, 400)
    const sizeBytes = raw.sizeBytes
    let durationMs: number | null = null
    if (raw.durationMs !== undefined && raw.durationMs !== null) {
      if (typeof raw.durationMs !== 'number')
        return c.json({ error: 'Send a valid duration.' }, 400)
      durationMs = Math.round(raw.durationMs)
    }
    const fileName = readFileName(raw.fileName)
    if (raw.fileName !== undefined && raw.fileName !== null && !fileName)
      return c.json({ error: 'Send a valid file name.' }, 400)
    const readDim = (value: unknown): number | null | 'bad' => {
      if (value === undefined || value === null) return null
      if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0 || value > 20_000)
        return 'bad'
      return value
    }
    const width = readDim(raw.width)
    const height = readDim(raw.height)
    if (width === 'bad' || height === 'bad')
      return c.json({ error: 'Send a valid image size.' }, 400)

    const invalid = validateMediaInput(kind, mimeType, sizeBytes, durationMs)
    if (invalid) return c.json({ error: invalid }, 400)

    const blocked = limited(c, `media:${session.user.id}`, 30, 60_000)
    if (blocked) return blocked
    const now = Date.now()
    if (!isAvatar) {
      const daily = await dailyUploadBytes(db, session.user.id, now)
      if (daily + sizeBytes > config.userDailyUploadBytes)
        return c.json(
          {
            error: 'You reached the daily upload limit. Try again tomorrow.',
            code: 'upload_limit',
          },
          429,
        )
    }
    const active = await activeMediaBytes(db, session.user.id, now)
    if (active + sizeBytes > config.userMediaQuotaBytes)
      return c.json(
        {
          error:
            'Your storage is full. Delete some media, or wait for old media to expire.',
          code: 'quota_exceeded',
        },
        403,
      )
    const created = await createMediaRow(
      core,
      session.user.id,
      { kind, mimeType, sizeBytes, fileName, durationMs, width, height },
      now,
    )
    return c.json(
      {
        media: {
          id: created.upload.id,
          kind: created.upload.kind,
          uploadUrl: created.upload.uploadUrl,
          uploadMethod: created.upload.uploadMethod,
          uploadHeaders: created.upload.uploadHeaders,
          expiresAt: created.upload.expiresAt,
        },
      },
      201,
    )
  })

  // Local storage driver only: signed upload link and file download link.
  app.put('/api/media/upload', async (c) => {
    if (!(storage instanceof LocalStorage))
      return c.json({ error: 'Endpoint not found.' }, 404)
    const length = Number(c.req.header('content-length') ?? 0)
    if (length > 30 * 1024 * 1024)
      return c.json({ error: 'Request is too large.' }, 413)
    const body = await c.req.arrayBuffer()
    if (body.byteLength > 30 * 1024 * 1024)
      return c.json({ error: 'Request is too large.' }, 413)
    const outcome = await storage.upload(
      new URL(c.req.url).searchParams,
      body,
      Date.now(),
    )
    if (outcome.status !== 200)
      return c.json({ error: outcome.error ?? 'Upload failed.' }, outcome.status as 400)
    return c.json({ ok: true, sizeBytes: outcome.size })
  })

  app.get('/api/media/file', async (c) => {
    if (!(storage instanceof LocalStorage))
      return c.json({ error: 'Endpoint not found.' }, 404)
    const outcome = await storage.read(
      new URL(c.req.url).searchParams,
      Date.now(),
    )
    if (!('data' in outcome))
      return c.json({ error: outcome.error }, outcome.status as 400)
    const safeName = outcome.fileName
      ? `inline; filename*=UTF-8''${encodeURIComponent(outcome.fileName)}`
      : 'inline'
    return new Response(new Uint8Array(outcome.data), {
      status: 200,
      headers: {
        'Content-Type': outcome.mimeType,
        'Content-Disposition': safeName,
        'Cache-Control': 'private, max-age=3600',
      },
    })
  })

  app.get('/api/media/:id/url', async (c) => {
    const session = await account(c)
    if (session instanceof Response) return session
    const media = await getMediaRow(db, c.req.param('id'))
    if (!media) return c.json({ error: 'File not found.' }, 404)
    if (media.owner_id !== session.user.id) {
      if (media.kind === 'sticker') {
        if (!session.user.hasPassword) return sendPasswordRequired(c)
      } else {
        const access = await db.one<{ kind: string }>(
          `SELECT c.kind FROM messages m
           JOIN chat_members cm ON cm.chat_id = m.chat_id AND cm.user_id = $2
           JOIN chats c ON c.id = m.chat_id
           WHERE m.media_id = $1 AND m.deleted_at IS NULL LIMIT 1`,
          [media.id, session.user.id],
        )
        if (!access) return c.json({ error: 'File not found.' }, 404)
        if (access.kind !== FCHAT_KIND && !session.user.hasPassword)
          return sendPasswordRequired(c)
      }
    }
    const now = Date.now()
    const url = await mediaUrl(core, media, now)
    if (!url)
      return c.json(
        { error: 'This file has expired.', code: 'media_expired' },
        410,
      )
    return c.json({ url, expiresAt: media.expires_at })
  })

  /* ---------------------------------------------------------- Contacts */

  app.get('/api/contacts', async (c) => {
    const session = await account(c, true)
    if (session instanceof Response) return session
    const contacts = await listContacts(core, session.user.id, Date.now())
    return c.json({ contacts })
  })

  app.post('/api/contacts', async (c) => {
    const session = await account(c, true)
    if (session instanceof Response) return session
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['email']))
      return c.json({ error: 'Send an email address.' }, 400)
    const email = readEmail(body.email)
    if (!email) return c.json({ error: 'Enter a valid email address.' }, 400)
    const target = await db.one<{
      id: string
      email: string
      display_name: string | null
      username: string | null
      last_seen_at: number | null
    }>(
      'SELECT id, email, display_name, username, last_seen_at FROM users WHERE email = $1',
      [email],
    )
    if (!target) return c.json({ error: 'No account with this email.' }, 404)
    if (target.id === session.user.id)
      return c.json({ error: 'You cannot add yourself as a contact.' }, 400)
    const added = await addContact(db, session.user.id, target.id, Date.now())
    if (!added)
      return c.json({ error: 'This person is already a contact.' }, 409)
    return c.json(
      {
        contact: {
          id: target.id,
          email: target.email,
          displayName: target.display_name,
          username: target.username,
          lastSeenAt: target.last_seen_at,
          avatarUrl: null,
        },
      },
      201,
    )
  })

  app.delete('/api/contacts/:id', async (c) => {
    const session = await account(c, true)
    if (session instanceof Response) return session
    await removeContact(db, session.user.id, c.req.param('id'))
    return c.json({ ok: true })
  })

  /* ----------------------------------------------- People / blocking */

  app.get('/api/users/search', async (c) => {
    const session = await account(c, true)
    if (session instanceof Response) return session
    const blocked = limited(c, `search:${session.user.id}`, 60, 60_000)
    if (blocked) return blocked
    const query = (c.req.query('q') ?? '')
      .trim()
      .replace(/^@/, '')
      .toLowerCase()
    if (!query) return c.json({ users: [] })
    if (query.length > 32)
      return c.json({ error: 'The search text is too long.' }, 400)
    const users = await searchUsersByUsername(
      core,
      session.user.id,
      query,
      Date.now(),
    )
    return c.json({ users })
  })

  app.get('/api/blocks', async (c) => {
    const session = await account(c, true)
    if (session instanceof Response) return session
    const rows = await db.query<{
      id: string
      display_name: string | null
      username: string | null
      created_at: number
    }>(
      `SELECT u.id, u.display_name, u.username, b.created_at
       FROM blocks b JOIN users u ON u.id = b.blocked_id
       WHERE b.blocker_id = $1 ORDER BY b.created_at DESC`,
      [session.user.id],
    )
    return c.json({
      blocks: rows.map((row) => ({
        id: row.id,
        displayName: row.display_name,
        username: row.username,
        blockedAt: row.created_at,
      })),
    })
  })

  app.post('/api/blocks', async (c) => {
    const session = await account(c, true)
    if (session instanceof Response) return session
    const body = parseBody(await c.req.json().catch(() => null))
    if (
      !body ||
      !onlyKeys(body, ['userId']) ||
      typeof body.userId !== 'string' ||
      !body.userId
    )
      return c.json({ error: 'Send a user.' }, 400)
    if (body.userId === session.user.id)
      return c.json({ error: 'You cannot block yourself.' }, 400)
    const target = await db.one<{ id: string }>(
      'SELECT id FROM users WHERE id = $1',
      [body.userId],
    )
    if (!target) return c.json({ error: 'User not found.' }, 404)
    await addBlockSafe(session.user.id, body.userId)
    return c.json({ ok: true }, 201)
  })

  app.delete('/api/blocks/:userId', async (c) => {
    const session = await account(c, true)
    if (session instanceof Response) return session
    await db.run(
      'DELETE FROM blocks WHERE blocker_id = $1 AND blocked_id = $2',
      [session.user.id, c.req.param('userId')],
    )
    return c.json({ ok: true })
  })

  async function addBlockSafe(blockerId: string, blockedId: string) {
    await db.run(
      'INSERT INTO blocks (blocker_id, blocked_id, created_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [blockerId, blockedId, Date.now()],
    )
  }

  app.post('/api/reports', async (c) => {
    const session = await account(c, true)
    if (session instanceof Response) return session
    const blocked = limited(c, `report:${session.user.id}`, 10, 60 * 60_000)
    if (blocked) return blocked
    const body = parseBody(await c.req.json().catch(() => null))
    if (
      !body ||
      !onlyKeys(body, ['targetType', 'targetId', 'reason', 'note']) ||
      typeof body.targetId !== 'string' ||
      !body.targetId
    )
      return c.json({ error: 'Send a report.' }, 400)
    const targetType = body.targetType
    if (
      targetType !== 'message' &&
      targetType !== 'chat' &&
      targetType !== 'user'
    )
      return c.json({ error: 'Choose what you report.' }, 400)
    if (typeof body.reason !== 'string' || !REPORT_REASONS.includes(body.reason))
      return c.json({ error: 'Choose a reason.' }, 400)
    let note: string | null = null
    if (body.note !== undefined && body.note !== null) {
      if (
        typeof body.note !== 'string' ||
        body.note.length > 500 ||
        CONTROL_CHARS.test(body.note)
      )
        return c.json({ error: 'Keep the note under 500 characters.' }, 400)
      note = body.note.trim() || null
    }
    if (targetType === 'message') {
      const row = await getMessageRow(db, body.targetId)
      if (!row) return c.json({ error: 'Message not found.' }, 404)
      const membership = await getMembership(db, row.chat_id, session.user.id)
      if (!membership) return c.json({ error: 'Message not found.' }, 404)
    } else if (targetType === 'chat') {
      const row = await getChatRow(db, body.targetId)
      if (!row) return c.json({ error: 'Chat not found.' }, 404)
    } else {
      const row = await db.one<{ id: string }>(
        'SELECT id FROM users WHERE id = $1',
        [body.targetId],
      )
      if (!row) return c.json({ error: 'User not found.' }, 404)
    }
    const id = crypto.randomUUID()
    await db.run(
      'INSERT INTO reports (id, reporter_id, target_type, target_id, reason, note, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [id, session.user.id, targetType, body.targetId, body.reason, note, Date.now()],
    )
    return c.json({ ok: true, id }, 201)
  })

  /* --------------------------------------------------------------- Chats */

  app.get('/api/chats', async (c) => {
    const session = await account(c)
    if (session instanceof Response) return session
    const chats = await listChats(core, session.user, Date.now())
    const archivedFilter = c.req.query('archived')
    const visible = chats.filter((chat) => {
      if (archivedFilter === 'only') return chat.archived
      if (archivedFilter === 'exclude') return !chat.archived
      return true
    })
    // Without a password the user only sees FChat messages.
    return c.json({
      chats: session.user.hasPassword
        ? visible
        : visible.filter((chat) => chat.kind === FCHAT_KIND),
    })
  })

  app.post('/api/chats/direct', async (c) => {
    const session = await account(c, true)
    if (session instanceof Response) return session
    const blocked = limited(c, `direct:${session.user.id}`, 60, 60_000)
    if (blocked) return blocked
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['userId']))
      return c.json({ error: 'Send a user.' }, 400)
    if (typeof body.userId !== 'string' || !body.userId)
      return c.json({ error: 'Send a user.' }, 400)
    if (body.userId === session.user.id)
      return c.json({ error: 'You cannot start a chat with yourself.' }, 400)
    const targetUser = await db.one<UserRow>(
      `SELECT ${USER_COLUMNS} FROM users WHERE id = $1`,
      [body.userId],
    )
    let targetId: string
    if (targetUser) {
      targetId = targetUser.id
      if (await isBlockedBetween(db, session.user.id, targetUser.id))
        return c.json({ error: 'You cannot message this person.' }, 403)
      if (
        targetUser.dm_policy === 'contacts' &&
        !(await isContact(db, targetUser.id, session.user.id))
      )
        return c.json(
          { error: 'This person accepts messages from contacts only.' },
          403,
        )
    } else {
      // A bot can have a direct chat too.
      const bot = await db.one<{ id: string }>('SELECT id FROM bots WHERE id = $1', [
        body.userId,
      ])
      if (!bot) return c.json({ error: 'User not found.' }, 404)
      targetId = bot.id
    }
    const now = Date.now()
    const chatId = await findOrCreateDirectChat(
      db,
      session.user.id,
      targetId,
      now,
    )
    const chat = await getChatItem(core, session.user.id, chatId, now)
    if (!chat) return c.json({ error: 'Chat not found.' }, 404)
    hub.push([session.user.id, targetId], { type: 'chat.refresh', chatId })
    return c.json({ chat }, 201)
  })

  app.post('/api/chats', async (c) => {
    const session = await account(c, true)
    if (session instanceof Response) return session
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['kind', 'name', 'visibility', 'memberIds']))
      return c.json({ error: 'Send the chat details.' }, 400)
    if (body.kind !== 'group' && body.kind !== 'channel')
      return c.json({ error: 'Choose group or channel.' }, 400)
    const name = readTitle(body.name)
    if (!name)
      return c.json(
        { error: `Use 1 to ${TITLE_MAX_LENGTH} characters for the name.` },
        400,
      )
    if (body.visibility !== 'private' && body.visibility !== 'public')
      return c.json({ error: 'Choose private or public.' }, 400)
    const memberIds = readMemberIds(body.memberIds, session.user.id)
    if (!memberIds)
      return c.json({ error: 'Send a valid member list.' }, 400)
    const missing = await missingUserIds(memberIds)
    if (missing.length)
      return c.json({ error: 'One or more members were not found.' }, 400)
    const now = Date.now()
    const chatId = await createGroupOrChannel(
      db,
      session.user.id,
      body.kind,
      name,
      body.visibility,
      memberIds,
      now,
    )
    const chat = await getChatItem(core, session.user.id, chatId, now)
    hub.push([session.user.id, ...memberIds], { type: 'chat.refresh', chatId })
    return c.json({ chat }, 201)
  })

  async function missingUserIds(ids: string[]): Promise<string[]> {
    if (ids.length === 0) return []
    const rows = await db.query<{ id: string }>(
      'SELECT id FROM users WHERE id = ANY($1::text[])',
      [ids],
    )
    const found = new Set(rows.map((row) => row.id))
    return ids.filter((id) => !found.has(id))
  }

  app.patch('/api/chats/:id', async (c) => {
    const session = await account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('id')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    if (membership.chat.kind !== 'group' && membership.chat.kind !== 'channel')
      return c.json({ error: 'You cannot edit this chat.' }, 400)
    if (membership.role !== 'owner')
      return c.json({ error: 'Only the owner can edit the chat.' }, 403)
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['name', 'visibility', 'avatarMediaId']))
      return c.json({ error: 'Send the chat details.' }, 400)
    const fields: Parameters<typeof updateChatRow>[2] = {}
    if (body.name !== undefined) {
      const name = readTitle(body.name)
      if (!name)
        return c.json(
          { error: `Use 1 to ${TITLE_MAX_LENGTH} characters for the name.` },
          400,
        )
      fields.name = name
    }
    if (body.visibility !== undefined) {
      if (body.visibility !== 'private' && body.visibility !== 'public')
        return c.json({ error: 'Choose private or public.' }, 400)
      fields.visibility = body.visibility
    }
    const now = Date.now()
    if (body.avatarMediaId !== undefined) {
      const oldId = membership.chat.avatar_media_id
      if (body.avatarMediaId === null) {
        fields.avatar_media_id = null
        await removeMedia(core, oldId, now)
      } else {
        if (typeof body.avatarMediaId !== 'string')
          return c.json({ error: 'Send a valid avatar image.' }, 400)
        const media = await getMediaRow(db, body.avatarMediaId)
        if (
          !media ||
          media.owner_id !== session.user.id ||
          media.kind !== 'avatar'
        )
          return c.json({ error: 'Avatar image not found.' }, 404)
        if (!(await verifyMediaUploaded(core, media)))
          return c.json({ error: 'Upload the avatar image first.' }, 400)
        fields.avatar_media_id = media.id
        if (oldId && oldId !== media.id) await removeMedia(core, oldId, now)
      }
    }
    if (Object.keys(fields).length === 0)
      return c.json({ error: 'Send something to change.' }, 400)
    await updateChatRow(db, chatId, fields, now)
    await notifyChat(chatId, { type: 'chat.refresh', chatId })
    return c.json({ chat: await getChatItem(core, session.user.id, chatId, now) })
  })

  app.delete('/api/chats/:id', async (c) => {
    const session = await account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('id')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    if (membership.chat.kind !== 'group' && membership.chat.kind !== 'channel')
      return c.json({ error: 'You cannot delete this chat.' }, 400)
    if (membership.role !== 'owner')
      return c.json({ error: 'Only the owner can delete the chat.' }, 403)
    const memberIds = await listChatMemberIds(db, chatId)
    await deleteChatData(core, chatId, Date.now())
    hub.push(memberIds, { type: 'chat.refresh', chatId })
    return c.json({ ok: true })
  })

  app.get('/api/chats/:id/members', async (c) => {
    const session = await account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('id')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    return c.json({ members: await listChatMembers(core, chatId, Date.now()) })
  })

  app.post('/api/chats/:id/members', async (c) => {
    const session = await account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('id')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    if (membership.chat.kind !== 'group' && membership.chat.kind !== 'channel')
      return c.json(
        { error: 'You can only add members to groups and channels.' },
        400,
      )
    const explicitDefaultPerms = parseDefaultPermissions(
      membership.chat.default_permissions,
    )
    const allowed =
      membership.role === 'owner' ||
      (membership.chat.kind === 'group' && membership.role === 'admin') ||
      (membership.chat.kind === 'group' &&
        membership.role === 'member' &&
        explicitDefaultPerms?.canAddMembers === true)
    if (!allowed)
      return c.json({ error: 'Only the owner can add members.' }, 403)
    const body = parseBody(await c.req.json().catch(() => null))
    if (
      !body ||
      !onlyKeys(body, ['userId']) ||
      typeof body.userId !== 'string' ||
      !body.userId
    )
      return c.json({ error: 'Send a user.' }, 400)
    const targetUser = await db.one<{ id: string }>(
      'SELECT id FROM users WHERE id = $1',
      [body.userId],
    )
    const targetBot = targetUser
      ? null
      : await db.one<{ id: string }>('SELECT id FROM bots WHERE id = $1', [body.userId])
    const targetId = targetUser?.id ?? targetBot?.id
    if (!targetId) return c.json({ error: 'User not found.' }, 404)
    const now = Date.now()
    const added = await addChatMember(db, chatId, targetId, now)
    if (!added)
      return c.json({ error: 'This person is already in the chat.' }, 409)
    await notifyChat(chatId, { type: 'chat.refresh', chatId })
    await notifyChat(chatId, { type: 'member.joined', chatId, userId: targetId })
    if (membership.chat.welcome_message) {
      const row = await sendMessage(
        core,
        membership.chat,
        membership.chat.user_id,
        {
          body: membership.chat.welcome_message,
          kind: 'text',
          mediaId: null,
          replyToId: null,
          clientId: null,
          forwardedFromId: null,
        },
        now,
      )
      await afterNewMessage(core, hub, {
        chat: membership.chat,
        row,
        senderName: 'Chat',
        now,
        skipBusiness: true,
      })
    }
    return c.json({ ok: true }, 201)
  })

  app.delete('/api/chats/:id/members/:userId', async (c) => {
    const session = await account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('id')
    const targetId = c.req.param('userId')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    if (membership.chat.kind !== 'group' && membership.chat.kind !== 'channel')
      return c.json({ error: 'You cannot remove members here.' }, 400)
    const allowed =
      membership.role === 'owner' ||
      (membership.chat.kind === 'group' && membership.role === 'admin')
    if (!allowed)
      return c.json({ error: 'You cannot remove members.' }, 403)
    if (targetId === session.user.id)
      return c.json({ error: 'Use leave to exit the chat.' }, 400)
    const target = await getMembership(db, chatId, targetId)
    if (!target) return c.json({ error: 'Member not found.' }, 404)
    if (target.role === 'owner')
      return c.json({ error: 'The owner cannot be removed.' }, 400)
    if (membership.role === 'admin' && target.role === 'admin')
      return c.json({ error: 'Only the owner can remove an admin.' }, 403)
    const raw = parseBody(await c.req.json().catch(() => null))
    const ban = Boolean(raw?.ban)
    const memberIds = await listChatMemberIds(db, chatId)
    await removeChatMember(db, chatId, targetId, ban && membership.chat.visibility === 'public', Date.now())
    hub.push([...memberIds, targetId], { type: 'chat.refresh', chatId })
    return c.json({ ok: true })
  })

  app.patch('/api/chats/:id/members/:userId', async (c) => {
    const session = await account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('id')
    const targetId = c.req.param('userId')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    if (membership.chat.kind !== 'group')
      return c.json({ error: 'Admins exist only in groups.' }, 400)
    if (membership.role !== 'owner' && !memberCan(membership, 'promote'))
      return c.json({ error: 'You cannot change member roles.' }, 403)
    const body = parseBody(await c.req.json().catch(() => null))
    if (
      !body ||
      !onlyKeys(body, ['role', 'permissions', 'customTitle']) ||
      (body.role !== undefined && body.role !== 'admin' && body.role !== 'member') ||
      (body.role === undefined && body.permissions === undefined && body.customTitle === undefined)
    )
      return c.json({ error: 'Send a role, permissions or title.' }, 400)
    if (targetId === session.user.id)
      return c.json({ error: 'The owner cannot change their own role.' }, 400)
    const target = await getMembership(db, chatId, targetId)
    if (!target) return c.json({ error: 'Member not found.' }, 404)
    if (target.role === 'owner')
      return c.json({ error: 'The owner role cannot be changed.' }, 400)
    if (membership.role !== 'owner' && target.role === 'admin')
      return c.json({ error: 'Only the owner can change an admin.' }, 403)
    let permissionsJson: string | null | undefined
    if (body.permissions !== undefined) {
      if (!Array.isArray(body.permissions) || body.permissions.length > ALL_PERMISSIONS.length)
        return c.json({ error: 'Send a valid permission list.' }, 400)
      const perms: string[] = []
      for (const item of body.permissions) {
        if (typeof item !== 'string' || !ALL_PERMISSIONS.includes(item as never))
          return c.json({ error: 'Send a valid permission list.' }, 400)
        if (!perms.includes(item)) perms.push(item)
      }
      permissionsJson = perms.length ? JSON.stringify(perms) : null
    }
    let customTitle: string | null | undefined
    if (body.customTitle !== undefined) {
      if (body.customTitle === null) customTitle = null
      else if (typeof body.customTitle !== 'string' || body.customTitle.trim().length > 30)
        return c.json({ error: 'Keep the custom title under 30 characters.' }, 400)
      else customTitle = body.customTitle.trim() || null
    }
    const nextRole = body.role ?? target.role
    if (body.role !== undefined) await setMemberRole(db, chatId, targetId, body.role)
    if (permissionsJson !== undefined) {
      await db.run(
        'UPDATE chat_members SET permissions = $1 WHERE chat_id = $2 AND user_id = $3',
        [nextRole === 'admin' ? permissionsJson : null, chatId, targetId],
      )
    } else if (body.role === 'member') {
      await db.run(
        'UPDATE chat_members SET permissions = NULL WHERE chat_id = $1 AND user_id = $2',
        [chatId, targetId],
      )
    }
    if (customTitle !== undefined) {
      await db.run(
        'UPDATE chat_members SET custom_title = $1 WHERE chat_id = $2 AND user_id = $3',
        [nextRole === 'admin' ? customTitle : null, chatId, targetId],
      )
    } else if (body.role === 'member') {
      await db.run(
        'UPDATE chat_members SET custom_title = NULL WHERE chat_id = $1 AND user_id = $2',
        [chatId, targetId],
      )
    }
    await notifyChat(chatId, { type: 'chat.refresh', chatId })
    return c.json({ ok: true })
  })

  app.post('/api/chats/:id/join', async (c) => {
    const session = await account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('id')
    const chat = await getChatRow(db, chatId)
    if (!chat || (chat.kind !== 'group' && chat.kind !== 'channel'))
      return c.json({ error: 'Chat not found.' }, 404)
    if (chat.visibility !== 'public')
      return c.json({ error: 'This chat is private.' }, 403)
    if (await isChatBanned(db, chatId, session.user.id))
      return c.json({ error: 'You are banned from this chat.' }, 403)
    const existing = await getMembership(db, chatId, session.user.id)
    if (!existing && chat.join_approval) {
      const now = Date.now()
      await db.run(
        `INSERT INTO chat_join_requests (id, chat_id, user_id, status, created_at)
         VALUES ($1, $2, $3, 'pending', $4)
         ON CONFLICT (chat_id, user_id) DO UPDATE SET status = 'pending', created_at = $4, decided_at = NULL`,
        [crypto.randomUUID(), chatId, session.user.id, now],
      )
      await notifyChat(chatId, {
        type: 'join.request',
        chatId,
        userId: session.user.id,
        displayName: session.user.displayName,
      })
      return c.json({ joined: false, pending: true })
    }
    const added = await addChatMember(db, chatId, session.user.id, Date.now())
    if (added) await notifyChat(chatId, { type: 'chat.refresh', chatId })
    const item = await getChatItem(core, session.user.id, chatId, Date.now())
    return c.json({ chat: item })
  })

  app.post('/api/chats/:id/leave', async (c) => {
    const session = await account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('id')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    if (membership.chat.kind !== 'group' && membership.chat.kind !== 'channel')
      return c.json({ error: 'You cannot leave this chat.' }, 400)
    if (membership.role === 'owner')
      return c.json({ error: 'The owner cannot leave the chat.' }, 400)
    const memberIds = await listChatMemberIds(db, chatId)
    await leaveChat(db, chatId, session.user.id)
    hub.push(memberIds, { type: 'chat.refresh', chatId })
    return c.json({ ok: true })
  })

  app.post('/api/chats/:id/read', async (c) => {
    const session = await account(c)
    if (session instanceof Response) return session
    const chatId = c.req.param('id')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    if (membership.chat.kind !== FCHAT_KIND && !session.user.hasPassword)
      return sendPasswordRequired(c)
    const now = Date.now()
    await markChatRead(db, chatId, session.user.id, now)
    const privacy = await db.one<{ read_receipts: boolean }>(
      'SELECT read_receipts FROM users WHERE id = $1',
      [session.user.id],
    )
    if (privacy?.read_receipts !== false) {
      await notifyChat(
        chatId,
        { type: 'chat.read', chatId, userId: session.user.id, lastReadAt: now },
        session.user.id,
      )
    }
    return c.json({ ok: true, lastReadAt: now })
  })

  app.post('/api/chats/:id/unread', async (c) => {
    const session = await account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('id')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    if (membership.chat.kind === FCHAT_KIND) return c.json({ ok: true })
    const body = parseBody(await c.req.json().catch(() => null))
    if (body && !onlyKeys(body, ['messageId']))
      return c.json({ error: 'Send a message to mark unread.' }, 400)
    if (body?.messageId !== undefined && typeof body.messageId !== 'string')
      return c.json({ error: 'Send a message to mark unread.' }, 400)
    await markChatUnread(
      db,
      chatId,
      session.user.id,
      (body?.messageId as string | undefined) ?? null,
    )
    const chat = await getChatItem(core, session.user.id, chatId, Date.now())
    return c.json({ ok: true, chat })
  })

  app.post('/api/chats/:id/mute', async (c) => {
    const session = await account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('id')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    const body = parseBody(await c.req.json().catch(() => null))
    if (
      !body ||
      !onlyKeys(body, ['muted', 'until', 'durationSeconds']) ||
      typeof body.muted !== 'boolean'
    )
      return c.json({ error: 'Send muted true or false.' }, 400)
    let mutedUntil: number | null = null
    if (body.muted) {
      if (body.until !== undefined && body.until !== null) {
        if (typeof body.until !== 'number' || !Number.isFinite(body.until) || body.until <= Date.now())
          return c.json({ error: 'Send a future mute end time.' }, 400)
        mutedUntil = Math.floor(body.until)
      } else if (body.durationSeconds !== undefined && body.durationSeconds !== null) {
        if (
          typeof body.durationSeconds !== 'number' ||
          !Number.isFinite(body.durationSeconds) ||
          body.durationSeconds < 30 ||
          body.durationSeconds > 365 * 24 * 60 * 60
        )
          return c.json({ error: 'Send a mute time between 30 seconds and 1 year.' }, 400)
        mutedUntil = Date.now() + Math.floor(body.durationSeconds) * 1000
      } else mutedUntil = null
    }
    await db.run(
      'UPDATE chat_members SET muted = $1, muted_until = $2 WHERE chat_id = $3 AND user_id = $4',
      [body.muted, mutedUntil, chatId, session.user.id],
    )
    const chat = await getChatItem(core, session.user.id, chatId, Date.now())
    return c.json({ ok: true, chat })
  })

  app.get('/api/chats/:id/messages', async (c) => {
    const session = await account(c)
    if (session instanceof Response) return session
    const blocked = limited(c, `read:${session.user.id}`, 240, 60_000)
    if (blocked) return blocked
    const limitRaw = c.req.query('limit')
    const limit = limitRaw ? Number(limitRaw) : undefined
    if (limit !== undefined && (!Number.isFinite(limit) || limit <= 0))
      return c.json({ error: 'Send a valid page size.' }, 400)
    const result = await getChatMessages(
      core,
      session.user.id,
      c.req.param('id'),
      {
        before: c.req.query('before') || undefined,
        after: c.req.query('after') || undefined,
        limit,
        topicId: c.req.query('topicId') || undefined,
      },
      Date.now(),
    )
    if (!result) return c.json({ error: 'Chat not found.' }, 404)
    // Without a password a user can only read messages from FChat.
    if (result.chat.kind !== FCHAT_KIND && !session.user.hasPassword)
      return sendPasswordRequired(c)
    return c.json(result)
  })

  app.post('/api/chats/:id/messages', async (c) => {
    const session = await account(c, true)
    if (session instanceof Response) return session
    const blocked = limited(c, `send:${session.user.id}`, 60, 10_000)
    if (blocked) return blocked
    const chatId = c.req.param('id')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    if (membership.chat.kind === FCHAT_KIND)
      return c.json({ error: 'FChat is a read-only chat.' }, 403)
    if (!canPostMessage(membership))
      return c.json({ error: 'You cannot post in this channel.' }, 403)
    if (membership.chat.kind === 'direct') {
      const other = await db.one<{ user_id: string }>(
        'SELECT user_id FROM chat_members WHERE chat_id = $1 AND user_id != $2 LIMIT 1',
        [chatId, session.user.id],
      )
      if (other && (await isBlockedBetween(db, session.user.id, other.user_id)))
        return c.json({ error: 'You cannot message this person.' }, 403)
    }
    const body = parseBody(await c.req.json().catch(() => null))
    if (
      !body ||
      !onlyKeys(body, [
        'body',
        'kind',
        'mediaId',
        'replyToId',
        'clientId',
        'silent',
        'topicId',
        'e2ee',
        'stickerId',
        'emoji',
        'ttlSeconds',
        'viewOnce',
        'location',
        'thumbnailMediaId',
      ])
    )
      return c.json({ error: 'Send a message.' }, 400)
    let e2eeJson: string | null = null
    if (body.e2ee !== undefined && body.e2ee !== null) {
      if (
        typeof body.e2ee !== 'object' ||
        Array.isArray(body.e2ee) ||
        !body.e2ee ||
        typeof (body.e2ee as Record<string, unknown>).ciphertext !== 'string'
      )
        return c.json({ error: 'Send a valid encrypted message.' }, 400)
      let serialized: string
      try {
        serialized = JSON.stringify(body.e2ee)
      } catch {
        return c.json({ error: 'Send a valid encrypted message.' }, 400)
      }
      if (serialized.length > 64_000)
        return c.json({ error: 'The encrypted message is too large.' }, 400)
      e2eeJson = serialized
    }
    let silent = false
    if (body.silent !== undefined) {
      if (typeof body.silent !== 'boolean')
        return c.json({ error: 'silent must be true or false.' }, 400)
      silent = body.silent
    }
    const kindRaw = body.kind === undefined ? 'text' : body.kind
    if (
      typeof kindRaw !== 'string' ||
      (kindRaw !== 'text' &&
        kindRaw !== 'location' &&
        !MESSAGE_MEDIA_KINDS.includes(kindRaw as MessageKind))
    )
      return c.json({ error: 'Choose a valid message type.' }, 400)
    const kind = kindRaw as MessageKind
    if (membership.chat.kind === 'group' && membership.role === 'member') {
      const perms =
        parseDefaultPermissions(membership.chat.default_permissions) ??
        DEFAULT_MEMBER_PERMISSIONS
      if (!perms.canSendMessages)
        return c.json({ error: 'Members cannot send messages in this group.' }, 403)
      if (MESSAGE_MEDIA_KINDS.includes(kind) && !perms.canSendMedia)
        return c.json({ error: 'Members cannot send media in this group.' }, 403)
    }
    let locationJson: string | null = null
    let text: string
    if (kind === 'text') {
      const rawBody = body.body
      const emptyEncrypted =
        e2eeJson !== null &&
        (rawBody === undefined || rawBody === null || rawBody === '')
      const parsed = emptyEncrypted ? '' : readMessageBody(rawBody)
      if (parsed === null || (parsed === '' && e2eeJson === null))
        return c.json(
          { error: `Use 1 to ${MESSAGE_MAX_LENGTH} characters for the message.` },
          400,
        )
      text = parsed
      if (body.mediaId !== undefined && body.mediaId !== null)
        return c.json({ error: 'A text message cannot have media.' }, 400)
    } else if (kind === 'location') {
      if (body.mediaId !== undefined && body.mediaId !== null)
        return c.json({ error: 'A location message cannot have media.' }, 400)
      const loc = parseBody(body.location)
      if (!loc || !onlyKeys(loc, ['lat', 'lng', 'title', 'liveUntil']))
        return c.json({ error: 'Send a valid location.' }, 400)
      const lat = typeof loc.lat === 'number' ? loc.lat : NaN
      const lng = typeof loc.lng === 'number' ? loc.lng : NaN
      if (
        !Number.isFinite(lat) ||
        lat < -90 ||
        lat > 90 ||
        !Number.isFinite(lng) ||
        lng < -180 ||
        lng > 180
      )
        return c.json({ error: 'Send valid latitude and longitude.' }, 400)
      let title: string | undefined
      if (loc.title !== undefined && loc.title !== null) {
        if (typeof loc.title !== 'string')
          return c.json({ error: 'Send a valid location title.' }, 400)
        const trimmed = loc.title.trim()
        if (trimmed.length > 120)
          return c.json({ error: 'Keep the location title under 120 characters.' }, 400)
        if (trimmed) title = trimmed
      }
      let liveUntil: number | undefined
      if (loc.liveUntil !== undefined && loc.liveUntil !== null) {
        if (
          typeof loc.liveUntil !== 'number' ||
          !Number.isFinite(loc.liveUntil) ||
          loc.liveUntil <= Date.now()
        )
          return c.json({ error: 'Send a future liveUntil timestamp.' }, 400)
        liveUntil = Math.floor(loc.liveUntil)
      }
      locationJson = JSON.stringify({
        lat,
        lng,
        ...(title !== undefined ? { title } : {}),
        ...(liveUntil !== undefined ? { liveUntil } : {}),
      })
      const parsed = readCaption(body.body)
      if (parsed === null)
        return c.json(
          { error: `Use up to ${MESSAGE_MAX_LENGTH} characters for the caption.` },
          400,
        )
      text = parsed || title || ''
    } else {
      const parsed = readCaption(body.body)
      if (parsed === null)
        return c.json(
          { error: `Use up to ${MESSAGE_MAX_LENGTH} characters for the caption.` },
          400,
        )
      text = parsed
    }
    let clientId: string | null = null
    if (body.clientId !== undefined && body.clientId !== null) {
      if (typeof body.clientId !== 'string' || !CLIENT_ID_PATTERN.test(body.clientId))
        return c.json({ error: 'Send a valid client id.' }, 400)
      clientId = body.clientId
    }
    // Safe resend: the same client id returns the first message, no duplicate.
    if (clientId) {
      const existing = await findMessageByClientId(db, session.user.id, clientId)
      if (existing) {
        if (existing.chat_id !== chatId)
          return c.json({ error: 'This client id belongs to another chat.' }, 409)
        return c.json(
          { message: await getHydratedMessage(core, session.user.id, existing.id) },
          201,
        )
      }
    }
    let replyToId: string | null = null
    if (body.replyToId !== undefined && body.replyToId !== null) {
      if (typeof body.replyToId !== 'string' || !body.replyToId)
        return c.json({ error: 'Send a valid reply target.' }, 400)
      const target = await getMessageRow(db, body.replyToId)
      if (!target || target.chat_id !== chatId || target.deleted_at !== null)
        return c.json({ error: 'The replied message was not found.' }, 400)
      replyToId = target.id
    }
    let mediaId: string | null = null
    let mediaOwnedByCaller = false
    const now = Date.now()
    if (kind === 'sticker' && typeof body.stickerId === 'string' && body.stickerId) {
      const sticker = await db.one<{
        id: string
        media_id: string
        emoji: string | null
      }>('SELECT id, media_id, emoji FROM stickers WHERE id = $1', [
        body.stickerId,
      ])
      if (!sticker) return c.json({ error: 'Sticker not found.' }, 404)
      const media = await getMediaRow(db, sticker.media_id)
      if (!media || isMediaGone(media, now))
        return c.json(
          { error: 'This sticker is no longer available.', code: 'media_expired' },
          400,
        )
      mediaId = media.id
      if (!text) {
        const fallback =
          typeof body.emoji === 'string' && body.emoji.trim().length <= 16
            ? body.emoji.trim()
            : sticker.emoji
        if (fallback) text = fallback
      }
    } else if (kind !== 'text' && kind !== 'location') {
      if (typeof body.mediaId !== 'string' || !body.mediaId)
        return c.json({ error: 'Upload the file first.' }, 400)
      const media = await getMediaRow(db, body.mediaId)
      if (!media || media.owner_id !== session.user.id)
        return c.json({ error: 'File not found.' }, 404)
      if (media.kind !== kind)
        return c.json(
          { error: 'This file does not match the message type.' },
          400,
        )
      if (isMediaGone(media, now))
        return c.json(
          { error: 'This file has expired. Upload it again.', code: 'media_expired' },
          400,
        )
      if (!(await verifyMediaUploaded(core, media)))
        return c.json({ error: 'Upload the file first.' }, 400)
      mediaId = media.id
      mediaOwnedByCaller = true
      if (kind === 'sticker' && !text && typeof body.emoji === 'string' && body.emoji.trim().length <= 16) {
        text = body.emoji.trim()
      }
    }
    let viewOnce = false
    if (body.viewOnce !== undefined) {
      if (typeof body.viewOnce !== 'boolean')
        return c.json({ error: 'viewOnce must be true or false.' }, 400)
      if (body.viewOnce && (kind === 'text' || kind === 'location'))
        return c.json({ error: 'View-once is only supported for media messages.' }, 400)
      viewOnce = body.viewOnce
    }
    let ttlSeconds: number | null = null
    if (body.ttlSeconds !== undefined && body.ttlSeconds !== null) {
      if (
        typeof body.ttlSeconds !== 'number' ||
        !Number.isInteger(body.ttlSeconds) ||
        body.ttlSeconds < 1 ||
        body.ttlSeconds > 31 * 24 * 60 * 60
      )
        return c.json(
          { error: 'ttlSeconds must be between 1 and 2678400.' },
          400,
        )
      ttlSeconds = body.ttlSeconds
    }
    if (
      body.thumbnailMediaId !== undefined &&
      body.thumbnailMediaId !== null &&
      mediaId &&
      mediaOwnedByCaller
    ) {
      if (typeof body.thumbnailMediaId !== 'string' || !body.thumbnailMediaId)
        return c.json({ error: 'Send a valid thumbnail media id.' }, 400)
      const thumb = await getMediaRow(db, body.thumbnailMediaId)
      if (!thumb || thumb.owner_id !== session.user.id || thumb.kind !== 'photo')
        return c.json({ error: 'Thumbnail must be a photo you own.' }, 400)
      if (isMediaGone(thumb, now) || !(await verifyMediaUploaded(core, thumb)))
        return c.json({ error: 'Upload the thumbnail first.' }, 400)
      await db.run('UPDATE media SET thumbnail_media_id = $1 WHERE id = $2', [
        thumb.id,
        mediaId,
      ])
    }
    let topicId: string | null = null
    if (body.topicId !== undefined && body.topicId !== null) {
      if (typeof body.topicId !== 'string' || !body.topicId)
        return c.json({ error: 'Send a valid topic.' }, 400)
      if (!membership.chat.is_forum)
        return c.json({ error: 'This group does not use topics.' }, 400)
      const topic = await db.one<{ id: string; closed: boolean }>(
        'SELECT id, closed FROM chat_topics WHERE id = $1 AND chat_id = $2',
        [body.topicId, chatId],
      )
      if (!topic) return c.json({ error: 'Topic not found.' }, 400)
      if (topic.closed && !memberCan(membership, 'manage_topics'))
        return c.json({ error: 'This topic is closed.' }, 403)
      topicId = topic.id
    }
    const moderation = await checkChatModeration(
      core,
      membership,
      session.user.id,
      text,
      now,
    )
    if (moderation.blocked)
      return c.json({ error: moderation.error, code: moderation.code }, 403)
    const chatExpiry =
      membership.chat.auto_delete_seconds > 0
        ? now + membership.chat.auto_delete_seconds * 1000
        : null
    const msgExpiry = ttlSeconds !== null ? now + ttlSeconds * 1000 : null
    const expiresAt =
      chatExpiry !== null && msgExpiry !== null
        ? Math.min(chatExpiry, msgExpiry)
        : (msgExpiry ?? chatExpiry)
    const row = await sendMessage(
      core,
      membership.chat,
      session.user.id,
      {
        body: text,
        kind,
        mediaId,
        replyToId,
        clientId,
        forwardedFromId: null,
        silent,
        topicId,
        expiresAt,
        e2ee: e2eeJson,
        viewOnce,
        location: locationJson,
      },
      now,
    )
    await touchLastSent(core, chatId, session.user.id, now)
    const discussionChat =
      membership.chat.kind === 'channel' && membership.chat.discussion_chat_id
        ? await getChatRow(db, membership.chat.discussion_chat_id)
        : null
    const message = await afterNewMessage(core, hub, {
      chat: membership.chat,
      row,
      senderName: session.user.displayName ?? 'User',
      now,
      discussionChat,
    })
    return c.json({ message }, 201)
  })

  app.get('/api/chats/:id/pinned', async (c) => {
    const session = await account(c, true)
    if (session instanceof Response) return session
    const messages = await listPinnedMessages(
      core,
      session.user.id,
      c.req.param('id'),
      Date.now(),
    )
    if (!messages) return c.json({ error: 'Chat not found.' }, 404)
    return c.json({ messages })
  })

  app.patch('/api/messages/:id', async (c) => {
    const session = await account(c, true)
    if (session instanceof Response) return session
    const messageId = c.req.param('id')
    const now = Date.now()
    const row = await getMessageRow(db, messageId)
    if (!row) return c.json({ error: 'Message not found.' }, 404)
    const membership = await getMembership(db, row.chat_id, session.user.id)
    if (!membership) return c.json({ error: 'Message not found.' }, 404)
    if (membership.chat.kind === FCHAT_KIND)
      return c.json({ error: 'FChat messages cannot be edited.' }, 403)
    if (row.sender_id !== session.user.id)
      return c.json({ error: 'You can only edit your own messages.' }, 403)
    if (row.deleted_at !== null)
      return c.json({ error: 'This message was deleted.' }, 400)
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['body']))
      return c.json({ error: 'Send the new message text.' }, 400)
    const kind: MessageKind = row.kind === 'text' ? 'text' : row.kind
    let text: string | null
    if (kind === 'text') {
      text = readMessageBody(body.body)
      if (!text)
        return c.json(
          { error: `Use 1 to ${MESSAGE_MAX_LENGTH} characters for the message.` },
          400,
        )
    } else {
      text = readCaption(body.body)
      if (text === null)
        return c.json(
          { error: `Use up to ${MESSAGE_MAX_LENGTH} characters for the caption.` },
          400,
        )
    }
    await editMessageBody(core, messageId, row.chat_id, text, kind, now)
    const message = await getHydratedMessage(core, session.user.id, messageId, now)
    await notifyChat(row.chat_id, {
      type: 'message.updated',
      chatId: row.chat_id,
      message,
    })
    return c.json({ message })
  })

  app.delete('/api/messages/:id', async (c) => {
    const session = await account(c, true)
    if (session instanceof Response) return session
    const messageId = c.req.param('id')
    const row = await getMessageRow(db, messageId)
    if (!row) return c.json({ error: 'Message not found.' }, 404)
    const membership = await getMembership(db, row.chat_id, session.user.id)
    if (!membership) return c.json({ error: 'Message not found.' }, 404)
    if (membership.chat.kind === FCHAT_KIND)
      return c.json({ error: 'FChat messages cannot be deleted.' }, 403)
    if (c.req.query('scope') === 'me') {
      await db.run(
        `INSERT INTO message_hides (message_id, user_id, hidden_at) VALUES ($1, $2, $3)
         ON CONFLICT DO NOTHING`,
        [messageId, session.user.id, Date.now()],
      )
      return c.json({ ok: true })
    }
    if (!canDeleteMessage(membership, row, session.user.id))
      return c.json({ error: 'You can only delete your own messages.' }, 403)
    if (row.deleted_at !== null) return c.json({ ok: true })
    const wasPinned = row.pinned_at !== null
    await deleteMessageById(core, messageId, row.chat_id, Date.now())
    await notifyChat(row.chat_id, {
      type: 'message.deleted',
      chatId: row.chat_id,
      messageId,
    })
    if (wasPinned)
      await notifyChat(row.chat_id, { type: 'chat.refresh', chatId: row.chat_id })
    return c.json({ ok: true })
  })

  app.post('/api/messages/:id/reactions', async (c) => {
    const session = await account(c, true)
    if (session instanceof Response) return session
    const messageId = c.req.param('id')
    const row = await getMessageRow(db, messageId)
    if (!row) return c.json({ error: 'Message not found.' }, 404)
    const membership = await getMembership(db, row.chat_id, session.user.id)
    if (!membership) return c.json({ error: 'Message not found.' }, 404)
    if (membership.chat.kind === FCHAT_KIND)
      return c.json({ error: 'FChat messages cannot have reactions.' }, 403)
    if (row.deleted_at !== null)
      return c.json({ error: 'This message was deleted.' }, 400)
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['emoji']) || typeof body.emoji !== 'string')
      return c.json({ error: 'Choose a supported reaction.' }, 400)
    const emoji = body.emoji.trim()
    const isCustomEmoji = /^custom:[A-Za-z0-9_-]{1,64}$/.test(emoji)
    const isUnicodeEmoji =
      emoji.length >= 1 &&
      emoji.length <= 16 &&
      !/[\s\u0000-\u001f\u007f]/.test(emoji) &&
      (REACTION_EMOJIS.includes(emoji) || /\p{Extended_Pictographic}/u.test(emoji))
    if (!isCustomEmoji && !isUnicodeEmoji)
      return c.json({ error: 'Choose a valid emoji reaction.' }, 400)
    const allowedReactions = parseAllowedReactions(
      membership.chat.allowed_reactions,
    )
    if (allowedReactions !== null && !allowedReactions.includes(emoji))
      return c.json(
        { error: 'This reaction is not allowed in this chat.' },
        400,
      )
    await toggleReaction(core, messageId, session.user.id, emoji, Date.now())
    const message = await getHydratedMessage(core, session.user.id, messageId)
    await notifyChat(row.chat_id, {
      type: 'message.updated',
      chatId: row.chat_id,
      message,
    })
    return c.json({ message })
  })

  app.post('/api/messages/:id/pin', async (c) => {
    const session = await account(c, true)
    if (session instanceof Response) return session
    const messageId = c.req.param('id')
    const row = await getMessageRow(db, messageId)
    if (!row) return c.json({ error: 'Message not found.' }, 404)
    const membership = await getMembership(db, row.chat_id, session.user.id)
    if (!membership) return c.json({ error: 'Message not found.' }, 404)
    if (membership.chat.kind === FCHAT_KIND)
      return c.json({ error: 'FChat messages cannot be pinned.' }, 403)
    if (row.deleted_at !== null)
      return c.json({ error: 'This message was deleted.' }, 400)
    if (!canPinMessage(membership))
      return c.json({ error: 'You cannot pin messages in this chat.' }, 403)
    const now = Date.now()
    await setMessagePinned(db, messageId, true, session.user.id, now)
    const message = await getHydratedMessage(core, session.user.id, messageId, now)
    await notifyChat(row.chat_id, {
      type: 'message.updated',
      chatId: row.chat_id,
      message,
    })
    return c.json({ message })
  })

  app.delete('/api/messages/:id/pin', async (c) => {
    const session = await account(c, true)
    if (session instanceof Response) return session
    const messageId = c.req.param('id')
    const row = await getMessageRow(db, messageId)
    if (!row) return c.json({ error: 'Message not found.' }, 404)
    const membership = await getMembership(db, row.chat_id, session.user.id)
    if (!membership) return c.json({ error: 'Message not found.' }, 404)
    if (membership.chat.kind === FCHAT_KIND)
      return c.json({ error: 'FChat messages cannot be pinned.' }, 403)
    if (!canPinMessage(membership))
      return c.json({ error: 'You cannot pin messages in this chat.' }, 403)
    const now = Date.now()
    await setMessagePinned(db, messageId, false, session.user.id, now)
    const message = await getHydratedMessage(core, session.user.id, messageId, now)
    await notifyChat(row.chat_id, {
      type: 'message.updated',
      chatId: row.chat_id,
      message,
    })
    return c.json({ message })
  })

  app.post('/api/messages/:id/forward', async (c) => {
    const session = await account(c, true)
    if (session instanceof Response) return session
    const blocked = limited(c, `forward:${session.user.id}`, 30, 60_000)
    if (blocked) return blocked
    const messageId = c.req.param('id')
    const source = await getMessageRow(db, messageId)
    if (!source) return c.json({ error: 'Message not found.' }, 404)
    const sourceMembership = await getMembership(db, source.chat_id, session.user.id)
    if (!sourceMembership || sourceMembership.chat.kind === FCHAT_KIND)
      return c.json({ error: 'Message not found.' }, 404)
    if (sourceMembership.chat.kind === 'secret')
      return c.json({ error: 'Messages in secret chats cannot be forwarded.' }, 403)
    if (source.deleted_at !== null)
      return c.json({ error: 'This message was deleted.' }, 400)
    const body = parseBody(await c.req.json().catch(() => null))
    if (
      !body ||
      !onlyKeys(body, ['toChatIds']) ||
      !Array.isArray(body.toChatIds) ||
      body.toChatIds.length === 0 ||
      body.toChatIds.length > 10
    )
      return c.json({ error: 'Choose 1 to 10 chats to forward to.' }, 400)
    const targets: { chat: ChatRow; chatId: string }[] = []
    for (const targetId of body.toChatIds) {
      if (typeof targetId !== 'string' || !targetId)
        return c.json({ error: 'Choose a valid chat.' }, 400)
      const membership = await getMembership(db, targetId, session.user.id)
      if (!membership) return c.json({ error: 'Chat not found.' }, 404)
      const chat = membership.chat
      if (chat.kind === FCHAT_KIND)
        return c.json({ error: 'You cannot forward to FChat.' }, 403)
      if (!canPostMessage(membership))
        return c.json({ error: 'You cannot post in this channel.' }, 403)
      if (chat.kind === 'direct') {
        const other = await db.one<{ user_id: string }>(
          'SELECT user_id FROM chat_members WHERE chat_id = $1 AND user_id != $2 LIMIT 1',
          [chat.id, session.user.id],
        )
        if (other && (await isBlockedBetween(db, session.user.id, other.user_id)))
          return c.json({ error: 'You cannot message this person.' }, 403)
      }
      targets.push({ chat, chatId: targetId })
    }
    const now = Date.now()
    if (source.media_id) {
      const media = await getMediaRow(db, source.media_id)
      if (!media || isMediaGone(media, now) || !canForwardMedia(media, now))
        return c.json(
          { error: 'The media in this message has expired.', code: 'media_expired' },
          400,
        )
    }
    const created: string[] = []
    for (const target of targets) {
      const row = await sendMessage(
        core,
        target.chat,
        session.user.id,
        {
          body: source.body,
          kind: source.kind,
          mediaId: source.media_id,
          replyToId: null,
          clientId: null,
          forwardedFromId: source.forwarded_from_id ?? source.id,
        },
        now,
      )
      created.push(row.id)
      await afterNewMessage(core, hub, {
        chat: target.chat,
        row,
        senderName: session.user.displayName ?? 'User',
        now,
      })
    }
    const messages = []
    for (const id of created) {
      const message = await getHydratedMessage(core, session.user.id, id, now)
      if (message) messages.push(message)
    }
    return c.json({ messages }, 201)
  })

  /* ------------------------------------------------------- Search / lists */

  app.get('/api/search', async (c) => {
    const session = await account(c, true)
    if (session instanceof Response) return session
    const blocked = limited(c, `search:${session.user.id}`, 60, 60_000)
    if (blocked) return blocked
    const query = (c.req.query('q') ?? '').trim()
    if (!query) return c.json({ chats: [], messages: [] })
    if (query.length > 64)
      return c.json({ error: 'The search text is too long.' }, 400)
    const result = await searchChatsAndMessages(
      core,
      session.user,
      query,
      Date.now(),
    )
    return c.json(result)
  })

  app.get('/api/discover', async (c) => {
    const session = await account(c, true)
    if (session instanceof Response) return session
    const query = (c.req.query('q') ?? '').trim()
    if (query.length > TITLE_MAX_LENGTH)
      return c.json({ error: 'The search text is too long.' }, 400)
    const items = await discoverPublicChats(
      core,
      session.user.id,
      query,
      Date.now(),
    )
    return c.json({ items })
  })

  const featureContext = {
    app,
    core,
    hub,
    account,
    limited,
    notifyChat,
    userView,
    passwordRequired: () =>
      Response.json(
        { error: 'Create a password first to use FChat features.', code: 'password_required' },
        { status: 403 },
      ),
    clientIp: (c: any) => clientIp(c),
  }
  registerMessageFeatures(featureContext)
  registerChatFeatures(featureContext)
  registerStoryFeatures(featureContext)
  registerCallFeatures(featureContext)
  registerSocialFeatures(featureContext)
  registerProductivityFeatures(featureContext)
  registerBotFeatures(featureContext)
  registerAiFeatures(featureContext)
  registerMediaExtraFeatures(featureContext)
  registerPushFeatures(featureContext)
  registerAdvantageFeatures(featureContext)
  registerQrAuthFeatures(featureContext)

  app.notFound((c) =>
    c.req.path === '/api' || c.req.path.startsWith('/api/')
      ? c.json({ error: 'Endpoint not found.' }, 404)
      : c.json({ error: 'Not found.' }, 404),
  )
  app.onError((error) => {
    console.error('[api] Unhandled error:', error)
    return Response.json(
      { error: 'Something went wrong. Please try again.' },
      { status: 500 },
    )
  })
  return app
}

/* ------------------------------------------------------------ Helpers */

function canDeleteMessage(
  membership: Membership,
  row: MessageRow,
  userId: string,
): boolean {
  if (row.sender_id === userId) return true
  if (membership.chat.kind === 'group' || membership.chat.kind === 'channel')
    return memberCan(membership, 'delete')
  return false
}

function canPinMessage(membership: Membership): boolean {
  if (membership.chat.kind === 'group' || membership.chat.kind === 'channel')
    return memberCan(membership, 'pin')
  return true
}

/** Re-exported so index.ts can run the cleanup job with the same config. */
export { cleanupMedia, loadConfig }
export type { Config, Db, Storage }
