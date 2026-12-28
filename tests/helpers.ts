import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Hono } from 'hono'
import { createApp } from '../src/server/app'
import { loadConfig, type Config, type MediaKind } from '../src/server/config'
import { ensureSchema, type Db } from '../src/server/db'
import { createMemoryPgliteDb } from '../src/server/db-pglite'
import type { Mailer } from '../src/server/mail'
import type { Core } from '../src/server/media'
import { RateLimiter } from '../src/server/ratelimit'
import { FakeHub } from '../src/server/realtime'
import { LocalStorage } from '../src/server/storage'

export const ORIGIN = 'https://app.example.test'
export const TEST_API_KEY = 'test-api-key-for-android'
export const TEST_API_SOURCE = 'android'

export type SentMail = {
  to: string
  code: string
  purpose: 'signup' | 'login' | 'reset'
}

export type TestContext = Awaited<ReturnType<typeof createTestContext>>

const MIME_BY_KIND: Record<MediaKind, string> = {
  photo: 'image/jpeg',
  voice: 'audio/ogg',
  video_note: 'video/mp4',
  video: 'video/mp4',
  audio: 'audio/mpeg',
  document: 'application/pdf',
  avatar: 'image/png',
  sticker: 'image/webp',
}

const DURATION_BY_KIND: Partial<Record<MediaKind, number>> = {
  voice: 5_000,
  video_note: 5_000,
  video: 10_000,
  audio: 30_000,
}

export async function createTestContext(
  configOverrides: Partial<Config> = {},
) {
  const db = await createMemoryPgliteDb()
  await ensureSchema(db)
  const storage = new LocalStorage(
    mkdtempSync(join(tmpdir(), 'fchat-test-')),
    'test-secret',
  )
  const config: Config = {
    ...loadConfig({ API_KEY: TEST_API_KEY, API_SOURCE: TEST_API_SOURCE }),
    appOrigin: ORIGIN,
    devCodes: false,
    samvaApiKey: null,
    samvaFrom: null,
    mediaTtlDays: 30,
    ...configOverrides,
  }
  const hub = new FakeHub()
  const core: Core = { db, storage, config }
  const sent: SentMail[] = []
  let mailMode: 'sent' | 'logged' = 'sent'
  let failMail = false
  const mailer: Mailer = async (_config, to, code, purpose) => {
    if (failMail) throw new Error('mail failed')
    sent.push({ to, code, purpose })
    return mailMode
  }
  const limiter = new RateLimiter()
  const app: Hono = createApp({ core, hub, mailer, limiter })

  function request(
    path: string,
    init: RequestInit & { json?: unknown } = {},
  ): Promise<Response> | Response {
    const { json, ...rest } = init
    const url = path.startsWith('http') || path.startsWith('/api/media/')
      ? path.startsWith('http')
        ? path
        : `${ORIGIN}${path}`
      : path.startsWith('/')
        ? `${ORIGIN}${path}`
        : `${ORIGIN}/${path}`
    const headers = new Headers(rest.headers)
    headers.set('X-API-Key', TEST_API_KEY)
    headers.set('X-Client-Source', TEST_API_SOURCE)
    if (json !== undefined) headers.set('Content-Type', 'application/json')
    return app.request(url, {
      ...rest,
      headers,
      ...(json === undefined ? {} : { body: JSON.stringify(json) }),
    })
  }

  function call(
    path: string,
    method: string,
    body?: unknown,
    origin: string | null = null,
  ) {
    return request(path, {
      method,
      headers: {
        ...(origin ? { Origin: origin } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined
        ? {}
        : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    })
  }

  function api(token: string, path: string, method = 'GET', body?: unknown) {
    return request(path, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined
        ? {}
        : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    })
  }

  const start = (email: string) => call('/api/auth/start', 'POST', { email })
  const resend = (email: string) => call('/api/auth/resend', 'POST', { email })
  const verify = (email: string, code: unknown) =>
    call('/api/auth/verify', 'POST', { email, code })

  async function setDisplayName(token: string, displayName: string) {
    return api(token, '/api/auth/display-name', 'POST', { displayName })
  }

  async function signup(email: string, displayName: string) {
    const before = sent.length
    expectStatus(await start(email), 200)
    const code = sent[before]!.code
    const response = await verify(email, code)
    expectStatus(response, 201)
    const body = (await response.json()) as {
      user: { id: string; email: string; displayName: string | null }
      token: string
    }
    const named = await setDisplayName(body.token, displayName)
    expectStatus(named, 200)
    return {
      token: body.token,
      user: { ...body.user, displayName },
    }
  }

  async function givePassword(token: string) {
    const response = await api(token, '/api/auth/password', 'POST', {
      password: 'long-enough',
    })
    expectStatus(response, 200)
  }

  /** Creates an account with a display name and a password. */
  async function member(email: string, displayName: string) {
    const user = await signup(email, displayName)
    await givePassword(user.token)
    return user
  }

  async function chatList(token: string) {
    const response = await api(token, '/api/chats')
    expectStatus(response, 200)
    return ((await response.json()) as {
      chats: {
        id: string
        kind: string
        name: string
        unreadCount: number
        muted: boolean
        lastMessage: string | null
        lastMessageKind: string | null
        peer: {
          id: string
          lastSeenAt: number | null
          lastReadAt: number | null
        } | null
        role: string
        ownerId: string
        memberCount: number
      }[]
    }).chats
  }

  async function chatIdFor(userId: string, kind = 'fchat'): Promise<string> {
    const row = await db.one<{ id: string }>(
      'SELECT id FROM chats WHERE user_id = $1 AND kind = $2',
      [userId, kind],
    )
    return row!.id
  }

  async function uploadRaw(
    token: string,
    kind: MediaKind,
    options: {
      bytes?: Uint8Array
      mimeType?: string
      sizeBytes?: number
      durationMs?: number | null
      fileName?: string
      width?: number | null
      height?: number | null
      tamperUrl?: boolean
    } = {},
  ) {
    const bytes =
      options.bytes ??
      new Uint8Array([1, 2, 3, 4, ...new Array(12).fill(7)].slice(0, 16))
    const mimeType = options.mimeType ?? MIME_BY_KIND[kind]
    const durationMs =
      options.durationMs === undefined
        ? (DURATION_BY_KIND[kind] ?? null)
        : options.durationMs
    const initResponse = await api(token, '/api/media', 'POST', {
      kind,
      mimeType,
      sizeBytes: options.sizeBytes ?? bytes.byteLength,
      durationMs,
      ...(options.fileName ? { fileName: options.fileName } : {}),
      ...(options.width ? { width: options.width } : {}),
      ...(options.height ? { height: options.height } : {}),
    })
    if (initResponse.status !== 201) return { initResponse, mediaId: '' }
    const upload = ((await initResponse.json()) as {
      media: {
        id: string
        uploadUrl: string
        uploadMethod: string
        uploadHeaders: Record<string, string>
      }
    }).media
    const url = options.tamperUrl
      ? upload.uploadUrl.replace(/sig=[^&]+/, 'sig=bad')
      : upload.uploadUrl
    const put = await request(url, {
      method: upload.uploadMethod as 'PUT',
      headers: upload.uploadHeaders,
      body: bytes,
    })
    return { initResponse, mediaId: upload.id, put, upload }
  }

  async function upload(token: string, kind: MediaKind, options = {}) {
    const result = await uploadRaw(token, kind, options)
    if (!result.put) throw new Error('Upload was not started.')
    expectStatus(result.put, 200)
    return result.mediaId
  }

  async function send(
    token: string,
    chatId: string,
    body: unknown,
  ): Promise<{ status: number; message: Record<string, unknown>; raw: Response }> {
    const raw = await api(token, `/api/chats/${chatId}/messages`, 'POST', body)
    const json = (await raw.json()) as {
      message?: Record<string, unknown>
      error?: string
    }
    return { status: raw.status, message: json.message ?? {}, raw }
  }

  async function sendText(token: string, chatId: string, body: string, extra = {}) {
    const result = await send(token, chatId, { body, ...extra })
    expectStatus(result.raw, 201)
    return result.message as unknown as {
      id: string
      body: string
      senderId: string
      senderName: string
      kind: string
      media: null | {
        id: string
        url: string | null
        expired: boolean
        expiresAt: number | null
        kind: string
      }
      replyTo: { id: string; senderName: string; body: string; deleted: boolean } | null
      reactions: { emoji: string; count: number; mine: boolean }[]
      pinnedAt: number | null
      clientId: string | null
    }
  }

  async function sendMedia(
    token: string,
    chatId: string,
    kind: MediaKind,
    options: { body?: string; upload?: Parameters<typeof uploadRaw>[2] } = {},
  ) {
    const mediaId = await upload(token, kind, options.upload)
    const result = await send(token, chatId, {
      kind,
      mediaId,
      ...(options.body === undefined ? {} : { body: options.body }),
    })
    expectStatus(result.raw, 201)
    return { mediaId, message: result.message }
  }

  async function reset() {
    await db.run(
      `TRUNCATE TABLE reactions, messages, chat_members, chat_bans, chats, media, contacts, blocks, reports, sessions, verification_codes, users RESTART IDENTITY CASCADE`,
    )
    sent.length = 0
    limiter.reset()
    hub.pushed.length = 0
    mailMode = 'sent'
    failMail = false
  }

  return {
    app,
    db,
    storage,
    hub,
    core,
    config,
    sent,
    request,
    call,
    api,
    start,
    resend,
    verify,
    setDisplayName,
    signup,
    givePassword,
    member,
    chatList,
    chatIdFor,
    uploadRaw,
    upload,
    send,
    sendText,
    sendMedia,
    reset,
    setMailMode: (mode: 'sent' | 'logged') => {
      mailMode = mode
    },
    setFailMail: (fail: boolean) => {
      failMail = fail
    },
    clearPushed: () => {
      hub.pushed.length = 0
    },
  }
}

export function expectStatus(response: Response, status: number): void {
  if (response.status !== status) {
    throw new Error(`Expected status ${status}, got ${response.status}`)
  }
}
