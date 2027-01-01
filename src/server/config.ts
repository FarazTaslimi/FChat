const MB = 1024 * 1024

export type MediaKind =
  | 'photo'
  | 'voice'
  | 'video_note'
  | 'video'
  | 'audio'
  | 'document'
  | 'avatar'
  | 'sticker'

export type MessageKind =
  | 'text'
  | 'photo'
  | 'voice'
  | 'video_note'
  | 'video'
  | 'audio'
  | 'document'
  | 'sticker'
  | 'poll'
  | 'location'

export const MESSAGE_MEDIA_KINDS: MediaKind[] = [
  'photo',
  'voice',
  'video_note',
  'video',
  'audio',
  'document',
]

export type MediaLimit = {
  maxBytes: number
  maxDurationMs: number | null
  /** null means any mime type is accepted. */
  mimeTypes: string[] | null
  /** false for avatars: they never expire. */
  expires: boolean
}

/**
 * Limits per media kind. The client compresses before upload, and the
 * server checks these values again.
 */
export const MEDIA_LIMITS: Record<MediaKind, MediaLimit> = {
  photo: {
    maxBytes: 10 * MB,
    maxDurationMs: null,
    mimeTypes: ['image/jpeg', 'image/png', 'image/webp'],
    expires: true,
  },
  // Voice messages are recorded live on the device, not picked from files.
  voice: {
    maxBytes: 10 * MB,
    maxDurationMs: 5 * 60_000,
    mimeTypes: ['audio/ogg', 'audio/mp4', 'audio/webm', 'audio/mpeg', 'audio/aac'],
    expires: true,
  },
  // Round video messages are recorded live on the device.
  video_note: {
    maxBytes: 25 * MB,
    maxDurationMs: 60_000,
    mimeTypes: ['video/mp4', 'video/webm'],
    expires: true,
  },
  video: {
    maxBytes: 25 * MB,
    maxDurationMs: 3 * 60_000,
    mimeTypes: ['video/mp4', 'video/webm', 'video/quicktime'],
    expires: true,
  },
  audio: {
    maxBytes: 25 * MB,
    maxDurationMs: 60 * 60_000,
    mimeTypes: [
      'audio/mpeg',
      'audio/mp4',
      'audio/ogg',
      'audio/aac',
      'audio/flac',
      'audio/wav',
      'audio/webm',
    ],
    expires: true,
  },
  // Any file type. A document can be an audio file, a video file, a PDF,
  // or anything else. It is different from a voice or video message.
  document: {
    maxBytes: 25 * MB,
    maxDurationMs: null,
    mimeTypes: null,
    expires: true,
  },
  avatar: {
    maxBytes: 5 * MB,
    maxDurationMs: null,
    mimeTypes: ['image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/webm'],
    expires: false,
  },
  // Sticker and custom-emoji images. They do not expire.
  sticker: {
    maxBytes: 2 * MB,
    maxDurationMs: null,
    mimeTypes: ['image/webp', 'image/png', 'image/jpeg'],
    expires: false,
  },
}

export type Config = {
  appOrigin: string | null
  mediaTtlDays: number
  userMediaQuotaBytes: number
  userDailyUploadBytes: number
  samvaApiKey: string | null
  samvaFrom: string | null
  /** Local development returns the code in the JSON response. */
  devCodes: boolean
  /** Upload URLs live for 15 minutes. */
  uploadUrlTtlMs: number
  /** Download URLs live for 1 hour. */
  downloadUrlTtlMs: number
  /** Firebase service account JSON for push notifications (null = off). */
  fcmServiceAccount: string | null
  /** OpenAI-compatible AI endpoint. All null = AI endpoints answer 503. */
  aiBaseUrl: string | null
  aiApiKey: string | null
  aiModel: string | null
  /** Delete accounts with no activity for this many days (0 = off). */
  inactivityDays: number
  /** Shared API key for the apps (null = API is locked). */
  apiKey: string | null
  /** Main value of the X-Client-Source header (default android). */
  apiSource: string
  /** All accepted X-Client-Source values (android and windows by default). */
  apiSources: string[]
  /** STUN/TURN configuration for WebRTC calls. */
  stunUrls: string[]
  turnUrl: string | null
  turnUsername: string | null
  turnCredential: string | null
  turnSecret: string | null
}

function intFromEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
): number {
  const raw = env[name]
  if (!raw) return fallback
  const value = Number(raw)
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

export function apiSourcesFromEnv(env: NodeJS.ProcessEnv, apiSource: string): string[] {
  const values = new Set<string>([apiSource, 'windows'])
  for (const item of (env.API_SOURCES ?? '').split(',')) {
    const value = item.trim().toLowerCase()
    if (value) values.add(value)
  }
  return [...values]
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const appOrigin = env.APP_ORIGIN?.trim() || null
  const apiSource = env.API_SOURCE?.trim().toLowerCase() || 'android'
  const stunRaw = env.STUN_URLS?.trim()
  const stunUrls = stunRaw
    ? stunRaw.split(',').map((s) => s.trim()).filter(Boolean)
    : ['stun:stun.l.google.com:19302']
  return {
    appOrigin,
    mediaTtlDays: intFromEnv(env, 'MEDIA_TTL_DAYS', 30),
    userMediaQuotaBytes:
      intFromEnv(env, 'USER_MEDIA_QUOTA_MB', 1024) * MB,
    userDailyUploadBytes:
      intFromEnv(env, 'USER_DAILY_UPLOAD_MB', 200) * MB,
    samvaApiKey: env.SAMVA_API_KEY?.trim() || null,
    samvaFrom: env.SAMVA_FROM?.trim() || null,
    devCodes: !appOrigin,
    uploadUrlTtlMs: 15 * 60_000,
    downloadUrlTtlMs: 60 * 60_000,
    fcmServiceAccount: env.FCM_SERVICE_ACCOUNT?.trim() || null,
    aiBaseUrl: env.AI_API_BASE?.trim().replace(/\/$/, '') || null,
    aiApiKey: env.AI_API_KEY?.trim() || null,
    aiModel: env.AI_MODEL?.trim() || null,
    inactivityDays: intFromEnv(env, 'ACCOUNT_INACTIVITY_DAYS', 365),
    apiKey: env.API_KEY?.trim() || null,
    apiSource,
    apiSources: apiSourcesFromEnv(env, apiSource),
    stunUrls,
    turnUrl: env.TURN_URL?.trim() || null,
    turnUsername: env.TURN_USERNAME?.trim() || null,
    turnCredential: env.TURN_CREDENTIAL?.trim() || null,
    turnSecret: env.TURN_SECRET?.trim() || null,
  }
}
