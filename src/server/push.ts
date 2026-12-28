import { createSign } from 'node:crypto'
import type { Db } from './db'
import type { Core } from './media'
import type { Hub } from './realtime'

/**
 * Push notifications through Firebase Cloud Messaging (HTTP v1).
 * Set FCM_SERVICE_ACCOUNT to the service account JSON string to turn it on.
 * Without it, the server stores device tokens and does nothing else.
 */

type ServiceAccount = {
  client_email: string
  private_key: string
  project_id: string
  token_uri?: string
}

let cachedToken: { value: string; expiresAt: number } | null = null

function readServiceAccount(raw: string | null): ServiceAccount | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as ServiceAccount
    if (!parsed.client_email || !parsed.private_key || !parsed.project_id)
      return null
    return parsed
  } catch {
    return null
  }
}

function base64url(value: string | Buffer): string {
  return Buffer.from(value)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

async function getAccessToken(account: ServiceAccount): Promise<string | null> {
  const now = Date.now()
  if (cachedToken && cachedToken.expiresAt > now + 60_000) return cachedToken.value
  const tokenUri = account.token_uri || 'https://oauth2.googleapis.com/token'
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const claim = base64url(
    JSON.stringify({
      iss: account.client_email,
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: tokenUri,
      iat: Math.floor(now / 1000),
      exp: Math.floor(now / 1000) + 3600,
    }),
  )
  try {
    const signer = createSign('RSA-SHA256')
    signer.update(`${header}.${claim}`)
    const signature = base64url(signer.sign(account.private_key))
    const assertion = `${header}.${claim}.${signature}`
    const response = await fetch(tokenUri, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }),
    })
    if (!response.ok) return null
    const data = (await response.json()) as { access_token?: string; expires_in?: number }
    if (!data.access_token) return null
    cachedToken = {
      value: data.access_token,
      expiresAt: now + (data.expires_in ?? 3600) * 1000,
    }
    return data.access_token
  } catch {
    return null
  }
}

export async function sendPushToTokens(
  core: Core,
  tokens: string[],
  notification: { title: string; body: string },
  data: Record<string, string> = {},
): Promise<void> {
  const account = readServiceAccount(core.config.fcmServiceAccount)
  if (!account || tokens.length === 0) return
  const accessToken = await getAccessToken(account)
  if (!accessToken) return
  const url = `https://fcm.googleapis.com/v1/projects/${account.project_id}/messages:send`
  for (const token of tokens) {
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          message: {
            token,
            notification: {
              title: notification.title,
              body: notification.body,
            },
            data,
            android: { priority: 'high' },
          },
        }),
      })
      if (response.status === 404 || response.status === 400) {
        // Token is no longer valid: remove it.
        await core.db.run('DELETE FROM push_tokens WHERE token = $1', [token])
      }
    } catch {
      // Push is best effort. Never fail the request because of it.
    }
  }
}

/**
 * Sends push notifications to offline (or non-active) devices of the listed
 * users. Respects per-chat mute, notification level and global preference.
 */
export async function pushChatNotification(
  core: Core,
  hub: Hub,
  options: {
    chatId: string
    chatName: string
    senderId: string
    senderName: string
    body: string
    previewBody?: string
    silent?: boolean
    mentionedUserIds?: string[]
  },
): Promise<void> {
  if (options.silent) return
  if (!core.config.fcmServiceAccount) return
  const members = await core.db.query<{
    user_id: string
    muted: boolean
    muted_until: number | null
    notify_level: string
    archived: boolean
  }>(
    `SELECT user_id, muted, muted_until, notify_level FROM chat_members
     WHERE chat_id = $1 AND user_id != $2`,
    [options.chatId, options.senderId],
  )
  const now = Date.now()
  const mentioned = new Set(options.mentionedUserIds ?? [])
  for (const member of members) {
    const muteActive =
      member.muted && (member.muted_until === null || member.muted_until > now)
    const level = member.notify_level || 'all'
    if (muteActive || level === 'none') continue
    if (level === 'mentions' && !mentioned.has(member.user_id)) continue
    // Users with an open socket get the realtime event, not a push.
    if (hub.count(member.user_id) > 0) continue
    const tokens = await core.db.query<{ token: string }>(
      'SELECT token FROM push_tokens WHERE user_id = $1',
      [member.user_id],
    )
    if (tokens.length === 0) continue
    await sendPushToTokens(
      core,
      tokens.map((row) => row.token),
      {
        title: options.chatName || options.senderName,
        body: options.previewBody ?? options.body.slice(0, 180),
      },
      {
        type: 'message',
        chatId: options.chatId,
      },
    )
  }
}

export async function registerPushToken(
  db: Db,
  userId: string,
  token: string,
  platform: string,
  deviceId: string | null,
  now = Date.now(),
): Promise<void> {
  await db.run(
    `INSERT INTO push_tokens (token, user_id, platform, device_id, created_at, last_used_at, failure_count)
     VALUES ($1, $2, $3, $4, $5, $5, 0)
     ON CONFLICT (token) DO UPDATE SET user_id = EXCLUDED.user_id,
       platform = EXCLUDED.platform, device_id = EXCLUDED.device_id,
       last_used_at = EXCLUDED.last_used_at, failure_count = 0`,
    [token, userId, platform, deviceId, now],
  )
}
