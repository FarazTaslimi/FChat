import type { FeatureContext } from '../feature-context'
import {
  cleanOptionalText,
  cleanText,
  isId,
  onlyKeys,
  parseBody,
  readIdList,
  readInt,
  readTimestamp,
} from '../http'
import { getMediaRow, getMediaRows, isMediaGone, mediaInfo, mediaUrl, verifyMediaUploaded } from '../media'
import { REACTION_EMOJIS } from '../chats'
import { logModeration } from '../moderation'

export function registerSocialFeatures(ctx: FeatureContext): void {
  const { app, core } = ctx
  const { db } = core

  /* ------------------------------------------------ Profile */
  async function avatarFor(mediaId: string | null, now: number): Promise<string | null> {
    if (!mediaId) return null
    const media = await getMediaRow(db, mediaId)
    return media ? mediaUrl(core, media, now) : null
  }

  async function relationship(ownerId: string, viewerId: string) {
    if (ownerId === viewerId) return { isContact: false, isBlocked: false, isFollowing: false }
    const contact = await db.one<{ found: number }>(
      `SELECT 1 AS found FROM contacts
       WHERE (owner_id = $1 AND contact_id = $2) OR (owner_id = $2 AND contact_id = $1) LIMIT 1`,
      [ownerId, viewerId],
    )
    const block = await db.one<{ found: number }>(
      `SELECT 1 AS found FROM blocks
       WHERE (blocker_id = $1 AND blocked_id = $2) OR (blocker_id = $2 AND blocked_id = $1) LIMIT 1`,
      [ownerId, viewerId],
    )
    const follow = await db.one<{ found: number }>(
      'SELECT 1 AS found FROM follows WHERE follower_id = $1 AND following_id = $2',
      [viewerId, ownerId],
    )
    return {
      isContact: Boolean(contact),
      isBlocked: Boolean(block),
      isFollowing: Boolean(follow),
    }
  }

  async function profileView(ownerId: string, viewerId: string) {
    const row = await db.one<{
      id: string
      display_name: string | null
      username: string | null
      bio: string | null
      emoji_status: string | null
      avatar_media_id: string | null
      last_seen_at: number | null
      last_seen_privacy: string
      profile_photo_privacy: string
      created_at: number
      discoverable: boolean
    }>(
      `SELECT id, display_name, username, bio, emoji_status, avatar_media_id, last_seen_at,
              last_seen_privacy, profile_photo_privacy, created_at, discoverable
       FROM users WHERE id = $1`,
      [ownerId],
    )
    if (!row) return null
    const rel = await relationship(ownerId, viewerId)
    const self = ownerId === viewerId
    const canSeeSeen =
      self ||
      row.last_seen_privacy === 'everyone' ||
      (row.last_seen_privacy === 'contacts' && rel.isContact)
    const canSeePhoto =
      self ||
      row.profile_photo_privacy === 'everyone' ||
      (row.profile_photo_privacy === 'contacts' && rel.isContact)
    const followers = await db.one<{ count: number }>(
      'SELECT COUNT(*) AS count FROM follows WHERE following_id = $1',
      [ownerId],
    )
    const following = await db.one<{ count: number }>(
      'SELECT COUNT(*) AS count FROM follows WHERE follower_id = $1',
      [ownerId],
    )
    const now = Date.now()
    return {
      id: row.id,
      displayName: row.display_name,
      username: row.username,
      bio: row.bio ?? null,
      emojiStatus: row.emoji_status ?? null,
      avatarUrl: canSeePhoto ? await avatarFor(row.avatar_media_id, now) : null,
      lastSeenAt: canSeeSeen ? row.last_seen_at : null,
      createdAt: row.created_at,
      ...rel,
      followersCount: Number(followers?.count ?? 0),
      followingCount: Number(following?.count ?? 0),
    }
  }

  app.get('/api/profile/:username', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const username = c.req.param('username').replace(/^@/, '').toLowerCase()
    const row = await db.one<{ id: string }>(
      'SELECT id FROM users WHERE username = $1 AND username IS NOT NULL',
      [username],
    )
    if (!row) return c.json({ error: 'User not found.' }, 404)
    const profile = await profileView(row.id, session.user.id)
    if (!profile) return c.json({ error: 'User not found.' }, 404)
    const stories = await db.query<{ count: number }>(
      'SELECT COUNT(*) AS count FROM stories WHERE user_id = $1 AND deleted_at IS NULL AND expires_at > $2',
      [row.id, Date.now()],
    )
    return c.json({ profile, activeStories: Number(stories[0]?.count ?? 0) })
  })

  app.get('/api/users/:id', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const id = c.req.param('id')
    const exists = await db.one<{ id: string }>('SELECT id FROM users WHERE id = $1', [id])
    if (!exists) return c.json({ error: 'User not found.' }, 404)
    const profile = await profileView(id, session.user.id)
    return c.json({ user: profile })
  })

  app.patch('/api/profile', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['bio', 'emojiStatus']))
      return c.json({ error: 'Send a bio or emoji status.' }, 400)
    if (body.bio !== undefined) {
      const value = cleanOptionalText(body.bio, 500)
      if (value === undefined) return c.json({ error: 'Keep the bio under 500 characters.' }, 400)
      await db.run('UPDATE users SET bio = $1 WHERE id = $2', [value, session.user.id])
      session.user = { ...session.user, bio: value }
    }
    if (body.emojiStatus !== undefined) {
      const value = cleanOptionalText(body.emojiStatus, 32)
      if (value === undefined) return c.json({ error: 'Send a short emoji status.' }, 400)
      await db.run('UPDATE users SET emoji_status = $1 WHERE id = $2', [
        value,
        session.user.id,
      ])
      session.user = { ...session.user, emojiStatus: value }
    }
    return c.json({ user: await ctx.userView(session) })
  })

  /* ------------------------------------------------ Privacy settings */
  const PRIVACY_CHOICES = ['everyone', 'contacts', 'nobody'] as const

  async function privacyView(userId: string) {
    const row = await db.one<{
      discoverable: boolean
      dm_policy: string
      last_seen_privacy: string
      profile_photo_privacy: string
      read_receipts: boolean
      typing_indicator: boolean
      story_privacy: string
      calls_privacy: string
      group_invite_privacy: string
      auto_archive_new: boolean
      default_folder_id: string | null
      e2ee_default: boolean
      private_mode: boolean
    }>(
      `SELECT discoverable, dm_policy, last_seen_privacy, profile_photo_privacy,
              read_receipts, typing_indicator, story_privacy, calls_privacy,
              group_invite_privacy, auto_archive_new, default_folder_id,
              e2ee_default, private_mode
       FROM users WHERE id = $1`,
      [userId],
    )
    if (!row) return null
    return {
      discoverable: Boolean(row.discoverable),
      dmPolicy: row.dm_policy === 'contacts' ? 'contacts' : 'everyone',
      lastSeen: row.last_seen_privacy,
      profilePhoto: row.profile_photo_privacy,
      readReceipts: Boolean(row.read_receipts),
      typingIndicator: Boolean(row.typing_indicator),
      storyPrivacy: row.story_privacy,
      callsPrivacy: row.calls_privacy,
      groupInvitePrivacy: row.group_invite_privacy,
      autoArchiveNew: Boolean(row.auto_archive_new),
      defaultFolderId: row.default_folder_id ?? null,
      e2eeDefault: Boolean(row.e2ee_default),
      privateMode: Boolean(row.private_mode),
    }
  }

  app.get('/api/privacy', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    return c.json({ privacy: await privacyView(session.user.id) })
  })

  app.patch('/api/privacy', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const body = parseBody(await c.req.json().catch(() => null))
    const allowed = [
      'discoverable',
      'dmPolicy',
      'lastSeen',
      'profilePhoto',
      'readReceipts',
      'typingIndicator',
      'storyPrivacy',
      'callsPrivacy',
      'groupInvitePrivacy',
      'autoArchiveNew',
      'defaultFolderId',
      'e2eeDefault',
    ]
    if (!body || Object.keys(body).length === 0 || !onlyKeys(body, allowed))
      return c.json({ error: 'Send privacy settings.' }, 400)
    const updates: [string, unknown][] = []
    const set = (column: string, value: unknown) => updates.push([column, value])
    if (body.discoverable !== undefined) {
      if (typeof body.discoverable !== 'boolean')
        return c.json({ error: 'discoverable must be true or false.' }, 400)
      set('discoverable', body.discoverable)
    }
    if (body.dmPolicy !== undefined) {
      if (body.dmPolicy !== 'everyone' && body.dmPolicy !== 'contacts')
        return c.json({ error: 'dmPolicy must be everyone or contacts.' }, 400)
      set('dm_policy', body.dmPolicy)
    }
    for (const [key, column] of [
      ['lastSeen', 'last_seen_privacy'],
      ['profilePhoto', 'profile_photo_privacy'],
      ['callsPrivacy', 'calls_privacy'],
      ['groupInvitePrivacy', 'group_invite_privacy'],
    ] as const) {
      if (body[key] !== undefined) {
        if (!PRIVACY_CHOICES.includes(body[key] as never))
          return c.json({ error: `${key} must be everyone, contacts or nobody.` }, 400)
        set(column, body[key])
      }
    }
    if (body.storyPrivacy !== undefined) {
      if (!['public', 'contacts', 'close_friends', 'selected'].includes(body.storyPrivacy as string))
        return c.json({ error: 'Choose a valid story privacy.' }, 400)
      set('story_privacy', body.storyPrivacy)
    }
    for (const [key, column] of [
      ['readReceipts', 'read_receipts'],
      ['typingIndicator', 'typing_indicator'],
      ['autoArchiveNew', 'auto_archive_new'],
      ['e2eeDefault', 'e2ee_default'],
    ] as const) {
      if (body[key] !== undefined) {
        if (typeof body[key] !== 'boolean')
          return c.json({ error: `${key} must be true or false.` }, 400)
        set(column, body[key])
      }
    }
    if (body.defaultFolderId !== undefined) {
      if (body.defaultFolderId === null) set('default_folder_id', null)
      else {
        if (!isId(body.defaultFolderId))
          return c.json({ error: 'Send a valid folder.' }, 400)
        const folder = await db.one<{ id: string }>(
          'SELECT id FROM chat_folders WHERE id = $1 AND user_id = $2',
          [body.defaultFolderId, session.user.id],
        )
        if (!folder) return c.json({ error: 'Folder not found.' }, 404)
        set('default_folder_id', body.defaultFolderId)
      }
    }
    for (const [column, value] of updates) {
      await db.run(`UPDATE users SET ${column} = $1 WHERE id = $2`, [
        value,
        session.user.id,
      ])
      if (column === 'discoverable')
        session.user = { ...session.user, discoverable: Boolean(value) }
      if (column === 'dm_policy')
        session.user = {
          ...session.user,
          dmPolicy: value as 'everyone' | 'contacts',
        }
    }
    return c.json({ privacy: await privacyView(session.user.id) })
  })

  app.post('/api/privacy/private-mode', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const raw = await c.req.json().catch(() => null)
    const body = raw === null ? { enabled: true } : parseBody(raw)
    if (!body || !onlyKeys(body, ['enabled']) || (body.enabled !== undefined && typeof body.enabled !== 'boolean'))
      return c.json({ error: 'Send enabled true or false.' }, 400)
    const enabled = body.enabled !== false
    if (enabled) {
      await db.run(
        `UPDATE users SET private_mode = TRUE, discoverable = FALSE, dm_policy = 'contacts',
           last_seen_privacy = 'nobody', profile_photo_privacy = 'nobody',
           read_receipts = FALSE, typing_indicator = FALSE, story_privacy = 'close_friends',
           calls_privacy = 'contacts', group_invite_privacy = 'contacts',
           auto_archive_new = TRUE, e2ee_default = TRUE
         WHERE id = $1`,
        [session.user.id],
      )
      session.user = { ...session.user, discoverable: false, dmPolicy: 'contacts' }
    } else {
      await db.run(
        `UPDATE users SET private_mode = FALSE, discoverable = TRUE, dm_policy = 'everyone',
           last_seen_privacy = 'everyone', profile_photo_privacy = 'everyone',
           read_receipts = TRUE, typing_indicator = TRUE, story_privacy = 'contacts',
           calls_privacy = 'everyone', group_invite_privacy = 'everyone',
           auto_archive_new = FALSE
         WHERE id = $1`,
        [session.user.id],
      )
      session.user = { ...session.user, discoverable: true, dmPolicy: 'everyone' }
    }
    return c.json({ ok: true, privacy: await privacyView(session.user.id) })
  })

  /* ------------------------------------------------ Preferences */
  const PREFERENCE_KEYS = [
    'theme',
    'language',
    'fontSize',
    'chatBackground',
    'bubbleColor',
    'appIcon',
    'notificationSound',
    'reducedMotion',
    'dataSaving',
    'oneHanded',
    'screenReader',
    'rtl',
    'keyboardShortcuts',
    'autoDownload',
    'mediaQuality',
    'timeFormat',
  ]

  app.get('/api/preferences', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const row = await db.one<{ preferences: string }>(
      'SELECT preferences FROM users WHERE id = $1',
      [session.user.id],
    )
    return c.json({
      preferences: row?.preferences ? JSON.parse(row.preferences) : {},
    })
  })

  app.patch('/api/preferences', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || Object.keys(body).length === 0 || !onlyKeys(body, PREFERENCE_KEYS))
      return c.json({ error: 'Send preferences.' }, 400)
    const row = await db.one<{ preferences: string }>(
      'SELECT preferences FROM users WHERE id = $1',
      [session.user.id],
    )
    const current = row?.preferences ? (JSON.parse(row.preferences) as Record<string, unknown>) : {}
    for (const [key, value] of Object.entries(body)) {
      if (value === null) {
        delete current[key]
        continue
      }
      if (key === 'theme' && !['system', 'light', 'dark'].includes(value as string))
        return c.json({ error: 'theme must be system, light or dark.' }, 400)
      if (key === 'fontSize') {
        const size = readInt(value, 12, 30)
        if (size === null) return c.json({ error: 'fontSize must be 12 to 30.' }, 400)
        current[key] = size
        continue
      }
      if (['reducedMotion', 'dataSaving', 'oneHanded', 'screenReader', 'rtl', 'keyboardShortcuts'].includes(key)) {
        if (typeof value !== 'boolean')
          return c.json({ error: `${key} must be true or false.` }, 400)
        current[key] = value
        continue
      }
      if (typeof value === 'string') {
        const clean = cleanOptionalText(value, 200)
        if (!clean) return c.json({ error: `Send a valid value for ${key}.` }, 400)
        current[key] = clean
        continue
      }
      return c.json({ error: `Send a valid value for ${key}.` }, 400)
    }
    const text = JSON.stringify(current)
    if (text.length > 4000)
      return c.json({ error: 'The preferences are too large.' }, 400)
    await db.run('UPDATE users SET preferences = $1 WHERE id = $2', [
      text,
      session.user.id,
    ])
    return c.json({ preferences: current })
  })

  /* ------------------------------------------------ Security log */
  app.get('/api/security/log', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const rows = await db.query<{
      id: string
      event: string
      ip: string | null
      user_agent: string | null
      details: string | null
      created_at: number
    }>(
      `SELECT id, event, ip, user_agent, details, created_at FROM security_log
       WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100`,
      [session.user.id],
    )
    return c.json({
      events: rows.map((row) => ({
        id: row.id,
        event: row.event,
        ip: row.ip,
        userAgent: row.user_agent,
        details: row.details ? JSON.parse(row.details) : null,
        createdAt: row.created_at,
      })),
    })
  })

  /* ------------------------------------------------ Follows */
  app.post('/api/users/:id/follow', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const targetId = c.req.param('id')
    if (!isId(targetId)) return c.json({ error: 'Send a valid user.' }, 400)
    if (targetId === session.user.id)
      return c.json({ error: 'You cannot follow yourself.' }, 400)
    const target = await db.one<{ id: string }>('SELECT id FROM users WHERE id = $1', [targetId])
    if (!target) return c.json({ error: 'User not found.' }, 404)
    const rel = await relationship(targetId, session.user.id)
    if (rel.isBlocked) return c.json({ error: 'You cannot follow this person.' }, 403)
    await db.run(
      `INSERT INTO follows (follower_id, following_id, created_at) VALUES ($1, $2, $3)
       ON CONFLICT DO NOTHING`,
      [session.user.id, targetId, Date.now()],
    )
    return c.json({ ok: true, following: true }, 201)
  })

  app.delete('/api/users/:id/follow', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    await db.run('DELETE FROM follows WHERE follower_id = $1 AND following_id = $2', [
      session.user.id,
      c.req.param('id'),
    ])
    return c.json({ ok: true, following: false })
  })

  async function followList(userId: string, kind: 'followers' | 'following') {
    const rows =
      kind === 'followers'
        ? await db.query<{ id: string; display_name: string | null; username: string | null; avatar_media_id: string | null }>(
            `SELECT u.id, u.display_name, u.username, u.avatar_media_id FROM follows f
             JOIN users u ON u.id = f.follower_id WHERE f.following_id = $1
             ORDER BY f.created_at DESC LIMIT 100`,
            [userId],
          )
        : await db.query<{ id: string; display_name: string | null; username: string | null; avatar_media_id: string | null }>(
            `SELECT u.id, u.display_name, u.username, u.avatar_media_id FROM follows f
             JOIN users u ON u.id = f.following_id WHERE f.follower_id = $1
             ORDER BY f.created_at DESC LIMIT 100`,
            [userId],
          )
    const now = Date.now()
    const out = []
    for (const row of rows) {
      out.push({
        id: row.id,
        displayName: row.display_name,
        username: row.username,
        avatarUrl: await avatarFor(row.avatar_media_id, now),
      })
    }
    return out
  }

  app.get('/api/users/:id/followers', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const id = c.req.param('id')
    const exists = await db.one<{ id: string }>('SELECT id FROM users WHERE id = $1', [id])
    if (!exists) return c.json({ error: 'User not found.' }, 404)
    return c.json({ users: await followList(id, 'followers') })
  })

  app.get('/api/users/:id/following', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const id = c.req.param('id')
    const exists = await db.one<{ id: string }>('SELECT id FROM users WHERE id = $1', [id])
    if (!exists) return c.json({ error: 'User not found.' }, 404)
    return c.json({ users: await followList(id, 'following') })
  })

  /* ------------------------------------------------ Posts / feed */
  async function canSeePost(
    post: { user_id: string; visibility: string; deleted_at: number | null },
    viewerId: string,
  ): Promise<boolean> {
    if (!post || post.deleted_at !== null) return false
    if (post.user_id === viewerId) return true
    const rel = await relationship(post.user_id, viewerId)
    if (rel.isBlocked) return false
    if (post.visibility === 'private') return false
    if (post.visibility === 'contacts') return rel.isContact
    return true
  }

  async function hydratePost(
    row: {
      id: string
      user_id: string
      body: string
      visibility: string
      repost_of: string | null
      created_at: number
      deleted_at: number | null
    },
    viewerId: string,
  ): Promise<Record<string, unknown>> {
    const now = Date.now()
    const author = await db.one<{
      display_name: string | null
      username: string | null
      avatar_media_id: string | null
    }>(
      'SELECT display_name, username, avatar_media_id FROM users WHERE id = $1',
      [row.user_id],
    )
    const mediaRows = await db.query<{ media_id: string; position: number }>(
      'SELECT media_id, position FROM post_media WHERE post_id = $1 ORDER BY position ASC',
      [row.id],
    )
    const mediaMap = await getMediaRows(db, mediaRows.map((item) => item.media_id))
    const media = []
    for (const item of mediaRows) {
      const mediaRow = mediaMap.get(item.media_id)
      if (mediaRow) media.push(await mediaInfo(core, mediaRow, now))
    }
    const likes = await db.one<{ count: number }>(
      'SELECT COUNT(*) AS count FROM post_likes WHERE post_id = $1',
      [row.id],
    )
    const liked = await db.one<{ found: number }>(
      'SELECT 1 AS found FROM post_likes WHERE post_id = $1 AND user_id = $2',
      [row.id, viewerId],
    )
    const comments = await db.one<{ count: number }>(
      'SELECT COUNT(*) AS count FROM post_comments WHERE post_id = $1 AND deleted_at IS NULL',
      [row.id],
    )
    const reposts = await db.one<{ count: number }>(
      'SELECT COUNT(*) AS count FROM posts WHERE repost_of = $1 AND deleted_at IS NULL',
      [row.id],
    )
    let original: Record<string, unknown> | null = null
    if (row.repost_of) {
      const source = await db.one<{
        id: string
        user_id: string
        body: string
        visibility: string
        repost_of: string | null
        created_at: number
        deleted_at: number | null
      }>(
        'SELECT id, user_id, body, visibility, repost_of, created_at, deleted_at FROM posts WHERE id = $1',
        [row.repost_of],
      )
      if (source && (await canSeePost(source, viewerId))) {
        original = await hydratePost(source, viewerId)
      }
    }
    return {
      id: row.id,
      userId: row.user_id,
      authorName: author?.display_name ?? 'User',
      authorUsername: author?.username ?? null,
      authorAvatarUrl: await avatarFor(author?.avatar_media_id ?? null, now),
      body: row.body,
      visibility: row.visibility,
      media,
      likesCount: Number(likes?.count ?? 0),
      liked: Boolean(liked),
      commentsCount: Number(comments?.count ?? 0),
      repostsCount: Number(reposts?.count ?? 0),
      repostOf: row.repost_of,
      original,
      createdAt: row.created_at,
    }
  }

  app.post('/api/posts', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const blocked = ctx.limited(c, `post:${session.user.id}`, 30, 60_000)
    if (blocked) return blocked
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['body', 'mediaIds', 'visibility', 'repostOf']))
      return c.json({ error: 'Send the post.' }, 400)
    const text = body.body === undefined ? '' : cleanText(body.body, 0, 4000)
    if (text === null) return c.json({ error: 'Keep the post under 4000 characters.' }, 400)
    const now = Date.now()
    let mediaIds: string[] = []
    if (body.mediaIds !== undefined) {
      const parsed = readIdList(body.mediaIds, 10)
      if (!parsed) return c.json({ error: 'Send up to 10 media ids.' }, 400)
      mediaIds = parsed
    }
    let repostOf: string | null = null
    if (body.repostOf !== undefined && body.repostOf !== null) {
      if (!isId(body.repostOf)) return c.json({ error: 'Send a valid post to repost.' }, 400)
      const source = await db.one<{
        id: string
        user_id: string
        visibility: string
        deleted_at: number | null
      }>('SELECT id, user_id, visibility, deleted_at FROM posts WHERE id = $1', [body.repostOf])
      if (!source || !(await canSeePost(source, session.user.id)))
        return c.json({ error: 'Post not found.' }, 404)
      repostOf = source.id
    }
    if (!text && mediaIds.length === 0 && !repostOf)
      return c.json({ error: 'Add text, media or a post to repost.' }, 400)
    for (const mediaId of mediaIds) {
      const media = await getMediaRow(db, mediaId)
      if (!media || media.owner_id !== session.user.id)
        return c.json({ error: 'Post media not found.' }, 404)
      if (media.kind !== 'photo' && media.kind !== 'video')
        return c.json({ error: 'Posts accept photos and videos.' }, 400)
      if (isMediaGone(media, now))
        return c.json({ error: 'This file has expired. Upload it again.', code: 'media_expired' }, 400)
      if (!(await verifyMediaUploaded(core, media)))
        return c.json({ error: 'Upload the file first.' }, 400)
    }
    const visibility = body.visibility ?? 'public'
    if (!['public', 'contacts', 'private'].includes(visibility as string))
      return c.json({ error: 'Choose visibility public, contacts or private.' }, 400)
    const id = crypto.randomUUID()
    await db.run(
      `INSERT INTO posts (id, user_id, body, visibility, repost_of, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [id, session.user.id, text, visibility, repostOf, now],
    )
    for (let i = 0; i < mediaIds.length; i++) {
      await db.run('INSERT INTO post_media (post_id, media_id, position) VALUES ($1, $2, $3)', [
        id,
        mediaIds[i],
        i,
      ])
    }
    const row = (await db.one<Parameters<typeof hydratePost>[0]>(
      'SELECT id, user_id, body, visibility, repost_of, created_at, deleted_at FROM posts WHERE id = $1',
      [id],
    ))!
    return c.json({ post: await hydratePost(row, session.user.id) }, 201)
  })

  app.get('/api/posts/:id', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const row = await db.one<Parameters<typeof hydratePost>[0]>(
      'SELECT id, user_id, body, visibility, repost_of, created_at, deleted_at FROM posts WHERE id = $1',
      [c.req.param('id')],
    )
    if (!row || !(await canSeePost(row, session.user.id)))
      return c.json({ error: 'Post not found.' }, 404)
    return c.json({ post: await hydratePost(row, session.user.id) })
  })

  app.delete('/api/posts/:id', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const row = await db.one<{ id: string; user_id: string }>(
      'SELECT id, user_id FROM posts WHERE id = $1 AND deleted_at IS NULL',
      [c.req.param('id')],
    )
    if (!row || row.user_id !== session.user.id)
      return c.json({ error: 'Post not found.' }, 404)
    await db.run('UPDATE posts SET deleted_at = $1 WHERE id = $2', [Date.now(), row.id])
    const media = await db.query<{ media_id: string }>(
      'SELECT media_id FROM post_media WHERE post_id = $1',
      [row.id],
    )
    const { releaseMediaIfUnused } = await import('../media')
    for (const item of media) await releaseMediaIfUnused(core, item.media_id, Date.now())
    return c.json({ ok: true })
  })

  async function feedRows(viewerId: string, discover: boolean, before: string | null, limit: number) {
    const params: unknown[] = [viewerId]
    const where: string[] = ['p.deleted_at IS NULL', 'NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.blocker_id = $1 AND b.blocked_id = p.user_id) OR (b.blocker_id = p.user_id AND b.blocked_id = $1))']
    if (discover) {
      where.push("p.visibility = 'public'")
    } else {
      where.push('(p.user_id = $1 OR EXISTS (SELECT 1 FROM follows f WHERE f.follower_id = $1 AND f.following_id = p.user_id))')
    }
    if (before) {
      const anchor = await db.one<{ created_at: number }>(
        'SELECT created_at FROM posts WHERE id = $1',
        [before],
      )
      if (anchor) {
        params.push(anchor.created_at)
        where.push(`p.created_at < $${params.length}`)
      }
    }
    params.push(limit)
    const rows = await db.query<Parameters<typeof hydratePost>[0]>(
      `SELECT p.id, p.user_id, p.body, p.visibility, p.repost_of, p.created_at, p.deleted_at
       FROM posts p WHERE ${where.join(' AND ')}
       ORDER BY p.created_at DESC LIMIT $${params.length}`,
      params,
    )
    const posts = []
    for (const row of rows) {
      if (!(await canSeePost(row, viewerId))) continue
      posts.push(await hydratePost(row, viewerId))
    }
    return posts
  }

  app.get('/api/feed', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const limit = Math.min(50, Math.max(1, Number(c.req.query('limit')) || 20))
    return c.json({ posts: await feedRows(session.user.id, false, c.req.query('before') || null, limit) })
  })

  app.get('/api/feed/discover', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const limit = Math.min(50, Math.max(1, Number(c.req.query('limit')) || 20))
    return c.json({ posts: await feedRows(session.user.id, true, c.req.query('before') || null, limit) })
  })

  app.post('/api/posts/:id/like', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const post = await db.one<{
      id: string
      user_id: string
      visibility: string
      deleted_at: number | null
    }>('SELECT id, user_id, visibility, deleted_at FROM posts WHERE id = $1', [c.req.param('id')])
    if (!post || !(await canSeePost(post, session.user.id)))
      return c.json({ error: 'Post not found.' }, 404)
    const existing = await db.one<{ found: number }>(
      'SELECT 1 AS found FROM post_likes WHERE post_id = $1 AND user_id = $2',
      [post.id, session.user.id],
    )
    if (existing) {
      await db.run('DELETE FROM post_likes WHERE post_id = $1 AND user_id = $2', [
        post.id,
        session.user.id,
      ])
    } else {
      await db.run(
        'INSERT INTO post_likes (post_id, user_id, created_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
        [post.id, session.user.id, Date.now()],
      )
    }
    const likes = await db.one<{ count: number }>(
      'SELECT COUNT(*) AS count FROM post_likes WHERE post_id = $1',
      [post.id],
    )
    return c.json({ liked: !existing, likesCount: Number(likes?.count ?? 0) })
  })

  app.get('/api/posts/:id/comments', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const post = await db.one<{
      id: string
      user_id: string
      visibility: string
      deleted_at: number | null
    }>('SELECT id, user_id, visibility, deleted_at FROM posts WHERE id = $1', [c.req.param('id')])
    if (!post || !(await canSeePost(post, session.user.id)))
      return c.json({ error: 'Post not found.' }, 404)
    const rows = await db.query<{
      id: string
      user_id: string
      display_name: string | null
      username: string | null
      body: string
      created_at: number
    }>(
      `SELECT pc.id, pc.user_id, u.display_name, u.username, pc.body, pc.created_at
       FROM post_comments pc LEFT JOIN users u ON u.id = pc.user_id
       WHERE pc.post_id = $1 AND pc.deleted_at IS NULL
       ORDER BY pc.created_at ASC LIMIT 200`,
      [post.id],
    )
    return c.json({
      comments: rows.map((row) => ({
        id: row.id,
        userId: row.user_id,
        authorName: row.display_name ?? 'User',
        authorUsername: row.username,
        body: row.body,
        createdAt: row.created_at,
      })),
    })
  })

  app.post('/api/posts/:id/comments', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const post = await db.one<{
      id: string
      user_id: string
      visibility: string
      deleted_at: number | null
    }>('SELECT id, user_id, visibility, deleted_at FROM posts WHERE id = $1', [c.req.param('id')])
    if (!post || !(await canSeePost(post, session.user.id)))
      return c.json({ error: 'Post not found.' }, 404)
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['body']))
      return c.json({ error: 'Send a comment.' }, 400)
    const text = cleanText(body.body, 1, 1000)
    if (!text) return c.json({ error: 'Send a comment.' }, 400)
    const id = crypto.randomUUID()
    const now = Date.now()
    await db.run(
      'INSERT INTO post_comments (id, post_id, user_id, body, created_at) VALUES ($1, $2, $3, $4, $5)',
      [id, post.id, session.user.id, text, now],
    )
    return c.json(
      {
        comment: {
          id,
          userId: session.user.id,
          authorName: session.user.displayName,
          authorUsername: session.user.username,
          body: text,
          createdAt: now,
        },
      },
      201,
    )
  })

  app.delete('/api/post-comments/:id', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const row = await db.one<{ id: string; post_id: string; user_id: string }>(
      'SELECT id, post_id, user_id FROM post_comments WHERE id = $1 AND deleted_at IS NULL',
      [c.req.param('id')],
    )
    if (!row) return c.json({ error: 'Comment not found.' }, 404)
    let allowed = row.user_id === session.user.id
    if (!allowed) {
      const post = await db.one<{ user_id: string }>(
        'SELECT user_id FROM posts WHERE id = $1',
        [row.post_id],
      )
      if (post?.user_id === session.user.id) allowed = true
    }
    if (!allowed) return c.json({ error: 'You cannot delete this comment.' }, 403)
    await db.run('UPDATE post_comments SET deleted_at = $1 WHERE id = $2', [Date.now(), row.id])
    return c.json({ ok: true })
  })

  app.post('/api/posts/:id/repost', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const source = await db.one<{
      id: string
      user_id: string
      visibility: string
      deleted_at: number | null
    }>('SELECT id, user_id, visibility, deleted_at FROM posts WHERE id = $1', [c.req.param('id')])
    if (!source || !(await canSeePost(source, session.user.id)))
      return c.json({ error: 'Post not found.' }, 404)
    const body = parseBody(await c.req.json().catch(() => null)) ?? {}
    if (!onlyKeys(body, ['body', 'visibility']))
      return c.json({ error: 'Send repost options.' }, 400)
    const text = body.body === undefined ? '' : cleanText(body.body, 0, 4000)
    if (text === null) return c.json({ error: 'Keep the post under 4000 characters.' }, 400)
    const visibility = body.visibility ?? 'public'
    if (!['public', 'contacts', 'private'].includes(visibility as string))
      return c.json({ error: 'Choose visibility public, contacts or private.' }, 400)
    const id = crypto.randomUUID()
    const now = Date.now()
    await db.run(
      `INSERT INTO posts (id, user_id, body, visibility, repost_of, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [id, session.user.id, text, visibility, source.id, now],
    )
    const row = (await db.one<Parameters<typeof hydratePost>[0]>(
      'SELECT id, user_id, body, visibility, repost_of, created_at, deleted_at FROM posts WHERE id = $1',
      [id],
    ))!
    return c.json({ post: await hydratePost(row, session.user.id) }, 201)
  })

  app.get('/api/trending', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const since = Date.now() - 7 * 24 * 60 * 60 * 1000
    const tags = new Map<string, number>()
    const postRows = await db.query<{ tag: string; count: number }>(
      `WITH tags AS (
         SELECT LOWER(m[1]) AS tag FROM posts p,
           LATERAL regexp_matches(p.body, '#([[:alnum:]_]{1,64})', 'g') AS m
         WHERE p.deleted_at IS NULL AND p.visibility = 'public' AND p.created_at > $1
       ) SELECT tag, COUNT(*) AS count FROM tags GROUP BY tag ORDER BY count DESC LIMIT 30`,
      [since],
    )
    for (const row of postRows) tags.set(row.tag, Number(row.count))
    const chatRows = await db.query<{ tag: string; count: number }>(
      `SELECT mh.tag, COUNT(*) AS count FROM message_hashtags mh
       JOIN messages m ON m.id = mh.message_id
       JOIN chats c ON c.id = m.chat_id
       WHERE m.deleted_at IS NULL AND m.created_at > $1
         AND c.kind IN ('group', 'channel') AND c.visibility = 'public'
       GROUP BY mh.tag ORDER BY count DESC LIMIT 30`,
      [since],
    )
    for (const row of chatRows) {
      tags.set(row.tag, (tags.get(row.tag) ?? 0) + Number(row.count))
    }
    return c.json({
      topics: [...tags.entries()]
        .map(([tag, count]) => ({ tag, count }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 30),
    })
  })

  app.get('/api/suggested/users', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const rows = await db.query<{
      id: string
      display_name: string | null
      username: string
      bio: string | null
      avatar_media_id: string | null
      followers: number
    }>(
      `SELECT u.id, u.display_name, u.username, u.bio, u.avatar_media_id,
        (SELECT COUNT(*) FROM follows f WHERE f.following_id = u.id) AS followers
       FROM users u
       WHERE u.id != $1 AND u.username IS NOT NULL AND u.discoverable = TRUE
         AND NOT EXISTS (SELECT 1 FROM follows f WHERE f.follower_id = $1 AND f.following_id = u.id)
         AND NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.blocker_id = $1 AND b.blocked_id = u.id) OR (b.blocker_id = u.id AND b.blocked_id = $1))
       ORDER BY followers DESC, u.created_at DESC LIMIT 20`,
      [session.user.id],
    )
    const now = Date.now()
    return c.json({
      users: await Promise.all(
        rows.map(async (row) => ({
          id: row.id,
          displayName: row.display_name,
          username: row.username,
          bio: row.bio ?? null,
          avatarUrl: null,
          followersCount: Number(row.followers),
          avatarMediaId: undefined,
          _avatar: row.avatar_media_id ? true : false,
          avatarUrlResolved: await avatarFor(row.avatar_media_id, now),
        })),
      ),
    })
  })

  /* ------------------------------------------------ Account export */
  app.get('/api/account/export', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const blocked = ctx.limited(c, `export-account:${session.user.id}`, 3, 60 * 60_000)
    if (blocked) return blocked
    const now = Date.now()
    const user = await db.one<Record<string, unknown>>(
      `SELECT id, email, display_name, username, bio, emoji_status, created_at, last_seen_at,
              discoverable, dm_policy, preferences FROM users WHERE id = $1`,
      [session.user.id],
    )
    const chats = await db.query(
      `SELECT c.id, c.kind, c.name, c.username, c.visibility, cm.role, cm.joined_at,
              cm.muted, cm.archived, cm.pinned, cm.notify_level
       FROM chat_members cm JOIN chats c ON c.id = cm.chat_id WHERE cm.user_id = $1 ORDER BY c.updated_at DESC`,
      [session.user.id],
    )
    const contacts = await db.query(
      `SELECT u.id, u.email, u.display_name, u.username FROM contacts c
       JOIN users u ON u.id = c.contact_id WHERE c.owner_id = $1`,
      [session.user.id],
    )
    const blocks = await db.query(
      'SELECT blocked_id, created_at FROM blocks WHERE blocker_id = $1',
      [session.user.id],
    )
    const stories = await db.query(
      'SELECT id, caption, kind, audience, created_at, expires_at FROM stories WHERE user_id = $1 AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 500',
      [session.user.id],
    )
    const posts = await db.query(
      'SELECT id, body, visibility, repost_of, created_at FROM posts WHERE user_id = $1 AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 500',
      [session.user.id],
    )
    const marks = await db.query(
      'SELECT message_id, bookmark, important, note, tags, updated_at FROM message_marks WHERE user_id = $1',
      [session.user.id],
    )
    const notes = await db.query(
      'SELECT id, title, body, chat_id, pinned, created_at, updated_at FROM notes WHERE owner_id = $1',
      [session.user.id],
    )
    const lists = await db.query(
      'SELECT id, title, chat_id, created_at FROM lists WHERE owner_id = $1',
      [session.user.id],
    )
    const events = await db.query(
      'SELECT id, title, description, location, starts_at, ends_at, chat_id FROM events WHERE creator_id = $1',
      [session.user.id],
    )
    return c.json({
      exportedAt: now,
      user,
      chats,
      contacts,
      blocks,
      stories,
      posts,
      marks,
      notes,
      lists,
      events,
    })
  })

  void REACTION_EMOJIS
  void readTimestamp
  void logModeration
}
