import { FCHAT_KIND, getMembership } from '../chats'
import type { FeatureContext } from '../feature-context'
import {
  cleanOptionalText,
  cleanText,
  isId,
  onlyKeys,
  parseBody,
  readIdList,
} from '../http'
import {
  activeMediaBytes,
  dailyUploadBytes,
  getMediaRow,
  getMediaRows,
  isMediaGone,
  mediaInfo,
  mediaUrl,
  releaseMediaIfUnused,
  verifyMediaUploaded,
} from '../media'

const PACK_NAME_PATTERN = /^[a-z][a-z0-9_]{2,31}$/

export function registerMediaExtraFeatures(ctx: FeatureContext): void {
  const { app, core } = ctx
  const { db } = core

  app.get('/api/media/usage', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const now = Date.now()
    const used = await activeMediaBytes(db, session.user.id, now)
    const daily = await dailyUploadBytes(db, session.user.id, now)
    const rows = await db.query<{ kind: string; total: number; bytes: number }>(
      `SELECT kind, COUNT(*) AS total, COALESCE(SUM(size_bytes), 0) AS bytes FROM media
       WHERE owner_id = $1 AND deleted_at IS NULL AND status IN ('pending', 'ready')
         AND (expires_at IS NULL OR expires_at > $2)
       GROUP BY kind`,
      [session.user.id, now],
    )
    const counts: Record<string, { count: number; bytes: number }> = {}
    for (const row of rows) {
      counts[row.kind] = { count: Number(row.total), bytes: Number(row.bytes) }
    }
    return c.json({
      usedBytes: used,
      quotaBytes: core.config.userMediaQuotaBytes,
      remainingBytes: Math.max(0, core.config.userMediaQuotaBytes - used),
      dailyUsedBytes: daily,
      dailyLimitBytes: core.config.userDailyUploadBytes,
      mediaTtlDays: core.config.mediaTtlDays,
      counts,
    })
  })

  app.get('/api/media/:id/thumbnail', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const mediaId = c.req.param('id')
    if (!isId(mediaId)) return c.json({ error: 'Media not found.' }, 404)
    const row = await getMediaRow(db, mediaId)
    const now = Date.now()
    if (!row || row.status !== 'ready' || isMediaGone(row, now)) {
      return c.json({ error: 'Media not found.' }, 404)
    }
    let allowed = row.owner_id === session.user.id
    if (!allowed) {
      const msg = await db.one<{ found: number }>(
        `SELECT 1 AS found FROM messages m
         JOIN chat_members cm ON cm.chat_id = m.chat_id AND cm.user_id = $2
         WHERE m.media_id = $1 AND m.deleted_at IS NULL LIMIT 1`,
        [row.id, session.user.id],
      )
      allowed = Boolean(msg)
    }
    if (!allowed) {
      const avatar = await db.one<{ found: number }>(
        'SELECT 1 AS found FROM users WHERE avatar_media_id = $1 LIMIT 1',
        [row.id],
      )
      allowed = Boolean(avatar)
    }
    if (!allowed) {
      const sticker = await db.one<{ found: number }>(
        'SELECT 1 AS found FROM stickers WHERE media_id = $1 LIMIT 1',
        [row.id],
      )
      allowed = Boolean(sticker)
    }
    if (!allowed) return c.json({ error: 'Media not found.' }, 404)
    const target = row.thumbnail_media_id
      ? await getMediaRow(db, row.thumbnail_media_id)
      : row.kind === 'photo'
        ? row
        : null
    if (!target) return c.json({ error: 'Thumbnail not available.' }, 404)
    const url = await mediaUrl(core, target, now)
    if (!url) return c.json({ error: 'Thumbnail not available.' }, 404)
    return c.json({
      url,
      expiresAt: now + core.config.downloadUrlTtlMs,
    })
  })

  app.put('/api/media/:id/thumbnail', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const mediaId = c.req.param('id')
    if (!isId(mediaId)) return c.json({ error: 'Media not found.' }, 404)
    const row = await getMediaRow(db, mediaId)
    if (!row || row.owner_id !== session.user.id) {
      return c.json({ error: 'Media not found.' }, 404)
    }
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['thumbnailMediaId'])) {
      return c.json({ error: 'Send a thumbnailMediaId.' }, 400)
    }
    if (body.thumbnailMediaId === null) {
      await db.run('UPDATE media SET thumbnail_media_id = NULL WHERE id = $1', [
        row.id,
      ])
      return c.json({ ok: true, thumbnailMediaId: null })
    }
    if (!isId(body.thumbnailMediaId)) {
      return c.json({ error: 'Send a valid thumbnail image.' }, 400)
    }
    const thumb = await getMediaRow(db, body.thumbnailMediaId)
    if (!thumb || thumb.owner_id !== session.user.id || thumb.kind !== 'photo') {
      return c.json({ error: 'Thumbnail image not found.' }, 404)
    }
    if (isMediaGone(thumb, Date.now()) || !(await verifyMediaUploaded(core, thumb))) {
      return c.json({ error: 'Upload the thumbnail image first.' }, 400)
    }
    await db.run('UPDATE media SET thumbnail_media_id = $1 WHERE id = $2', [
      thumb.id,
      row.id,
    ])
    return c.json({ ok: true, thumbnailMediaId: thumb.id })
  })

  type GalleryMessage = {
    seq: number
    id: string
    chat_id: string
    sender_id: string
    body: string
    kind: string
    media_id: string | null
    preview: string | null
    created_at: number
    sender_name: string | null
  }

  async function galleryRows(
    userId: string,
    chatId: string,
    type: string,
    before: string | null,
    limit: number,
  ): Promise<GalleryMessage[] | 'bad'> {
    const params: unknown[] = [chatId, userId, Date.now()]
    const where = [
      'm.chat_id = $1',
      'm.deleted_at IS NULL',
      '(m.expires_at IS NULL OR m.expires_at > $3)',
      'NOT EXISTS (SELECT 1 FROM message_hides h WHERE h.message_id = m.id AND h.user_id = $2)',
    ]
    const kinds: Record<string, string[]> = {
      photo: ['photo'],
      video: ['video'],
      video_note: ['video_note'],
      audio: ['audio'],
      voice: ['voice'],
      document: ['document'],
      sticker: ['sticker'],
    }
    if (type === 'links') {
      where.push("(m.preview IS NOT NULL OR m.body ILIKE '%http%')")
    } else if (type === 'all' || type === 'media') {
      where.push('m.media_id IS NOT NULL')
    } else if (kinds[type]) {
      params.push(kinds[type])
      where.push(`m.media_id IS NOT NULL AND md.kind = ANY($${params.length}::text[])`)
    } else {
      return 'bad'
    }
    if (before) {
      const anchor = await db.one<{ seq: number }>(
        'SELECT seq FROM messages WHERE id = $1 AND chat_id = $2',
        [before, chatId],
      )
      if (anchor) {
        params.push(anchor.seq)
        where.push(`m.seq < $${params.length}`)
      }
    }
    params.push(limit)
    const rows = await db.query<GalleryMessage>(
      `SELECT m.seq, m.id, m.chat_id, m.sender_id, m.body, m.kind, m.media_id,
              m.preview, m.created_at, COALESCE(u.display_name, b.name) AS sender_name
       FROM messages m
       LEFT JOIN media md ON md.id = m.media_id
       LEFT JOIN users u ON u.id = m.sender_id
       LEFT JOIN bots b ON b.id = m.sender_id
       WHERE ${where.join(' AND ')}
       ORDER BY m.seq DESC LIMIT $${params.length}`,
      params,
    )
    return rows
  }

  app.get('/api/chats/:id/media', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('id')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    if (membership.chat.kind === FCHAT_KIND)
      return c.json({ error: 'FChat has no shared media.' }, 403)
    const type = c.req.query('type') ?? 'photo'
    const limit = Math.min(100, Math.max(1, Number(c.req.query('limit')) || 50))
    const rows = await galleryRows(
      session.user.id,
      chatId,
      type,
      c.req.query('before') || null,
      limit,
    )
    if (rows === 'bad') return c.json({ error: 'Choose a valid media type.' }, 400)
    if (type === 'links') {
      const items = rows.map((row) => {
        let preview = null
        if (row.preview) {
          try {
            preview = JSON.parse(row.preview)
          } catch {
            preview = null
          }
        }
        const match = /https?:\/\/[^\s<>"']+/i.exec(row.body)
        return {
          messageId: row.id,
          chatId,
          senderName: row.sender_name ?? 'User',
          url: preview?.url ?? match?.[0] ?? null,
          preview,
          body: row.body,
          createdAt: row.created_at,
        }
      })
      return c.json({ type, items, nextBefore: rows.length ? rows[rows.length - 1]!.id : null })
    }
    const media = await getMediaRows(
      db,
      rows.map((row) => row.media_id).filter((value): value is string => Boolean(value)),
    )
    const items = []
    for (const row of rows) {
      const mediaRow = row.media_id ? media.get(row.media_id) : undefined
      if (!mediaRow) continue
      items.push({
        messageId: row.id,
        chatId,
        senderName: row.sender_name ?? 'User',
        createdAt: row.created_at,
        body: row.body,
        media: await mediaInfo(core, mediaRow, Date.now()),
      })
    }
    return c.json({ type, items, nextBefore: rows.length ? rows[rows.length - 1]!.id : null })
  })

  app.get('/api/chats/:id/links', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('id')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    const rows = await galleryRows(session.user.id, chatId, 'links', null, 100)
    if (rows === 'bad') return c.json({ links: [] })
    return c.json({
      links: rows
        .map((row) => {
          let preview = null
          if (row.preview) {
            try {
              preview = JSON.parse(row.preview)
            } catch {
              preview = null
            }
          }
          const match = /https?:\/\/[^\s<>"']+/i.exec(row.body)
          return {
            messageId: row.id,
            url: preview?.url ?? match?.[0] ?? null,
            preview,
            body: row.body,
            createdAt: row.created_at,
            senderName: row.sender_name ?? 'User',
          }
        })
        .filter((item) => item.url),
    })
  })

  /* ------------------------------------------------ Sticker / emoji packs */
  type PackRow = {
    id: string
    owner_id: string | null
    name: string
    title: string
    kind: string
    created_at: number
  }

  async function packView(pack: PackRow, userId: string) {
    const stickers = await db.query<{
      id: string
      media_id: string
      emoji: string | null
      position: number
    }>(
      'SELECT id, media_id, emoji, position FROM stickers WHERE pack_id = $1 ORDER BY position ASC',
      [pack.id],
    )
    const media = await getMediaRows(db, stickers.map((row) => row.media_id))
    const now = Date.now()
    const installed = await db.one<{ found: number }>(
      'SELECT 1 AS found FROM installed_packs WHERE user_id = $1 AND pack_id = $2',
      [userId, pack.id],
    )
    const items = []
    for (const row of stickers) {
      const mediaRow = media.get(row.media_id)
      if (!mediaRow) continue
      items.push({
        id: row.id,
        emoji: row.emoji,
        position: row.position,
        media: await mediaInfo(core, mediaRow, now),
      })
    }
    return {
      id: pack.id,
      ownerId: pack.owner_id,
      name: pack.name,
      title: pack.title,
      kind: pack.kind,
      createdAt: pack.created_at,
      installed: Boolean(installed),
      stickers: items,
    }
  }

  async function loadPack(id: string): Promise<PackRow | null> {
    return db.one<PackRow>(
      'SELECT id, owner_id, name, title, kind, created_at FROM sticker_packs WHERE id = $1',
      [id],
    )
  }

  app.get('/api/sticker-packs/mine', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const rows = await db.query<PackRow>(
      'SELECT id, owner_id, name, title, kind, created_at FROM sticker_packs WHERE owner_id = $1 ORDER BY created_at DESC',
      [session.user.id],
    )
    const packs = []
    for (const row of rows) packs.push(await packView(row, session.user.id))
    return c.json({ packs })
  })

  app.get('/api/sticker-packs/installed', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const rows = await db.query<PackRow>(
      `SELECT p.id, p.owner_id, p.name, p.title, p.kind, p.created_at
       FROM installed_packs i JOIN sticker_packs p ON p.id = i.pack_id
       WHERE i.user_id = $1 ORDER BY i.installed_at DESC`,
      [session.user.id],
    )
    const packs = []
    for (const row of rows) packs.push(await packView(row, session.user.id))
    return c.json({ packs })
  })

  app.get('/api/sticker-packs/search', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const q = (c.req.query('q') ?? '').trim().toLowerCase()
    if (q.length > 60) return c.json({ error: 'The search text is too long.' }, 400)
    const rows = await db.query<PackRow>(
      `SELECT id, owner_id, name, title, kind, created_at FROM sticker_packs
       WHERE ($1 = '' OR name LIKE $2 OR LOWER(title) LIKE $3)
       ORDER BY created_at DESC LIMIT 30`,
      [q, `${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`, `%${q}%`],
    )
    const packs = []
    for (const row of rows) packs.push(await packView(row, session.user.id))
    return c.json({ packs })
  })

  app.post('/api/sticker-packs', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['name', 'title', 'kind']))
      return c.json({ error: 'Send a pack name and title.' }, 400)
    if (typeof body.name !== 'string')
      return c.json({ error: 'Send a pack name.' }, 400)
    const name = body.name.trim().toLowerCase()
    if (!PACK_NAME_PATTERN.test(name))
      return c.json(
        { error: 'Use 3 to 32 characters. Start with a letter. Use letters, numbers and _.' },
        400,
      )
    const title = cleanText(body.title, 1, 60)
    if (!title) return c.json({ error: 'Use 1 to 60 characters for the title.' }, 400)
    const kind = body.kind ?? 'sticker'
    if (kind !== 'sticker' && kind !== 'emoji')
      return c.json({ error: 'Choose sticker or emoji.' }, 400)
    const count = await db.one<{ count: number }>(
      'SELECT COUNT(*) AS count FROM sticker_packs WHERE owner_id = $1',
      [session.user.id],
    )
    if (Number(count?.count ?? 0) >= 20)
      return c.json({ error: 'You can create up to 20 packs.' }, 400)
    const taken = await db.one<{ id: string }>(
      'SELECT id FROM sticker_packs WHERE name = $1 AND owner_id = $2',
      [name, session.user.id],
    )
    if (taken) return c.json({ error: 'You already have a pack with this name.' }, 409)
    const id = crypto.randomUUID()
    const now = Date.now()
    await db.run(
      `INSERT INTO sticker_packs (id, owner_id, name, title, kind, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [id, session.user.id, name, title, kind, now],
    )
    return c.json({ pack: await packView((await loadPack(id))!, session.user.id) }, 201)
  })

  app.post('/api/sticker-packs/:id/install', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const pack = await loadPack(c.req.param('id'))
    if (!pack) return c.json({ error: 'Sticker pack not found.' }, 404)
    await db.run(
      `INSERT INTO installed_packs (user_id, pack_id, installed_at) VALUES ($1, $2, $3)
       ON CONFLICT DO NOTHING`,
      [session.user.id, pack.id, Date.now()],
    )
    return c.json({ ok: true })
  })

  app.delete('/api/sticker-packs/:id/install', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    await db.run('DELETE FROM installed_packs WHERE user_id = $1 AND pack_id = $2', [
      session.user.id,
      c.req.param('id'),
    ])
    return c.json({ ok: true })
  })

  app.get('/api/sticker-packs/:id', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const pack = await loadPack(c.req.param('id'))
    if (!pack) return c.json({ error: 'Sticker pack not found.' }, 404)
    return c.json({ pack: await packView(pack, session.user.id) })
  })

  app.patch('/api/sticker-packs/:id', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const pack = await loadPack(c.req.param('id'))
    if (!pack || pack.owner_id !== session.user.id)
      return c.json({ error: 'Sticker pack not found.' }, 404)
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['title']))
      return c.json({ error: 'Send a new title.' }, 400)
    const title = cleanText(body.title, 1, 60)
    if (!title) return c.json({ error: 'Use 1 to 60 characters for the title.' }, 400)
    await db.run('UPDATE sticker_packs SET title = $1 WHERE id = $2', [title, pack.id])
    return c.json({ pack: await packView({ ...pack, title }, session.user.id) })
  })

  app.post('/api/sticker-packs/:id/stickers', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const pack = await loadPack(c.req.param('id'))
    if (!pack || pack.owner_id !== session.user.id)
      return c.json({ error: 'Sticker pack not found.' }, 404)
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['mediaId', 'emoji']) || !isId(body.mediaId))
      return c.json({ error: 'Upload a sticker image first.' }, 400)
    const media = await getMediaRow(db, body.mediaId)
    if (!media || media.owner_id !== session.user.id || media.kind !== 'sticker')
      return c.json({ error: 'Sticker image not found.' }, 404)
    if (isMediaGone(media, Date.now()) || !(await verifyMediaUploaded(core, media)))
      return c.json({ error: 'Upload the sticker image first.' }, 400)
    let emoji: string | null = null
    if (body.emoji !== undefined && body.emoji !== null) {
      emoji = cleanOptionalText(body.emoji, 16) ?? null
      if (emoji === undefined) return c.json({ error: 'Send a short emoji.' }, 400)
    }
    const count = await db.one<{ count: number }>(
      'SELECT COUNT(*) AS count FROM stickers WHERE pack_id = $1',
      [pack.id],
    )
    if (Number(count?.count ?? 0) >= 120)
      return c.json({ error: 'A pack can have up to 120 stickers.' }, 400)
    const id = crypto.randomUUID()
    await db.run(
      'INSERT INTO stickers (id, pack_id, media_id, emoji, position) VALUES ($1, $2, $3, $4, $5)',
      [id, pack.id, media.id, emoji, Number(count?.count ?? 0)],
    )
    return c.json({ sticker: { id, packId: pack.id, mediaId: media.id, emoji } }, 201)
  })

  app.delete('/api/sticker-packs/:id/stickers/:stickerId', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const pack = await loadPack(c.req.param('id'))
    if (!pack || pack.owner_id !== session.user.id)
      return c.json({ error: 'Sticker pack not found.' }, 404)
    const row = await db.one<{ id: string; media_id: string }>(
      'SELECT id, media_id FROM stickers WHERE id = $1 AND pack_id = $2',
      [c.req.param('stickerId'), pack.id],
    )
    if (!row) return c.json({ error: 'Sticker not found.' }, 404)
    await db.run('DELETE FROM stickers WHERE id = $1', [row.id])
    await releaseMediaIfUnused(core, row.media_id, Date.now())
    return c.json({ ok: true })
  })

  app.delete('/api/sticker-packs/:id', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const pack = await loadPack(c.req.param('id'))
    if (!pack || pack.owner_id !== session.user.id)
      return c.json({ error: 'Sticker pack not found.' }, 404)
    const stickers = await db.query<{ media_id: string }>(
      'SELECT media_id FROM stickers WHERE pack_id = $1',
      [pack.id],
    )
    await db.run('DELETE FROM stickers WHERE pack_id = $1', [pack.id])
    await db.run('DELETE FROM installed_packs WHERE pack_id = $1', [pack.id])
    await db.run('DELETE FROM sticker_packs WHERE id = $1', [pack.id])
    for (const sticker of stickers)
      await releaseMediaIfUnused(core, sticker.media_id, Date.now())
    return c.json({ ok: true })
  })

  // Keeps the helper imports used when packs are extended later.
  void readIdList
}
