import type { Story, StoryItem } from '../../shared/types'
import {
  findOrCreateDirectChat,
  getMembership,
  REACTION_EMOJIS,
  sendMessage,
} from '../chats'
import type { FeatureContext } from '../feature-context'
import {
  cleanText,
  isId,
  onlyKeys,
  parseBody,
  readIdList,
  readInt,
  readTimestamp,
} from '../http'
import { afterNewMessage } from '../message-hooks'
import { getMediaRow, getMediaRows, isMediaGone, mediaInfo, mediaUrl, verifyMediaUploaded } from '../media'

type StoryRow = {
  id: string
  user_id: string
  chat_id: string | null
  caption: string
  kind: 'photo' | 'video'
  audience: 'public' | 'contacts' | 'close_friends' | 'selected'
  expires_at: number
  created_at: number
  repost_of: string | null
  deleted_at: number | null
}

const STORY_COLUMNS =
  'id, user_id, chat_id, caption, kind, audience, expires_at, created_at, repost_of, deleted_at'

export function registerStoryFeatures(ctx: FeatureContext): void {
  const { app, core, hub } = ctx
  const { db } = core

  async function isStoryVisible(
    story: StoryRow,
    viewerId: string,
    now: number,
    ignoreExpiry = false,
  ): Promise<boolean> {
    if (story.deleted_at !== null) return false
    if (!ignoreExpiry && story.expires_at <= now) return false
    if (story.user_id === viewerId) return true
    const hidden = await db.one<{ found: number }>(
      'SELECT 1 AS found FROM story_hidden WHERE story_id = $1 AND user_id = $2',
      [story.id, viewerId],
    )
    if (hidden) return false
    if (story.chat_id) {
      const member = await getMembership(db, story.chat_id, viewerId)
      return Boolean(member)
    }
    if (story.audience === 'public') return true
    if (story.audience === 'contacts') {
      const row = await db.one<{ found: number }>(
        'SELECT 1 AS found FROM contacts WHERE owner_id = $1 AND contact_id = $2',
        [story.user_id, viewerId],
      )
      return Boolean(row)
    }
    if (story.audience === 'close_friends' || story.audience === 'selected') {
      const row = await db.one<{ found: number }>(
        'SELECT 1 AS found FROM close_friends WHERE owner_id = $1 AND user_id = $2',
        [story.user_id, viewerId],
      )
      if (row) return true
      if (story.audience === 'selected') {
        const allowed = await db.one<{ found: number }>(
          'SELECT 1 AS found FROM story_allowed WHERE story_id = $1 AND user_id = $2',
          [story.id, viewerId],
        )
        return Boolean(allowed)
      }
      return false
    }
    return false
  }

  async function hydrateStories(
    rows: StoryRow[],
    viewerId: string,
    now = Date.now(),
  ): Promise<Story[]> {
    if (rows.length === 0) return []
    const ids = rows.map((row) => row.id)
    const userIds = [...new Set(rows.map((row) => row.user_id))]
    const users = await db.query<{
      id: string
      display_name: string | null
      avatar_media_id: string | null
    }>(
      'SELECT id, display_name, avatar_media_id FROM users WHERE id = ANY($1::text[])',
      [userIds],
    )
    const userMap = new Map(users.map((user) => [user.id, user]))
    const mediaRows = await db.query<{ story_id: string; media_id: string; position: number }>(
      'SELECT story_id, media_id, position FROM story_media WHERE story_id = ANY($1::text[]) ORDER BY position ASC',
      [ids],
    )
    const mediaMap = await getMediaRows(db, mediaRows.map((row) => row.media_id))
    const avatarMap = await getMediaRows(
      db,
      users.map((user) => user.avatar_media_id).filter((value): value is string => Boolean(value)),
    )
    const avatarCache = new Map<string, string | null>()
    for (const user of users) {
      const media = user.avatar_media_id ? avatarMap.get(user.avatar_media_id) : undefined
      avatarCache.set(user.id, media ? await mediaUrl(core, media, now) : null)
    }
    const views = await db.query<{ story_id: string; count: number }>(
      'SELECT story_id, COUNT(*) AS count FROM story_views WHERE story_id = ANY($1::text[]) GROUP BY story_id',
      [ids],
    )
    const viewCount = new Map(views.map((row) => [row.story_id, Number(row.count)]))
    const myViews = await db.query<{ story_id: string }>(
      'SELECT story_id FROM story_views WHERE user_id = $1 AND story_id = ANY($2::text[])',
      [viewerId, ids],
    )
    const myViewed = new Set(myViews.map((row) => row.story_id))
    const reactions = await db.query<{ story_id: string; emoji: string; user_id: string }>(
      'SELECT story_id, emoji, user_id FROM story_reactions WHERE story_id = ANY($1::text[])',
      [ids],
    )
    const stories: Story[] = []
    for (const row of rows) {
      const author = userMap.get(row.user_id)
      const items: StoryItem[] = []
      for (const item of mediaRows.filter((media) => media.story_id === row.id)) {
        const mediaRow = mediaMap.get(item.media_id)
        if (!mediaRow) continue
        items.push({
          media: await mediaInfo(core, mediaRow, now),
          kind: mediaRow.kind === 'video' ? 'video' : 'photo',
          caption: row.caption,
        })
      }
      const mine = row.user_id === viewerId
      const aggregate = new Map<string, { count: number; mine: boolean }>()
      for (const reaction of reactions.filter((item) => item.story_id === row.id)) {
        const current = aggregate.get(reaction.emoji) ?? { count: 0, mine: false }
        current.count += 1
        if (reaction.user_id === viewerId) current.mine = true
        aggregate.set(reaction.emoji, current)
      }
      stories.push({
        id: row.id,
        userId: row.user_id,
        displayName: author?.display_name ?? 'User',
        avatarUrl: avatarCache.get(row.user_id) ?? null,
        chatId: row.chat_id,
        caption: row.caption,
        kind: row.kind,
        items,
        audience: row.audience,
        createdAt: row.created_at,
        expiresAt: row.expires_at,
        viewed: mine || myViewed.has(row.id),
        viewsCount: mine ? (viewCount.get(row.id) ?? 0) : 0,
        mine,
        repostOf: row.repost_of,
        reactions: [...aggregate.entries()]
          .map(([emoji, value]) => ({ emoji, count: value.count, mine: value.mine }))
          .sort((a, b) => REACTION_EMOJIS.indexOf(a.emoji) - REACTION_EMOJIS.indexOf(b.emoji)),
      })
    }
    return stories
  }

  /* ------------------------------------------------ Close friends */
  app.get('/api/close-friends', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const rows = await db.query<{
      id: string
      display_name: string | null
      username: string | null
    }>(
      `SELECT u.id, u.display_name, u.username FROM close_friends cf
       JOIN users u ON u.id = cf.user_id WHERE cf.owner_id = $1 ORDER BY u.display_name`,
      [session.user.id],
    )
    return c.json({
      closeFriends: rows.map((row) => ({
        id: row.id,
        displayName: row.display_name,
        username: row.username,
      })),
    })
  })

  app.put('/api/close-friends', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['userIds']))
      return c.json({ error: 'Send a user list.' }, 400)
    const ids = readIdList(body.userIds, 500)
    if (!ids) return c.json({ error: 'Send a valid user list.' }, 400)
    if (ids.includes(session.user.id))
      return c.json({ error: 'You cannot add yourself.' }, 400)
    const found = ids.length
      ? await db.query<{ id: string }>('SELECT id FROM users WHERE id = ANY($1::text[])', [ids])
      : []
    const valid = new Set(found.map((row) => row.id))
    const now = Date.now()
    await db.run('DELETE FROM close_friends WHERE owner_id = $1', [session.user.id])
    for (const id of ids) {
      if (!valid.has(id)) continue
      await db.run(
        'INSERT INTO close_friends (owner_id, user_id, created_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
        [session.user.id, id, now],
      )
    }
    return c.json({ ok: true })
  })

  /* ------------------------------------------------ Stories */
  app.get('/api/stories', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const now = Date.now()
    const rows = await db.query<StoryRow>(
      `SELECT ${STORY_COLUMNS} FROM stories WHERE deleted_at IS NULL AND expires_at > $1
       ORDER BY created_at DESC LIMIT 300`,
      [now],
    )
    const visible: StoryRow[] = []
    for (const row of rows) {
      if (await isStoryVisible(row, session.user.id, now)) visible.push(row)
    }
    return c.json({ stories: await hydrateStories(visible, session.user.id, now) })
  })

  app.post('/api/stories', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const blocked = ctx.limited(c, `story:${session.user.id}`, 30, 60 * 60_000)
    if (blocked) return blocked
    const body = parseBody(await c.req.json().catch(() => null))
    const allowed = [
      'mediaId',
      'mediaIds',
      'caption',
      'audience',
      'chatId',
      'hideFrom',
      'allowUserIds',
      'expiresInSeconds',
    ]
    if (!body || !onlyKeys(body, allowed))
      return c.json({ error: 'Send the story details.' }, 400)
    const mediaIds: string[] = []
    if (Array.isArray(body.mediaIds)) {
      if (body.mediaIds.length < 1 || body.mediaIds.length > 10)
        return c.json({ error: 'A story album has 1 to 10 media items.' }, 400)
      for (const value of body.mediaIds) {
        if (!isId(value)) return c.json({ error: 'Send valid media.' }, 400)
        mediaIds.push(value)
      }
    } else if (isId(body.mediaId)) mediaIds.push(body.mediaId)
    else return c.json({ error: 'Upload a photo or video first.' }, 400)
    const now = Date.now()
    let kind: 'photo' | 'video' | null = null
    for (const mediaId of mediaIds) {
      const media = await getMediaRow(db, mediaId)
      if (!media || media.owner_id !== session.user.id)
        return c.json({ error: 'Story media not found.' }, 404)
      if (media.kind !== 'photo' && media.kind !== 'video')
        return c.json({ error: 'Stories need a photo or a video.' }, 400)
      if (isMediaGone(media, now))
        return c.json({ error: 'This file has expired. Upload it again.', code: 'media_expired' }, 400)
      if (!(await verifyMediaUploaded(core, media)))
        return c.json({ error: 'Upload the file first.' }, 400)
      if (kind === null) kind = media.kind
    }
    const caption = body.caption === undefined ? '' : cleanText(body.caption, 0, 1000)
    if (caption === null)
      return c.json({ error: 'Keep the caption under 1000 characters.' }, 400)
    let chatId: string | null = null
    if (body.chatId !== undefined && body.chatId !== null) {
      if (!isId(body.chatId)) return c.json({ error: 'Send a valid channel.' }, 400)
      const membership = await getMembership(db, body.chatId, session.user.id)
      if (!membership || membership.chat.kind !== 'channel')
        return c.json({ error: 'Channel story not allowed here.' }, 403)
      if (membership.role !== 'owner' && membership.role !== 'admin')
        return c.json({ error: 'Only channel admins can post stories.' }, 403)
      chatId = body.chatId
    }
    const audienceRaw = body.audience ?? 'contacts'
    if (!['public', 'contacts', 'close_friends', 'selected'].includes(audienceRaw as string))
      return c.json({ error: 'Choose audience public, contacts, close_friends or selected.' }, 400)
    const audience = audienceRaw as StoryRow['audience']
    let expiresIn = 24 * 60 * 60
    if (body.expiresInSeconds !== undefined) {
      const parsed = readInt(body.expiresInSeconds, 3600, 48 * 60 * 60)
      if (parsed === null)
        return c.json({ error: 'Story time must be between 1 and 48 hours.' }, 400)
      expiresIn = parsed
    }
    const id = crypto.randomUUID()
    await db.run(
      `INSERT INTO stories (id, user_id, chat_id, caption, kind, audience, expires_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [id, session.user.id, chatId, caption, kind ?? 'photo', audience, now + expiresIn * 1000, now],
    )
    for (let i = 0; i < mediaIds.length; i++) {
      await db.run(
        'INSERT INTO story_media (story_id, media_id, position) VALUES ($1, $2, $3)',
        [id, mediaIds[i], i],
      )
    }
    if (Array.isArray(body.hideFrom)) {
      const hidden = readIdList(body.hideFrom, 500)
      if (!hidden) return c.json({ error: 'Send a valid hide list.' }, 400)
      for (const userId of hidden) {
        await db.run(
          'INSERT INTO story_hidden (story_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
          [id, userId],
        )
      }
    }
    if (audience === 'selected' && Array.isArray(body.allowUserIds)) {
      const allowed = readIdList(body.allowUserIds, 500)
      if (!allowed) return c.json({ error: 'Send a valid allow list.' }, 400)
      for (const userId of allowed) {
        await db.run(
          'INSERT INTO story_allowed (story_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
          [id, userId],
        )
      }
    }
    const row = (await db.one<StoryRow>(`SELECT ${STORY_COLUMNS} FROM stories WHERE id = $1`, [id]))!
    const stories = await hydrateStories([row], session.user.id, now)
    return c.json({ story: stories[0] }, 201)
  })

  async function loadStory(id: string): Promise<StoryRow | null> {
    return db.one<StoryRow>(`SELECT ${STORY_COLUMNS} FROM stories WHERE id = $1`, [id])
  }

  app.get('/api/stories/:id', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const row = await loadStory(c.req.param('id'))
    if (!row) return c.json({ error: 'Story not found.' }, 404)
    const now = Date.now()
    if (!(await isStoryVisible(row, session.user.id, now)))
      return c.json({ error: 'Story not found.' }, 404)
    const stories = await hydrateStories([row], session.user.id, now)
    return c.json({ story: stories[0] })
  })

  app.post('/api/stories/:id/view', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const row = await loadStory(c.req.param('id'))
    if (!row) return c.json({ error: 'Story not found.' }, 404)
    const now = Date.now()
    if (!(await isStoryVisible(row, session.user.id, now)))
      return c.json({ error: 'Story not found.' }, 404)
    await db.run(
      `INSERT INTO story_views (story_id, user_id, viewed_at) VALUES ($1, $2, $3)
       ON CONFLICT (story_id, user_id) DO NOTHING`,
      [row.id, session.user.id, now],
    )
    if (row.user_id !== session.user.id) {
      hub.push([row.user_id], {
        type: 'story.view',
        storyId: row.id,
        userId: session.user.id,
        displayName: session.user.displayName,
      })
    }
    return c.json({ ok: true })
  })

  app.get('/api/stories/:id/viewers', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const row = await loadStory(c.req.param('id'))
    if (!row) return c.json({ error: 'Story not found.' }, 404)
    if (row.user_id !== session.user.id)
      return c.json({ error: 'Only the story owner can see viewers.' }, 403)
    const viewers = await db.query<{
      id: string
      display_name: string | null
      username: string | null
      viewed_at: number
    }>(
      `SELECT u.id, u.display_name, u.username, sv.viewed_at
       FROM story_views sv JOIN users u ON u.id = sv.user_id
       WHERE sv.story_id = $1 ORDER BY sv.viewed_at DESC LIMIT 500`,
      [row.id],
    )
    return c.json({
      viewers: viewers.map((viewer) => ({
        id: viewer.id,
        displayName: viewer.display_name,
        username: viewer.username,
        viewedAt: viewer.viewed_at,
      })),
    })
  })

  app.post('/api/stories/:id/reactions', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const row = await loadStory(c.req.param('id'))
    if (!row) return c.json({ error: 'Story not found.' }, 404)
    const now = Date.now()
    if (!(await isStoryVisible(row, session.user.id, now)))
      return c.json({ error: 'Story not found.' }, 404)
    const body = parseBody(await c.req.json().catch(() => null))
    if (
      !body ||
      !onlyKeys(body, ['emoji']) ||
      typeof body.emoji !== 'string' ||
      !REACTION_EMOJIS.includes(body.emoji)
    )
      return c.json({ error: 'Choose a supported reaction.' }, 400)
    const existing = await db.one<{ found: number }>(
      'SELECT 1 AS found FROM story_reactions WHERE story_id = $1 AND user_id = $2',
      [row.id, session.user.id],
    )
    if (existing) {
      if (existing && (await db.one<{ found: number }>('SELECT 1 AS found FROM story_reactions WHERE story_id = $1 AND user_id = $2 AND emoji = $3', [row.id, session.user.id, body.emoji]))) {
        await db.run('DELETE FROM story_reactions WHERE story_id = $1 AND user_id = $2', [
          row.id,
          session.user.id,
        ])
      } else {
        await db.run(
          'UPDATE story_reactions SET emoji = $1 WHERE story_id = $2 AND user_id = $3',
          [body.emoji, row.id, session.user.id],
        )
      }
    } else {
      await db.run(
        'INSERT INTO story_reactions (story_id, user_id, emoji) VALUES ($1, $2, $3)',
        [row.id, session.user.id, body.emoji],
      )
    }
    if (row.user_id !== session.user.id) {
      hub.push([row.user_id], {
        type: 'story.reaction',
        storyId: row.id,
        userId: session.user.id,
        displayName: session.user.displayName,
        emoji: body.emoji,
      })
    }
    const stories = await hydrateStories([row], session.user.id, now)
    return c.json({ story: stories[0] })
  })

  app.post('/api/stories/:id/reply', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const row = await loadStory(c.req.param('id'))
    if (!row) return c.json({ error: 'Story not found.' }, 404)
    const now = Date.now()
    if (!(await isStoryVisible(row, session.user.id, now)))
      return c.json({ error: 'Story not found.' }, 404)
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['body']))
      return c.json({ error: 'Send a reply.' }, 400)
    const text = cleanText(body.body, 1, 1000)
    if (!text) return c.json({ error: 'Send a reply.' }, 400)
    const replyId = crypto.randomUUID()
    await db.run(
      'INSERT INTO story_replies (id, story_id, user_id, body, created_at) VALUES ($1, $2, $3, $4, $5)',
      [replyId, row.id, session.user.id, text, now],
    )
    if (row.user_id === session.user.id) {
      return c.json({ ok: true, replyId }, 201)
    }
    const chatId = await findOrCreateDirectChat(db, session.user.id, row.user_id, now)
    const chat = await core.db.one<Parameters<typeof sendMessage>[1]>(
      `SELECT id, user_id, kind, name, visibility, direct_key, avatar_media_id, username,
              description, rules, slow_mode_seconds, join_approval, is_forum,
              discussion_chat_id, welcome_message, auto_delete_seconds, created_at, updated_at
       FROM chats WHERE id = $1`,
      [chatId],
    )
    if (!chat) return c.json({ error: 'Could not send the reply.' }, 400)
    const messageRow = await sendMessage(
      core,
      chat,
      session.user.id,
      {
        body: `Reply to story: ${text}`,
        kind: 'text',
        mediaId: null,
        replyToId: null,
        clientId: null,
        forwardedFromId: null,
      },
      now,
    )
    const message = await afterNewMessage(core, hub, {
      chat,
      row: messageRow,
      senderName: session.user.displayName ?? 'User',
      now,
      skipBusiness: true,
    })
    return c.json({ ok: true, replyId, message }, 201)
  })

  app.post('/api/stories/:id/repost', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const source = await loadStory(c.req.param('id'))
    if (!source) return c.json({ error: 'Story not found.' }, 404)
    const now = Date.now()
    if (!(await isStoryVisible(source, session.user.id, now)))
      return c.json({ error: 'Story not found.' }, 404)
    const body = parseBody(await c.req.json().catch(() => null)) ?? {}
    if (!onlyKeys(body, ['caption', 'audience', 'expiresInSeconds']))
      return c.json({ error: 'Send repost options.' }, 400)
    let expiresIn = 24 * 60 * 60
    if (body.expiresInSeconds !== undefined) {
      const parsed = readInt(body.expiresInSeconds, 3600, 48 * 60 * 60)
      if (parsed === null) return c.json({ error: 'Story time must be between 1 and 48 hours.' }, 400)
      expiresIn = parsed
    }
    const audience = body.audience ?? 'contacts'
    if (!['public', 'contacts', 'close_friends', 'selected'].includes(audience as string))
      return c.json({ error: 'Choose a valid audience.' }, 400)
    const caption = body.caption === undefined ? source.caption : cleanText(body.caption, 0, 1000)
    if (caption === null) return c.json({ error: 'Keep the caption under 1000 characters.' }, 400)
    const media = await db.query<{ media_id: string }>(
      'SELECT media_id FROM story_media WHERE story_id = $1 ORDER BY position ASC',
      [source.id],
    )
    if (media.length === 0) return c.json({ error: 'This story has no media.' }, 400)
    for (const item of media) {
      const mediaRow = await getMediaRow(db, item.media_id)
      if (!mediaRow) continue
      const ok = await verifyMediaUploaded(core, mediaRow)
      if (!ok) return c.json({ error: 'The story media is not available.' }, 400)
    }
    const id = crypto.randomUUID()
    await db.run(
      `INSERT INTO stories (id, user_id, caption, kind, audience, expires_at, created_at, repost_of)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [id, session.user.id, caption ?? '', source.kind, audience, now + expiresIn * 1000, now, source.id],
    )
    for (let i = 0; i < media.length; i++) {
      await db.run(
        'INSERT INTO story_media (story_id, media_id, position) VALUES ($1, $2, $3)',
        [id, media[i]!.media_id, i],
      )
    }
    const row = (await loadStory(id))!
    const stories = await hydrateStories([row], session.user.id, now)
    return c.json({ story: stories[0] }, 201)
  })

  app.delete('/api/stories/:id', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const row = await loadStory(c.req.param('id'))
    if (!row) return c.json({ error: 'Story not found.' }, 404)
    let allowed = row.user_id === session.user.id
    if (!allowed && row.chat_id) {
      const membership = await getMembership(db, row.chat_id, session.user.id)
      if (membership && (membership.role === 'owner' || membership.role === 'admin')) allowed = true
    }
    if (!allowed) return c.json({ error: 'You cannot delete this story.' }, 403)
    const now = Date.now()
    await db.run('UPDATE stories SET deleted_at = $1 WHERE id = $2', [now, row.id])
    const media = await db.query<{ media_id: string }>(
      'SELECT media_id FROM story_media WHERE story_id = $1',
      [row.id],
    )
    const { releaseMediaIfUnused } = await import('../media')
    for (const item of media) await releaseMediaIfUnused(core, item.media_id, now)
    return c.json({ ok: true })
  })

  /* ------------------------------------------------ Highlights */
  app.get('/api/highlights', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const userId = c.req.query('userId') || session.user.id
    if (!isId(userId)) return c.json({ error: 'Send a valid user.' }, 400)
    const target = await db.one<{ id: string }>('SELECT id FROM users WHERE id = $1', [userId])
    if (!target) return c.json({ error: 'User not found.' }, 404)
    const highlights = await db.query<{
      id: string
      title: string
      cover_media_id: string | null
      created_at: number
      story_count: number
    }>(
      `SELECT h.id, h.title, h.cover_media_id, h.created_at,
        (SELECT COUNT(*) FROM highlight_stories hs WHERE hs.highlight_id = h.id) AS story_count
       FROM story_highlights h WHERE h.user_id = $1 ORDER BY h.created_at DESC`,
      [userId],
    )
    const coverIds = highlights
      .map((row) => row.cover_media_id)
      .filter((value): value is string => Boolean(value))
    const media = await getMediaRows(db, coverIds)
    const out = []
    for (const row of highlights) {
      const cover = row.cover_media_id ? media.get(row.cover_media_id) : undefined
      out.push({
        id: row.id,
        title: row.title,
        storyCount: Number(row.story_count),
        coverUrl: cover ? await mediaUrl(core, cover, Date.now()) : null,
        createdAt: row.created_at,
      })
    }
    return c.json({ highlights: out })
  })

  app.post('/api/highlights', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['title', 'storyIds', 'coverMediaId']))
      return c.json({ error: 'Send the highlight details.' }, 400)
    const title = cleanText(body.title, 1, 60)
    if (!title) return c.json({ error: 'Use 1 to 60 characters for the title.' }, 400)
    const storyIds = readIdList(body.storyIds, 100) ?? []
    if (storyIds.length === 0)
      return c.json({ error: 'Choose at least one story.' }, 400)
    const stories = await db.query<{ id: string; user_id: string }>(
      'SELECT id, user_id FROM stories WHERE id = ANY($1::text[]) AND deleted_at IS NULL',
      [storyIds],
    )
    const valid = new Map(stories.map((row) => [row.id, row.user_id]))
    if (storyIds.some((id) => !valid.has(id)))
      return c.json({ error: 'One or more stories were not found.' }, 400)
    let coverMediaId: string | null = null
    if (body.coverMediaId !== undefined && body.coverMediaId !== null) {
      if (!isId(body.coverMediaId)) return c.json({ error: 'Send a valid cover.' }, 400)
      const media = await getMediaRow(db, body.coverMediaId)
      if (!media || media.owner_id !== session.user.id)
        return c.json({ error: 'Cover image not found.' }, 404)
      coverMediaId = media.id
    }
    const id = crypto.randomUUID()
    const now = Date.now()
    await db.run(
      'INSERT INTO story_highlights (id, user_id, title, cover_media_id, created_at) VALUES ($1, $2, $3, $4, $5)',
      [id, session.user.id, title, coverMediaId, now],
    )
    for (let i = 0; i < storyIds.length; i++) {
      await db.run(
        'INSERT INTO highlight_stories (highlight_id, story_id, position) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
        [id, storyIds[i], i],
      )
    }
    return c.json({ highlight: { id, title, storyCount: storyIds.length, createdAt: now } }, 201)
  })

  app.get('/api/highlights/:id', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const highlight = await db.one<{
      id: string
      user_id: string
      title: string
      cover_media_id: string | null
      created_at: number
    }>(
      'SELECT id, user_id, title, cover_media_id, created_at FROM story_highlights WHERE id = $1',
      [c.req.param('id')],
    )
    if (!highlight) return c.json({ error: 'Highlight not found.' }, 404)
    const rows = await db.query<StoryRow>(
      `SELECT ${STORY_COLUMNS.replace(/(\w+)/g, 's.$1')} FROM highlight_stories hs
       JOIN stories s ON s.id = hs.story_id
       WHERE hs.highlight_id = $1 AND s.deleted_at IS NULL
       ORDER BY hs.position ASC`,
      [highlight.id],
    )
    const now = Date.now()
    const visible: StoryRow[] = []
    for (const row of rows) {
      if (await isStoryVisible(row, session.user.id, now, true)) visible.push(row)
    }
    return c.json({
      highlight: {
        id: highlight.id,
        userId: highlight.user_id,
        title: highlight.title,
        createdAt: highlight.created_at,
      },
      stories: await hydrateStories(visible, session.user.id, now),
    })
  })

  app.patch('/api/highlights/:id', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const highlight = await db.one<{ id: string; user_id: string; title: string }>(
      'SELECT id, user_id, title FROM story_highlights WHERE id = $1',
      [c.req.param('id')],
    )
    if (!highlight || highlight.user_id !== session.user.id)
      return c.json({ error: 'Highlight not found.' }, 404)
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['title', 'storyIds', 'coverMediaId']))
      return c.json({ error: 'Send the highlight changes.' }, 400)
    if (body.title !== undefined) {
      const title = cleanText(body.title, 1, 60)
      if (!title) return c.json({ error: 'Use 1 to 60 characters for the title.' }, 400)
      await db.run('UPDATE story_highlights SET title = $1 WHERE id = $2', [title, highlight.id])
    }
    if (body.coverMediaId !== undefined) {
      if (body.coverMediaId === null) {
        await db.run('UPDATE story_highlights SET cover_media_id = NULL WHERE id = $1', [highlight.id])
      } else if (!isId(body.coverMediaId)) return c.json({ error: 'Send a valid cover.' }, 400)
      else {
        const media = await getMediaRow(db, body.coverMediaId)
        if (!media || media.owner_id !== session.user.id)
          return c.json({ error: 'Cover image not found.' }, 404)
        await db.run('UPDATE story_highlights SET cover_media_id = $1 WHERE id = $2', [
          media.id,
          highlight.id,
        ])
      }
    }
    if (body.storyIds !== undefined) {
      const storyIds = readIdList(body.storyIds, 100)
      if (!storyIds || storyIds.length === 0)
        return c.json({ error: 'Choose at least one story.' }, 400)
      await db.run('DELETE FROM highlight_stories WHERE highlight_id = $1', [highlight.id])
      for (let i = 0; i < storyIds.length; i++) {
        await db.run(
          'INSERT INTO highlight_stories (highlight_id, story_id, position) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
          [highlight.id, storyIds[i], i],
        )
      }
    }
    return c.json({ ok: true })
  })

  app.delete('/api/highlights/:id', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const highlight = await db.one<{ id: string; user_id: string }>(
      'SELECT id, user_id FROM story_highlights WHERE id = $1',
      [c.req.param('id')],
    )
    if (!highlight || highlight.user_id !== session.user.id)
      return c.json({ error: 'Highlight not found.' }, 404)
    await db.run('DELETE FROM highlight_stories WHERE highlight_id = $1', [highlight.id])
    await db.run('DELETE FROM story_highlights WHERE id = $1', [highlight.id])
    return c.json({ ok: true })
  })

  void readTimestamp
}
