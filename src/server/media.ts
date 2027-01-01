import type { MediaInfo, MediaKind, MediaUpload } from '../shared/types'
import type { Config } from './config'
import type { Db } from './db'
import type { Storage } from './storage'

export type Core = {
  db: Db
  storage: Storage
  config: Config
}

export type MediaRow = {
  id: string
  owner_id: string
  kind: MediaKind
  mime_type: string
  size_bytes: number
  file_name: string | null
  duration_ms: number | null
  width: number | null
  height: number | null
  storage_key: string
  thumbnail_media_id: string | null
  status: 'pending' | 'ready' | 'deleted'
  expires_at: number | null
  deleted_at: number | null
  created_at: number
}

export const MEDIA_COLUMNS =
  'id, owner_id, kind, mime_type, size_bytes, file_name, duration_ms, width, height, storage_key, thumbnail_media_id, status, expires_at, deleted_at, created_at'

export async function getMediaRow(
  db: Db,
  id: string,
): Promise<MediaRow | null> {
  return db.one<MediaRow>(
    `SELECT ${MEDIA_COLUMNS} FROM media WHERE id = $1`,
    [id],
  )
}

export async function getMediaRows(
  db: Db,
  ids: string[],
): Promise<Map<string, MediaRow>> {
  const map = new Map<string, MediaRow>()
  if (ids.length === 0) return map
  const unique = [...new Set(ids)]
  const rows = await db.query<MediaRow>(
    `SELECT ${MEDIA_COLUMNS} FROM media WHERE id = ANY($1::text[])`,
    [unique],
  )
  for (const row of rows) map.set(row.id, row)
  return map
}

export function isMediaGone(row: MediaRow, now: number): boolean {
  return (
    row.status === 'deleted' ||
    row.deleted_at !== null ||
    (row.expires_at !== null && row.expires_at <= now)
  )
}

/** A short-lived download URL, or null when the file expired or is gone. */
export async function mediaUrl(
  core: Core,
  row: MediaRow,
  now: number,
): Promise<string | null> {
  if (row.status !== 'ready' || isMediaGone(row, now)) return null
  try {
    return await core.storage.presignGet(
      row.storage_key,
      row.mime_type,
      row.file_name,
      now,
    )
  } catch {
    return null
  }
}

export async function mediaInfo(
  core: Core,
  row: MediaRow,
  now: number,
): Promise<MediaInfo> {
  const expired = row.status !== 'ready' || isMediaGone(row, now)
  const url = expired ? null : await mediaUrl(core, row, now)
  let thumbnailUrl: string | null = null
  if (!expired) {
    if (row.thumbnail_media_id) {
      const thumb = await getMediaRow(core.db, row.thumbnail_media_id)
      thumbnailUrl = thumb ? await mediaUrl(core, thumb, now) : null
    } else if (row.kind === 'photo') {
      thumbnailUrl = url
    }
  }
  return {
    id: row.id,
    kind: row.kind,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    fileName: row.file_name,
    durationMs: row.duration_ms,
    width: row.width,
    height: row.height,
    url,
    thumbnailUrl,
    expired,
    expiresAt: row.expires_at,
  }
}

/** Media bytes that count toward the user's quota (live and pending). */
export async function activeMediaBytes(
  db: Db,
  userId: string,
  now: number,
): Promise<number> {
  const row = await db.one<{ total: number | null }>(
    `SELECT SUM(size_bytes) AS total FROM media
     WHERE owner_id = $1 AND deleted_at IS NULL AND status IN ('pending', 'ready')
       AND (expires_at IS NULL OR expires_at > $2)`,
    [userId, now],
  )
  return Number(row?.total ?? 0)
}

/** Bytes uploaded (or started) in the last 24 hours. */
export async function dailyUploadBytes(
  db: Db,
  userId: string,
  now: number,
): Promise<number> {
  const row = await db.one<{ total: number | null }>(
    `SELECT SUM(size_bytes) AS total FROM media
     WHERE owner_id = $1 AND created_at > $2 AND kind != 'avatar'`,
    [userId, now - 24 * 60 * 60 * 1000],
  )
  return Number(row?.total ?? 0)
}

const EXTENSIONS: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'audio/ogg': '.ogg',
  'audio/mp4': '.m4a',
  'audio/webm': '.weba',
  'audio/mpeg': '.mp3',
  'audio/aac': '.aac',
  'audio/flac': '.flac',
  'audio/wav': '.wav',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
}

export async function createMediaRow(
  core: Core,
  ownerId: string,
  input: {
    kind: MediaKind
    mimeType: string
    sizeBytes: number
    fileName: string | null
    durationMs: number | null
    width: number | null
    height: number | null
  },
  now: number,
): Promise<{ row: MediaRow; upload: MediaUpload }> {
  const id = crypto.randomUUID()
  const key = `u/${ownerId}/${id}${EXTENSIONS[input.mimeType] ?? ''}`
  const expiresAt =
    input.kind === 'avatar' || input.kind === 'sticker'
      ? null
      : now + core.config.mediaTtlDays * 24 * 60 * 60 * 1000
  const row: MediaRow = {
    id,
    owner_id: ownerId,
    kind: input.kind,
    mime_type: input.mimeType,
    size_bytes: input.sizeBytes,
    file_name: input.fileName,
    duration_ms: input.durationMs,
    width: input.width,
    height: input.height,
    storage_key: key,
    thumbnail_media_id: null,
    status: 'pending',
    expires_at: expiresAt,
    deleted_at: null,
    created_at: now,
  }
  await core.db.run(
    `INSERT INTO media (${MEDIA_COLUMNS}) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
    [
      row.id,
      row.owner_id,
      row.kind,
      row.mime_type,
      row.size_bytes,
      row.file_name,
      row.duration_ms,
      row.width,
      row.height,
      row.storage_key,
      row.thumbnail_media_id,
      row.status,
      row.expires_at,
      row.deleted_at,
      row.created_at,
    ],
  )
  const signed = await core.storage.presignPut(
    key,
    input.mimeType,
    input.sizeBytes,
    now,
  )
  return {
    row,
    upload: {
      id: row.id,
      kind: row.kind,
      uploadUrl: signed.url,
      uploadMethod: signed.method,
      uploadHeaders: signed.headers,
      expiresAt: row.expires_at,
    },
  }
}

/**
 * Checks that the file really arrived in storage and has the declared size,
 * then marks it ready to attach.
 */
export async function verifyMediaUploaded(
  core: Core,
  row: MediaRow,
): Promise<boolean> {
  if (row.status === 'ready') return true
  if (row.status !== 'pending') return false
  const head = await core.storage.head(row.storage_key)
  if (!head || head.size !== row.size_bytes) return false
  await core.db.run(
    "UPDATE media SET status = 'ready' WHERE id = $1 AND status = 'pending'",
    [row.id],
  )
  row.status = 'ready'
  return true
}

/** Deletes the stored object and marks the row deleted. */
export async function deleteMediaRecord(
  core: Core,
  row: MediaRow,
  now: number,
): Promise<void> {
  await core.storage.delete(row.storage_key)
  await core.db.run(
    "UPDATE media SET status = 'deleted', deleted_at = COALESCE(deleted_at, $2) WHERE id = $1",
    [row.id, now],
  )
}

/**
 * Deletes a media file when no live message points to it anymore. Forwarded
 * messages share one media row, so the file stays while a copy exists.
 */
export async function releaseMediaIfUnused(
  core: Core,
  mediaId: string,
  now: number,
): Promise<void> {
  const row = await getMediaRow(core.db, mediaId)
  if (!row || row.status === 'deleted') return
  const refs = await core.db.one<{ count: number }>(
    `SELECT (
       (SELECT COUNT(*) FROM messages WHERE media_id = $1 AND deleted_at IS NULL)
       + (SELECT COUNT(*) FROM story_media sm JOIN stories s ON s.id = sm.story_id
          WHERE sm.media_id = $1 AND s.deleted_at IS NULL)
       + (SELECT COUNT(*) FROM post_media pm JOIN posts p ON p.id = pm.post_id
          WHERE pm.media_id = $1 AND p.deleted_at IS NULL)
       + (SELECT COUNT(*) FROM stickers WHERE media_id = $1)
       + (SELECT COUNT(*) FROM business_catalog WHERE media_id = $1)
       + (SELECT COUNT(*) FROM story_highlights WHERE cover_media_id = $1)
       + (SELECT COUNT(*) FROM media WHERE thumbnail_media_id = $1 AND deleted_at IS NULL)
     ) AS count`,
    [mediaId],
  )
  if (Number(refs?.count ?? 0) > 0) return
  await deleteMediaRecord(core, row, now)
}

/** Deletes one media row and its stored file (used for replaced avatars). */
export async function removeMedia(
  core: Core,
  mediaId: string | null,
  now: number,
): Promise<void> {
  if (!mediaId) return
  const row = await getMediaRow(core.db, mediaId)
  if (!row || row.status === 'deleted') return
  await deleteMediaRecord(core, row, now)
}

/**
 * Daily cleanup job. Expired message media and abandoned uploads are deleted
 * from storage and marked deleted in the database.
 */
export async function cleanupMedia(
  core: Core,
  now = Date.now(),
): Promise<number> {
  const pendingCutoff = now - 60 * 60 * 1000
  const rows = await core.db.query<MediaRow>(
    `SELECT ${MEDIA_COLUMNS} FROM media
     WHERE deleted_at IS NULL AND (
       (status = 'ready' AND expires_at IS NOT NULL AND expires_at <= $1)
       OR (status = 'pending' AND (created_at <= $2 OR (expires_at IS NOT NULL AND expires_at <= $1)))
     )
     LIMIT 500`,
    [now, pendingCutoff],
  )
  for (const row of rows) await deleteMediaRecord(core, row, now)
  return rows.length
}
