import { mapUser, USER_COLUMNS, type UserRow } from '../db'
import type { FeatureContext } from '../feature-context'
import { onlyKeys, parseBody } from '../http'
import { mediaUrl, getMediaRow } from '../media'
import {
  createSession,
  generateToken,
  hashToken,
  sessionCookie,
} from '../sessions'

const QR_TTL_MS = 2 * 60 * 1000
const QR_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/

type QrTokenRow = {
  token_hash: string
  expires_at: number
  approved_by: string | null
  session_token: string | null
  session_expires_at: number | null
  consumed_at: number | null
  user_agent: string | null
}

export function registerQrAuthFeatures(ctx: FeatureContext): void {
  const { app, core, hub } = ctx
  const { db } = core

  app.post('/api/auth/qr/start', async (c) => {
    const blocked = ctx.limited(c, `qr-start:${ctx.clientIp(c)}`, 30, 60_000)
    if (blocked) return blocked
    const now = Date.now()
    const token = generateToken()
    const tokenHash = await hashToken(token)
    const expiresAt = now + QR_TTL_MS
    const userAgent = (c.req.header('user-agent') ?? '').slice(0, 200) || null
    await db.run(
      'DELETE FROM qr_login_tokens WHERE expires_at <= $1',
      [now - 60_000],
    )
    await db.run(
      `INSERT INTO qr_login_tokens (token_hash, expires_at, user_agent, created_at)
       VALUES ($1, $2, $3, $4)`,
      [tokenHash, expiresAt, userAgent, now],
    )
    return c.json(
      {
        token,
        qrPayload: `fchat://qr-login/${token}`,
        expiresAt,
      },
      201,
    )
  })

  app.get('/api/auth/qr/status/:token', async (c) => {
    const blocked = ctx.limited(c, `qr-status:${ctx.clientIp(c)}`, 120, 60_000)
    if (blocked) return blocked
    const token = c.req.param('token')
    if (!QR_TOKEN_PATTERN.test(token)) {
      return c.json({ status: 'expired' })
    }
    const now = Date.now()
    const tokenHash = await hashToken(token)
    const row = await db.one<QrTokenRow>(
      `SELECT token_hash, expires_at, approved_by, session_token, session_expires_at, consumed_at, user_agent
       FROM qr_login_tokens WHERE token_hash = $1`,
      [tokenHash],
    )
    if (!row || row.expires_at <= now || row.consumed_at !== null) {
      return c.json({ status: 'expired' })
    }
    if (!row.approved_by || !row.session_token || !row.session_expires_at) {
      return c.json({ status: 'pending', expiresAt: row.expires_at })
    }
    // Atomically consume the single-use token and clear the stored session token.
    const consumed = await db.one<QrTokenRow>(
      `UPDATE qr_login_tokens
       SET consumed_at = $2, session_token = NULL
       WHERE token_hash = $1 AND consumed_at IS NULL AND approved_by IS NOT NULL
         AND session_token IS NOT NULL AND expires_at > $2
       RETURNING token_hash, expires_at, approved_by, session_expires_at, consumed_at, user_agent, NULL::text AS session_token`,
      [tokenHash, now],
    )
    if (!consumed || !consumed.approved_by || !consumed.session_expires_at) {
      return c.json({ status: 'expired' })
    }
    const userRow = await db.one<UserRow>(
      `SELECT ${USER_COLUMNS} FROM users WHERE id = $1`,
      [consumed.approved_by],
    )
    if (!userRow) return c.json({ status: 'expired' })
    const user = mapUser(userRow)
    if (userRow.avatar_media_id) {
      const media = await getMediaRow(db, userRow.avatar_media_id)
      if (media) user.avatarUrl = await mediaUrl(core, media, now)
    }
    c.header('Set-Cookie', sessionCookie(row.session_token, c.req.raw))
    return c.json({
      status: 'approved',
      token: row.session_token,
      expiresAt: consumed.session_expires_at,
      user,
    })
  })

  app.post('/api/auth/qr/approve', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const blocked = ctx.limited(c, `qr-approve:${session.user.id}`, 20, 60_000)
    if (blocked) return blocked
    const body = parseBody(await c.req.json().catch(() => null))
    if (
      !body ||
      !onlyKeys(body, ['token']) ||
      typeof body.token !== 'string' ||
      !QR_TOKEN_PATTERN.test(body.token)
    ) {
      return c.json({ error: 'Send a valid QR login token.' }, 400)
    }
    const now = Date.now()
    const tokenHash = await hashToken(body.token)
    const row = await db.one<QrTokenRow>(
      `SELECT token_hash, expires_at, approved_by, consumed_at, user_agent, NULL::text AS session_token, NULL::double precision AS session_expires_at
       FROM qr_login_tokens WHERE token_hash = $1`,
      [tokenHash],
    )
    if (!row || row.expires_at <= now || row.consumed_at !== null) {
      return c.json({ error: 'This QR code has expired.' }, 410)
    }
    if (row.approved_by) {
      return c.json({ error: 'This QR code was already used.' }, 409)
    }
    const newSession = await createSession(
      db,
      session.user.id,
      now,
      row.user_agent ?? 'QR Login',
    )
    const updated = await db.run(
      `UPDATE qr_login_tokens
       SET approved_by = $2, session_token = $3, session_expires_at = $4
       WHERE token_hash = $1 AND approved_by IS NULL AND consumed_at IS NULL AND expires_at > $5`,
      [tokenHash, session.user.id, newSession.token, newSession.expiresAt, now],
    )
    if (updated === 0) {
      return c.json({ error: 'This QR code has expired or was already used.' }, 409)
    }
    await db.run(
      `INSERT INTO security_log (id, user_id, event, detail, ip, user_agent, created_at)
       VALUES ($1, $2, 'qr_login', $3, $4, $5, $6)`,
      [
        crypto.randomUUID(),
        session.user.id,
        'QR login approved',
        ctx.clientIp(c),
        row.user_agent,
        now,
      ],
    ).catch(() => undefined)
    hub.push([session.user.id], {
      type: 'security.login',
      method: 'qr',
      userAgent: row.user_agent,
      createdAt: now,
    })
    return c.json({ ok: true })
  })
}
