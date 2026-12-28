import type { User } from '../shared/types'
import { mapUser, USER_COLUMNS, type Db, type UserRow } from './db'

export const SESSION_COOKIE = 'fchat_session'
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000

const encoder = new TextEncoder()

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

/** A random opaque session token for web cookies and mobile bearer headers. */
export function generateToken(): string {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  return toBase64(bytes)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

/** Only the hash is stored, so a database leak does not expose live sessions. */
export async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(token))
  return toBase64(new Uint8Array(digest))
}

export function readRequestToken(request: Request): string | null {
  return tokenFromHeaders(request.headers)
}

export function tokenFromHeaders(headers: {
  get?: (name: string) => string | null
  authorization?: string
  cookie?: string
}): string | null {
  const authorization = headers.get
    ? headers.get('authorization')
    : (headers.authorization ?? null)
  if (authorization?.toLowerCase().startsWith('bearer ')) {
    const token = authorization.slice(7).trim()
    if (token) return token
  }
  const cookies = headers.get ? headers.get('cookie') : (headers.cookie ?? null)
  if (!cookies) return null
  for (const part of cookies.split(';')) {
    const [name, ...rest] = part.trim().split('=')
    if (name === SESSION_COOKIE) {
      const value = rest.join('=')
      if (value) return value
    }
  }
  return null
}

export async function createSession(
  db: Db,
  userId: string,
  now = Date.now(),
  userAgent: string | null = null,
): Promise<{ id: string; token: string; expiresAt: number }> {
  const token = generateToken()
  const id = crypto.randomUUID()
  const expiresAt = now + SESSION_TTL_MS
  await db.run(
    'INSERT INTO sessions (id, user_id, token_hash, user_agent, created_at, expires_at, last_seen_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
    [id, userId, await hashToken(token), userAgent, now, expiresAt, now],
  )
  return { id, token, expiresAt }
}

export type AccountSession = {
  sessionId: string
  user: User
  token: string
  passwordHash: string | null
}

type SessionRow = UserRow & {
  session_id: string
  expires_at: number
  revoked_at: number | null
}

export async function getSessionByToken(
  db: Db,
  token: string,
  now = Date.now(),
): Promise<AccountSession | null> {
  if (!token) return null
  const row = await db.one<SessionRow>(
    `SELECT s.id AS session_id, s.expires_at, s.revoked_at, ${USER_COLUMNS
      .split(', ')
      .map((column) => `u.${column}`)
      .join(', ')}
     FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = $1`,
    [await hashToken(token)],
  )
  if (!row || row.revoked_at !== null || row.expires_at <= now) return null
  return {
    sessionId: row.session_id,
    user: mapUser(row),
    token,
    passwordHash: row.password_hash ?? null,
  }
}

export async function getAccountSession(
  db: Db,
  request: Request,
  now = Date.now(),
): Promise<AccountSession | null> {
  const token = readRequestToken(request)
  if (!token) return null
  return getSessionByToken(db, token, now)
}

export async function hasActiveSession(
  db: Db,
  userId: string,
  now = Date.now(),
): Promise<boolean> {
  const row = await db.one<{ count: number }>(
    'SELECT COUNT(*) AS count FROM sessions WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > $2',
    [userId, now],
  )
  return Number(row?.count ?? 0) > 0
}

export async function revokeSession(
  db: Db,
  token: string,
  now = Date.now(),
): Promise<void> {
  await db.run(
    'UPDATE sessions SET revoked_at = $1 WHERE token_hash = $2 AND revoked_at IS NULL',
    [now, await hashToken(token)],
  )
}

export async function revokeOtherSessions(
  db: Db,
  userId: string,
  keepToken: string,
  now = Date.now(),
): Promise<void> {
  await db.run(
    'UPDATE sessions SET revoked_at = $1 WHERE user_id = $2 AND token_hash != $3 AND revoked_at IS NULL',
    [now, userId, await hashToken(keepToken)],
  )
}

export async function revokeAllSessions(
  db: Db,
  userId: string,
  now = Date.now(),
): Promise<void> {
  await db.run(
    'UPDATE sessions SET revoked_at = $1 WHERE user_id = $2 AND revoked_at IS NULL',
    [now, userId],
  )
}

export type SessionInfo = {
  id: string
  createdAt: number
  expiresAt: number
  current: boolean
  userAgent: string | null
}

export async function listSessions(
  db: Db,
  userId: string,
  currentSessionId: string,
  now = Date.now(),
): Promise<SessionInfo[]> {
  const rows = await db.query<{
    id: string
    created_at: number
    expires_at: number
    user_agent: string | null
  }>(
    `SELECT id, created_at, expires_at, user_agent FROM sessions
     WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > $2
     ORDER BY created_at DESC`,
    [userId, now],
  )
  return rows.map((row) => ({
    id: row.id,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    current: row.id === currentSessionId,
    userAgent: row.user_agent ?? null,
  }))
}

function isSecure(request: Request): boolean {
  return new URL(request.url).protocol === 'https:'
}

export function sessionCookie(token: string, request: Request): string {
  const parts = [
    `${SESSION_COOKIE}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
  ]
  if (isSecure(request)) parts.push('Secure')
  return parts.join('; ')
}

export function clearSessionCookie(request: Request): string {
  const parts = [
    `${SESSION_COOKIE}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
  ]
  if (isSecure(request)) parts.push('Secure')
  return parts.join('; ')
}
