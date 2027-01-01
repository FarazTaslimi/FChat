import {
  addChatMember,
  canPostMessage,
  createGroupOrChannel,
  createSecretChat,
  DEFAULT_MEMBER_PERMISSIONS,
  deleteMessageById,
  FCHAT_KIND,
  getChatItem,
  getChatRow,
  getHydratedMessage,
  getMembership,
  getMessageRow,
  isBlockedBetween,
  isChatBanned,
  isContact,
  listChatMemberIds,
  listChats,
  memberCan,
  parseAllowedReactions,
  parseDefaultPermissions,
  parsePermissions,
  sendMessage,
  setMessagePinned,
  updateChatRow,
  ALL_PERMISSIONS,
  type ChatRow,
  type Membership,
} from '../chats'
import type { ChatPermission } from '../../shared/types'
import { releaseMediaIfUnused } from '../media'
import type { FeatureContext } from '../feature-context'
import {
  cleanOptionalText,
  cleanText,
  isId,
  onlyKeys,
  parseBody,
  randomCode,
  randomToken,
  readBool,
  readIdList,
  readInt,
  readTimestamp,
} from '../http'
import { afterNewMessage } from '../message-hooks'
import { checkChatModeration, logModeration, touchLastSent } from '../moderation'

const USERNAME_PATTERN = /^[a-z][a-z0-9_]{3,31}$/

export function registerChatFeatures(ctx: FeatureContext): void {
  const { app, core, hub } = ctx
  const { db } = core

  async function sendWelcome(chat: ChatRow, now = Date.now()): Promise<void> {
    if (!chat.welcome_message || chat.kind === FCHAT_KIND) return
    const row = await sendMessage(
      core,
      chat,
      chat.user_id,
      {
        body: chat.welcome_message,
        kind: 'text',
        mediaId: null,
        replyToId: null,
        clientId: null,
        forwardedFromId: null,
      },
      now,
    )
    await afterNewMessage(core, hub, {
      chat,
      row,
      senderName: 'Chat',
      now,
      skipBusiness: true,
    })
  }

  /* ------------------------------------------------ Archive / pin / notify */
  app.post('/api/chats/:id/archive', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('id')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['archived']))
      return c.json({ error: 'Send archived true or false.' }, 400)
    const archived = readBool(body.archived)
    if (archived === null)
      return c.json({ error: 'archived must be true or false.' }, 400)
    await db.run(
      'UPDATE chat_members SET archived = $1 WHERE chat_id = $2 AND user_id = $3',
      [archived, chatId, session.user.id],
    )
    return c.json({ ok: true, chat: await getChatItem(core, session.user.id, chatId) })
  })

  app.post('/api/chats/:id/pin', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('id')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['pinned']))
      return c.json({ error: 'Send pinned true or false.' }, 400)
    const pinned = readBool(body.pinned)
    if (pinned === null)
      return c.json({ error: 'pinned must be true or false.' }, 400)
    const now = Date.now()
    const count = await db.one<{ count: number }>(
      'SELECT COUNT(*) AS count FROM chat_members WHERE user_id = $1 AND pinned = TRUE',
      [session.user.id],
    )
    if (pinned && !membership.pinned && Number(count?.count ?? 0) >= 10)
      return c.json({ error: 'You can pin up to 10 chats.' }, 400)
    await db.run(
      'UPDATE chat_members SET pinned = $1, pinned_at = $2 WHERE chat_id = $3 AND user_id = $4',
      [pinned, pinned ? now : null, chatId, session.user.id],
    )
    return c.json({ ok: true, chat: await getChatItem(core, session.user.id, chatId) })
  })

  app.post('/api/chats/:id/notifications', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('id')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['level']))
      return c.json({ error: 'Choose all, mentions or none.' }, 400)
    if (body.level !== 'all' && body.level !== 'mentions' && body.level !== 'none')
      return c.json({ error: 'Choose all, mentions or none.' }, 400)
    await db.run(
      'UPDATE chat_members SET notify_level = $1 WHERE chat_id = $2 AND user_id = $3',
      [body.level, chatId, session.user.id],
    )
    return c.json({ ok: true, notifyLevel: body.level })
  })

  /* ------------------------------------------------ Secret chats / history / delivery / screenshots */
  app.post('/api/chats/secret', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const blocked = ctx.limited(c, `secret:${session.user.id}`, 30, 60_000)
    if (blocked) return blocked
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['userId', 'ttlSeconds']) || !isId(body.userId))
      return c.json({ error: 'Send a valid user.' }, 400)
    if (body.userId === session.user.id)
      return c.json({ error: 'You cannot start a secret chat with yourself.' }, 400)
    let ttlSeconds = 0
    if (body.ttlSeconds !== undefined && body.ttlSeconds !== null) {
      const parsed = readInt(body.ttlSeconds, 0, 31 * 24 * 60 * 60)
      if (parsed === null)
        return c.json({ error: 'Send a valid self-destruct timer.' }, 400)
      ttlSeconds = parsed
    }
    const target = await db.one<{ id: string; dm_policy: string }>(
      'SELECT id, dm_policy FROM users WHERE id = $1',
      [body.userId],
    )
    if (!target) return c.json({ error: 'User not found.' }, 404)
    if (await isBlockedBetween(db, session.user.id, target.id))
      return c.json({ error: 'You cannot message this person.' }, 403)
    if (
      target.dm_policy === 'contacts' &&
      !(await isContact(db, target.id, session.user.id))
    )
      return c.json(
        { error: 'This person accepts messages from contacts only.' },
        403,
      )
    const now = Date.now()
    const chatId = await createSecretChat(
      db,
      session.user.id,
      target.id,
      ttlSeconds,
      now,
    )
    hub.push([session.user.id, target.id], { type: 'chat.refresh', chatId })
    const chat = await getChatItem(core, session.user.id, chatId, now)
    return c.json({ chat }, 201)
  })

  app.post('/api/chats/:id/clear', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('id')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    if (membership.chat.kind === FCHAT_KIND)
      return c.json({ error: 'FChat history cannot be cleared.' }, 403)
    const raw = await c.req.json().catch(() => ({}))
    const body = parseBody(raw) ?? {}
    if (!onlyKeys(body, ['forEveryone']))
      return c.json({ error: 'Send clear options.' }, 400)
    const forEveryone =
      body.forEveryone === undefined ? false : readBool(body.forEveryone)
    if (forEveryone === null)
      return c.json({ error: 'forEveryone must be true or false.' }, 400)
    const now = Date.now()
    if (forEveryone) {
      const canClearAll =
        membership.chat.kind === 'direct' ||
        membership.chat.kind === 'secret' ||
        membership.chat.kind === 'saved' ||
        membership.role === 'owner' ||
        memberCan(membership, 'delete')
      if (!canClearAll)
        return c.json({ error: 'You cannot clear history for everyone.' }, 403)
      const mediaRows = await db.query<{ media_id: string }>(
        `SELECT DISTINCT media_id FROM messages
         WHERE chat_id = $1 AND deleted_at IS NULL AND created_at <= $2 AND media_id IS NOT NULL`,
        [chatId, now],
      )
      await db.transaction(async (tx) => {
        const msgRows = await tx.query<{ id: string }>(
          'SELECT id FROM messages WHERE chat_id = $1 AND deleted_at IS NULL AND created_at <= $2',
          [chatId, now],
        )
        const msgIds = msgRows.map((row) => row.id)
        if (msgIds.length > 0) {
          await tx.run(
            `UPDATE messages SET body = '', deleted_at = $1, pinned_at = NULL, pinned_by = NULL
             WHERE chat_id = $2 AND deleted_at IS NULL AND created_at <= $1`,
            [now, chatId],
          )
          for (const id of msgIds) {
            await tx.run('DELETE FROM reactions WHERE message_id = $1', [id])
            await tx.run('DELETE FROM message_mentions WHERE message_id = $1', [id])
            await tx.run('DELETE FROM message_hashtags WHERE message_id = $1', [id])
            await tx.run('DELETE FROM message_reminders WHERE message_id = $1', [id])
            await tx.run('DELETE FROM collection_messages WHERE message_id = $1', [id])
            await tx.run('DELETE FROM message_hides WHERE message_id = $1', [id])
            await tx.run('DELETE FROM message_edits WHERE message_id = $1', [id])
            await tx.run('DELETE FROM message_views WHERE message_id = $1', [id])
          }
        }
      })
      for (const item of mediaRows) {
        await releaseMediaIfUnused(core, item.media_id, now)
      }
      await ctx.notifyChat(chatId, { type: 'chat.cleared', chatId, forEveryone: true })
      await ctx.notifyChat(chatId, { type: 'chat.refresh', chatId })
    } else {
      await db.run(
        `INSERT INTO message_hides (message_id, user_id, hidden_at)
         SELECT id, $2, $3 FROM messages
         WHERE chat_id = $1 AND deleted_at IS NULL AND created_at <= $3
         ON CONFLICT DO NOTHING`,
        [chatId, session.user.id, now],
      )
      hub.push([session.user.id], { type: 'chat.refresh', chatId })
    }
    return c.json({ ok: true })
  })

  app.post('/api/chats/:id/delivered', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('id')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    if (membership.chat.kind === FCHAT_KIND)
      return c.json({ ok: true, lastDeliveredAt: membership.lastDeliveredAt })
    const now = Date.now()
    await db.run(
      `UPDATE chat_members SET last_delivered_at = GREATEST(last_delivered_at, $1)
       WHERE chat_id = $2 AND user_id = $3`,
      [now, chatId, session.user.id],
    )
    const members = await listChatMemberIds(db, chatId)
    const others = members.filter((id) => id !== session.user.id)
    if (others.length > 0) {
      hub.push(others, {
        type: 'chat.delivered',
        chatId,
        userId: session.user.id,
        lastDeliveredAt: now,
      })
    }
    return c.json({ ok: true, lastDeliveredAt: now })
  })

  app.post('/api/chats/:id/screenshot', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('id')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    if (membership.chat.kind !== 'secret' && membership.chat.kind !== 'direct')
      return c.json({ error: 'Screenshot alerts apply to private chats only.' }, 400)
    const now = Date.now()
    const members = await listChatMemberIds(db, chatId)
    const others = members.filter((id) => id !== session.user.id)
    if (others.length > 0) {
      hub.push(others, {
        type: 'security.screenshot',
        chatId,
        userId: session.user.id,
        displayName: session.user.displayName ?? 'User',
        createdAt: now,
      })
    }
    return c.json({ ok: true })
  })

  /* ------------------------------------------------ Folders */
  type FolderRow = {
    id: string
    user_id: string
    name: string
    icon: string | null
    include_rule: string | null
    exclude_rule: string | null
    position: number
    created_at: number
    updated_at: number
  }

  function mapFolder(row: FolderRow) {
    return {
      id: row.id,
      name: row.name,
      icon: row.icon,
      includeRule: row.include_rule ? JSON.parse(row.include_rule) : null,
      excludeRule: row.exclude_rule ? JSON.parse(row.exclude_rule) : null,
      position: row.position,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  async function readRule(value: unknown): Promise<string | null | 'bad'> {
    if (value === null) return null
    if (!value || typeof value !== 'object' || Array.isArray(value)) return 'bad'
    const rule = value as Record<string, unknown>
    const allowed = ['kind', 'unread', 'muted', 'contacts']
    if (!onlyKeys(rule, allowed)) return 'bad'
    const clean: Record<string, unknown> = {}
    if (rule.kind !== undefined) {
      if (!['direct', 'group', 'channel', 'saved'].includes(rule.kind as string))
        return 'bad'
      clean.kind = rule.kind
    }
    for (const key of ['unread', 'muted', 'contacts']) {
      if (rule[key] !== undefined) {
        if (typeof rule[key] !== 'boolean') return 'bad'
        clean[key] = rule[key]
      }
    }
    return Object.keys(clean).length ? JSON.stringify(clean) : null
  }

  async function folderFor(userId: string, id: string): Promise<FolderRow | null> {
    return db.one<FolderRow>(
      'SELECT id, user_id, name, icon, include_rule, exclude_rule, position, created_at, updated_at FROM chat_folders WHERE id = $1 AND user_id = $2',
      [id, userId],
    )
  }

  app.get('/api/folders', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const rows = await db.query<FolderRow>(
      'SELECT id, user_id, name, icon, include_rule, exclude_rule, position, created_at, updated_at FROM chat_folders WHERE user_id = $1 ORDER BY position ASC, created_at ASC',
      [session.user.id],
    )
    if (rows.length === 0) return c.json({ folders: [] })
    const now = Date.now()
    const all = await listChats(core, session.user, now)
    const nonFchat = all.filter((chat) => chat.kind !== FCHAT_KIND)
    const contactRows = await db.query<{ contact_id: string }>(
      'SELECT contact_id FROM contacts WHERE owner_id = $1',
      [session.user.id],
    )
    const contacts = new Set(contactRows.map((row) => row.contact_id))
    const includedRows = await db.query<{ folder_id: string; chat_id: string }>(
      `SELECT fc.folder_id, fc.chat_id FROM folder_chats fc
       JOIN chat_folders f ON f.id = fc.folder_id WHERE f.user_id = $1`,
      [session.user.id],
    )
    const excludedRows = await db.query<{ folder_id: string; chat_id: string }>(
      `SELECT fe.folder_id, fe.chat_id FROM folder_excluded_chats fe
       JOIN chat_folders f ON f.id = fe.folder_id WHERE f.user_id = $1`,
      [session.user.id],
    )
    const includedByFolder = new Map<string, Set<string>>()
    for (const r of includedRows) {
      let set = includedByFolder.get(r.folder_id)
      if (!set) { set = new Set(); includedByFolder.set(r.folder_id, set) }
      set.add(r.chat_id)
    }
    const excludedByFolder = new Map<string, Set<string>>()
    for (const r of excludedRows) {
      let set = excludedByFolder.get(r.folder_id)
      if (!set) { set = new Set(); excludedByFolder.set(r.folder_id, set) }
      set.add(r.chat_id)
    }
    const folders = rows.map((row) => {
      const included = includedByFolder.get(row.id) ?? new Set<string>()
      const excluded = excludedByFolder.get(row.id) ?? new Set<string>()
      const rule = row.include_rule ? JSON.parse(row.include_rule) : null
      let chatCount = 0
      let unreadCount = 0
      for (const chat of nonFchat) {
        if (excluded.has(chat.id)) continue
        let match = included.has(chat.id)
        if (!match && rule) {
          match = true
          if (rule.kind && chat.kind !== rule.kind) match = false
          else if (rule.unread && chat.unreadCount === 0) match = false
          else if (rule.muted !== undefined && chat.muted !== rule.muted) match = false
          else if (rule.contacts === true) {
            if (chat.kind !== 'direct' || !chat.peer || !contacts.has(chat.peer.id))
              match = false
          } else if (rule.contacts === false) {
            if (chat.kind === 'direct' && chat.peer && contacts.has(chat.peer.id))
              match = false
          }
        }
        if (match) {
          chatCount += 1
          unreadCount += chat.unreadCount
        }
      }
      return { ...mapFolder(row), chatCount, unreadCount }
    })
    return c.json({ folders })
  })

  app.post('/api/folders', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const count = await db.one<{ count: number }>(
      'SELECT COUNT(*) AS count FROM chat_folders WHERE user_id = $1',
      [session.user.id],
    )
    if (Number(count?.count ?? 0) >= 30)
      return c.json({ error: 'You can create up to 30 folders.' }, 400)
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['name', 'icon', 'includeRule', 'excludeRule']))
      return c.json({ error: 'Send the folder details.' }, 400)
    const name = cleanText(body.name, 1, 30)
    if (!name) return c.json({ error: 'Use 1 to 30 characters for the folder name.' }, 400)
    const icon =
      body.icon === undefined ? null : cleanOptionalText(body.icon, 8)
    if (icon === undefined) return c.json({ error: 'Send a short folder icon.' }, 400)
    const includeRule = await readRule(body.includeRule ?? null)
    if (includeRule === 'bad') return c.json({ error: 'Send a valid include rule.' }, 400)
    const excludeRule = await readRule(body.excludeRule ?? null)
    if (excludeRule === 'bad') return c.json({ error: 'Send a valid exclude rule.' }, 400)
    const id = crypto.randomUUID()
    const now = Date.now()
    const position = Number(count?.count ?? 0)
    await db.run(
      `INSERT INTO chat_folders (id, user_id, name, icon, include_rule, exclude_rule, position, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)`,
      [id, session.user.id, name, icon ?? null, includeRule, excludeRule, position, now],
    )
    const row = (await folderFor(session.user.id, id))!
    return c.json({ folder: mapFolder(row) }, 201)
  })

  app.post('/api/folders/reorder', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['folderIds']))
      return c.json({ error: 'Send folder ids.' }, 400)
    const ids = readIdList(body.folderIds, 30)
    if (!ids || ids.length === 0)
      return c.json({ error: 'Send a valid folder list.' }, 400)
    if (new Set(ids).size !== ids.length)
      return c.json({ error: 'Folder ids must be unique.' }, 400)
    const owned = await db.query<{ id: string }>(
      'SELECT id FROM chat_folders WHERE user_id = $1',
      [session.user.id],
    )
    const ownedSet = new Set(owned.map((row) => row.id))
    if (ids.some((id) => !ownedSet.has(id)))
      return c.json({ error: 'Folder not found.' }, 404)
    const now = Date.now()
    await db.transaction(async (tx) => {
      for (let i = 0; i < ids.length; i++) {
        await tx.run(
          'UPDATE chat_folders SET position = $1, updated_at = $2 WHERE id = $3 AND user_id = $4',
          [i, now, ids[i], session.user.id],
        )
      }
    })
    return c.json({ ok: true })
  })

  app.patch('/api/folders/:id', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const folder = await folderFor(session.user.id, c.req.param('id'))
    if (!folder) return c.json({ error: 'Folder not found.' }, 404)
    const body = parseBody(await c.req.json().catch(() => null))
    if (
      !body ||
      !onlyKeys(body, ['name', 'icon', 'includeRule', 'excludeRule', 'position'])
    )
      return c.json({ error: 'Send the folder details.' }, 400)
    let name = folder.name
    let icon = folder.icon
    let includeRule = folder.include_rule
    let excludeRule = folder.exclude_rule
    let position = folder.position
    if (body.name !== undefined) {
      const parsed = cleanText(body.name, 1, 30)
      if (!parsed) return c.json({ error: 'Use 1 to 30 characters for the folder name.' }, 400)
      name = parsed
    }
    if (body.icon !== undefined) {
      const parsed = cleanOptionalText(body.icon, 8)
      if (parsed === undefined) return c.json({ error: 'Send a short folder icon.' }, 400)
      icon = parsed
    }
    if (body.includeRule !== undefined) {
      const parsed = await readRule(body.includeRule)
      if (parsed === 'bad') return c.json({ error: 'Send a valid include rule.' }, 400)
      includeRule = parsed
    }
    if (body.excludeRule !== undefined) {
      const parsed = await readRule(body.excludeRule)
      if (parsed === 'bad') return c.json({ error: 'Send a valid exclude rule.' }, 400)
      excludeRule = parsed
    }
    if (body.position !== undefined) {
      const parsed = readInt(body.position, 0, 1000)
      if (parsed === null) return c.json({ error: 'Send a valid position.' }, 400)
      position = parsed
    }
    await db.run(
      `UPDATE chat_folders SET name = $1, icon = $2, include_rule = $3, exclude_rule = $4,
         position = $5, updated_at = $6 WHERE id = $7`,
      [name, icon, includeRule, excludeRule, position, Date.now(), folder.id],
    )
    return c.json({ folder: mapFolder((await folderFor(session.user.id, folder.id))!) })
  })

  app.delete('/api/folders/:id', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const folder = await folderFor(session.user.id, c.req.param('id'))
    if (!folder) return c.json({ error: 'Folder not found.' }, 404)
    await db.run('DELETE FROM folder_chats WHERE folder_id = $1', [folder.id])
    await db.run('DELETE FROM folder_excluded_chats WHERE folder_id = $1', [folder.id])
    await db.run('DELETE FROM folder_shares WHERE folder_id = $1', [folder.id])
    await db.run('DELETE FROM chat_folders WHERE id = $1', [folder.id])
    await db.run('UPDATE users SET default_folder_id = NULL WHERE id = $1 AND default_folder_id = $2', [
      session.user.id,
      folder.id,
    ])
    return c.json({ ok: true })
  })

  app.post('/api/folders/:id/chats', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const folder = await folderFor(session.user.id, c.req.param('id'))
    if (!folder) return c.json({ error: 'Folder not found.' }, 404)
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['chatIds']))
      return c.json({ error: 'Send chat ids.' }, 400)
    const ids = readIdList(body.chatIds, 200)
    if (!ids) return c.json({ error: 'Send a valid chat list.' }, 400)
    const now = Date.now()
    for (const chatId of ids) {
      const membership = await getMembership(db, chatId, session.user.id)
      if (!membership) continue
      await db.run(
        `INSERT INTO folder_chats (folder_id, chat_id, added_at) VALUES ($1, $2, $3)
         ON CONFLICT DO NOTHING`,
        [folder.id, chatId, now],
      )
      await db.run(
        'DELETE FROM folder_excluded_chats WHERE folder_id = $1 AND chat_id = $2',
        [folder.id, chatId],
      )
    }
    return c.json({ ok: true })
  })

  app.delete('/api/folders/:id/chats/:chatId', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const folder = await folderFor(session.user.id, c.req.param('id'))
    if (!folder) return c.json({ error: 'Folder not found.' }, 404)
    const chatId = c.req.param('chatId')
    const includeRule = folder.include_rule ? JSON.parse(folder.include_rule) : null
    if (includeRule) {
      // A rule may still include this chat: exclude it explicitly.
      await db.run(
        `INSERT INTO folder_excluded_chats (folder_id, chat_id) VALUES ($1, $2)
         ON CONFLICT DO NOTHING`,
        [folder.id, chatId],
      )
    }
    await db.run('DELETE FROM folder_chats WHERE folder_id = $1 AND chat_id = $2', [
      folder.id,
      chatId,
    ])
    return c.json({ ok: true })
  })

  app.get('/api/folders/:id/chats', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const folder = await folderFor(session.user.id, c.req.param('id'))
    if (!folder) return c.json({ error: 'Folder not found.' }, 404)
    const now = Date.now()
    const all = await listChats(core, session.user, now)
    const included = new Set(
      (
        await db.query<{ chat_id: string }>(
          'SELECT chat_id FROM folder_chats WHERE folder_id = $1',
          [folder.id],
        )
      ).map((row) => row.chat_id),
    )
    const excluded = new Set(
      (
        await db.query<{ chat_id: string }>(
          'SELECT chat_id FROM folder_excluded_chats WHERE folder_id = $1',
          [folder.id],
        )
      ).map((row) => row.chat_id),
    )
    const contactRows = await db.query<{ contact_id: string }>(
      'SELECT contact_id FROM contacts WHERE owner_id = $1',
      [session.user.id],
    )
    const contacts = new Set(contactRows.map((row) => row.contact_id))
    const rule = folder.include_rule ? JSON.parse(folder.include_rule) : null
    const matchesRule = (chat: (typeof all)[number]) => {
      if (!rule) return false
      if (rule.kind && chat.kind !== rule.kind) return false
      if (rule.unread && chat.unreadCount === 0) return false
      if (rule.muted !== undefined && chat.muted !== rule.muted) return false
      if (rule.contacts === true) {
        if (chat.kind !== 'direct' || !chat.peer || !contacts.has(chat.peer.id))
          return false
      }
      if (rule.contacts === false) {
        if (chat.kind === 'direct' && chat.peer && contacts.has(chat.peer.id))
          return false
      }
      return true
    }
    const chats = all
      .filter(
        (chat) =>
          chat.kind !== FCHAT_KIND &&
          !excluded.has(chat.id) &&
          (included.has(chat.id) || matchesRule(chat)),
      )
      .sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
        return (b.lastMessageAt ?? b.updatedAt) - (a.lastMessageAt ?? a.updatedAt)
      })
    return c.json({ folder: mapFolder(folder), chats })
  })

  app.post('/api/folders/:id/share', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const folder = await folderFor(session.user.id, c.req.param('id'))
    if (!folder) return c.json({ error: 'Folder not found.' }, 404)
    const existing = await db.one<{ token: string }>(
      'SELECT token FROM folder_shares WHERE folder_id = $1 AND created_by = $2 LIMIT 1',
      [folder.id, session.user.id],
    )
    if (existing) return c.json({ token: existing.token })
    const token = randomToken(18)
    await db.run(
      'INSERT INTO folder_shares (token, folder_id, created_by, created_at) VALUES ($1, $2, $3, $4)',
      [token, folder.id, session.user.id, Date.now()],
    )
    return c.json({ token }, 201)
  })

  app.get('/api/folders/share/:token', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const share = await db.one<{ folder_id: string }>(
      'SELECT folder_id FROM folder_shares WHERE token = $1',
      [c.req.param('token')],
    )
    if (!share) return c.json({ error: 'Folder link not found.' }, 404)
    const folder = await db.one<FolderRow>(
      'SELECT id, user_id, name, icon, include_rule, exclude_rule, position, created_at, updated_at FROM chat_folders WHERE id = $1',
      [share.folder_id],
    )
    if (!folder) return c.json({ error: 'Folder link not found.' }, 404)
    const chats = await db.query<{ id: string; name: string; kind: string }>(
      `SELECT c.id, c.name, c.kind FROM folder_chats fc JOIN chats c ON c.id = fc.chat_id
       WHERE fc.folder_id = $1 LIMIT 200`,
      [folder.id],
    )
    return c.json({
      folder: { name: folder.name, icon: folder.icon, rule: folder.include_rule ? JSON.parse(folder.include_rule) : null },
      chats: chats.map((row) => ({ id: row.id, name: row.name, kind: row.kind })),
    })
  })

  app.post('/api/folders/share/:token/import', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const share = await db.one<{ folder_id: string }>(
      'SELECT folder_id FROM folder_shares WHERE token = $1',
      [c.req.param('token')],
    )
    if (!share) return c.json({ error: 'Folder link not found.' }, 404)
    const source = await db.one<FolderRow>(
      'SELECT id, user_id, name, icon, include_rule, exclude_rule, position, created_at, updated_at FROM chat_folders WHERE id = $1',
      [share.folder_id],
    )
    if (!source) return c.json({ error: 'Folder link not found.' }, 404)
    const count = await db.one<{ count: number }>(
      'SELECT COUNT(*) AS count FROM chat_folders WHERE user_id = $1',
      [session.user.id],
    )
    if (Number(count?.count ?? 0) >= 30)
      return c.json({ error: 'You can create up to 30 folders.' }, 400)
    const id = crypto.randomUUID()
    const now = Date.now()
    await db.run(
      `INSERT INTO chat_folders (id, user_id, name, icon, include_rule, exclude_rule, position, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)`,
      [
        id,
        session.user.id,
        source.name,
        source.icon,
        source.include_rule,
        source.exclude_rule,
        Number(count?.count ?? 0),
        now,
      ],
    )
    const sourceChats = await db.query<{ chat_id: string }>(
      'SELECT chat_id FROM folder_chats WHERE folder_id = $1',
      [source.id],
    )
    for (const row of sourceChats) {
      const membership = await getMembership(db, row.chat_id, session.user.id)
      if (!membership) continue
      await db.run(
        'INSERT INTO folder_chats (folder_id, chat_id, added_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
        [id, row.chat_id, now],
      )
    }
    return c.json({ folder: mapFolder((await folderFor(session.user.id, id))!) }, 201)
  })

  /* ------------------------------------------------ Public username / invites */
  app.get('/api/chats/username/:username', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const username = c.req.param('username').replace(/^@/, '').toLowerCase()
    const chat = await db.one<ChatRow>(
      `SELECT id, user_id, kind, name, visibility, direct_key, avatar_media_id, username,
              description, rules, slow_mode_seconds, join_approval, is_forum,
              discussion_chat_id, welcome_message, auto_delete_seconds, created_at, updated_at
       FROM chats WHERE username = $1 AND kind IN ('group', 'channel')`,
      [username],
    )
    if (!chat) return c.json({ error: 'Chat not found.' }, 404)
    const membership = await getMembership(db, chat.id, session.user.id)
    const item = membership
      ? await getChatItem(core, session.user.id, chat.id)
      : null
    return c.json({
      chat: item,
      info: {
        id: chat.id,
        kind: chat.kind,
        name: chat.name,
        username: chat.username,
        description: chat.description,
        rules: chat.rules,
        visibility: chat.visibility,
        memberCount: Number(
          (
            await db.one<{ count: number }>(
              'SELECT COUNT(*) AS count FROM chat_members WHERE chat_id = $1',
              [chat.id],
            )
          )?.count ?? 0,
        ),
        joined: Boolean(membership),
        joinApproval: Boolean(chat.join_approval),
      },
    })
  })

  app.post('/api/chats/:id/invites', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('id')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    if (membership.chat.kind !== 'group' && membership.chat.kind !== 'channel')
      return c.json({ error: 'Invite links exist only for groups and channels.' }, 400)
    if (!memberCan(membership, 'manage_invites') && membership.role !== 'owner')
      return c.json({ error: 'You cannot create invite links.' }, 403)
    const body = parseBody(await c.req.json().catch(() => null)) ?? {}
    if (!onlyKeys(body, ['expiresInSeconds', 'maxUses', 'requiresApproval']))
      return c.json({ error: 'Send invite settings.' }, 400)
    let expiresAt: number | null = null
    if (body.expiresInSeconds !== undefined && body.expiresInSeconds !== null) {
      const seconds = readInt(body.expiresInSeconds, 60, 365 * 24 * 60 * 60)
      if (seconds === null)
        return c.json({ error: 'Send a valid expiry time.' }, 400)
      expiresAt = Date.now() + seconds * 1000
    }
    let maxUses: number | null = null
    if (body.maxUses !== undefined && body.maxUses !== null) {
      const uses = readInt(body.maxUses, 1, 100_000)
      if (uses === null) return c.json({ error: 'Send a valid use limit.' }, 400)
      maxUses = uses
    }
    let requiresApproval = false
    if (body.requiresApproval !== undefined) {
      const value = readBool(body.requiresApproval)
      if (value === null)
        return c.json({ error: 'requiresApproval must be true or false.' }, 400)
      requiresApproval = value
    }
    let code = randomCode(10)
    for (let i = 0; i < 5; i++) {
      const exists = await db.one<{ code: string }>(
        'SELECT code FROM chat_invites WHERE code = $1',
        [code],
      )
      if (!exists) break
      code = randomCode(10)
    }
    const now = Date.now()
    await db.run(
      `INSERT INTO chat_invites (code, chat_id, creator_id, expires_at, max_uses, uses, requires_approval, created_at)
       VALUES ($1, $2, $3, $4, $5, 0, $6, $7)`,
      [code, chatId, session.user.id, expiresAt, maxUses, requiresApproval, now],
    )
    return c.json(
      {
        invite: {
          code,
          chatId,
          expiresAt,
          maxUses,
          uses: 0,
          requiresApproval,
          createdAt: now,
        },
      },
      201,
    )
  })

  app.get('/api/chats/:id/invites', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('id')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    if (!memberCan(membership, 'manage_invites') && membership.role !== 'owner')
      return c.json({ error: 'You cannot see invite links.' }, 403)
    const rows = await db.query<{
      code: string
      expires_at: number | null
      max_uses: number | null
      uses: number
      requires_approval: boolean
      created_at: number
    }>(
      `SELECT code, expires_at, max_uses, uses, requires_approval, created_at
       FROM chat_invites WHERE chat_id = $1 ORDER BY created_at DESC LIMIT 100`,
      [chatId],
    )
    return c.json({
      invites: rows.map((row) => ({
        code: row.code,
        chatId,
        expiresAt: row.expires_at,
        maxUses: row.max_uses,
        uses: Number(row.uses),
        requiresApproval: Boolean(row.requires_approval),
        createdAt: row.created_at,
      })),
    })
  })

  app.delete('/api/chats/:id/invites/:code', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('id')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    if (!memberCan(membership, 'manage_invites') && membership.role !== 'owner')
      return c.json({ error: 'You cannot remove invite links.' }, 403)
    await db.run('DELETE FROM chat_invites WHERE code = $1 AND chat_id = $2', [
      c.req.param('code'),
      chatId,
    ])
    return c.json({ ok: true })
  })

  async function invitePreview(code: string) {
    const invite = await db.one<{
      code: string
      chat_id: string
      expires_at: number | null
      max_uses: number | null
      uses: number
      requires_approval: boolean
    }>(
      'SELECT code, chat_id, expires_at, max_uses, uses, requires_approval FROM chat_invites WHERE code = $1',
      [code],
    )
    if (!invite) return null
    if (invite.expires_at !== null && invite.expires_at <= Date.now()) return null
    if (invite.max_uses !== null && Number(invite.uses) >= invite.max_uses) return null
    const chat = await getChatRow(db, invite.chat_id)
    if (!chat) return null
    const count = await db.one<{ count: number }>(
      'SELECT COUNT(*) AS count FROM chat_members WHERE chat_id = $1',
      [chat.id],
    )
    return {
      code: invite.code,
      chatId: chat.id,
      chatName: chat.name,
      chatKind: chat.kind,
      visibility: chat.visibility,
      description: chat.description,
      memberCount: Number(count?.count ?? 0),
      requiresApproval: Boolean(invite.requires_approval) || Boolean(chat.join_approval),
      expiresAt: invite.expires_at,
      maxUses: invite.max_uses,
      uses: Number(invite.uses),
      joinApproval: Boolean(chat.join_approval),
    }
  }

  app.get('/api/invites/:code', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const preview = await invitePreview(c.req.param('code'))
    if (!preview) return c.json({ error: 'Invite link not found or expired.' }, 404)
    const membership = await getMembership(db, preview.chatId, session.user.id)
    return c.json({ invite: preview, joined: Boolean(membership) })
  })

  app.post('/api/invites/:code/join', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const code = c.req.param('code')
    const invite = await invitePreview(code)
    if (!invite) return c.json({ error: 'Invite link not found or expired.' }, 404)
    const chatId = invite.chatId
    const existing = await getMembership(db, chatId, session.user.id)
    if (existing) {
      return c.json({
        joined: true,
        chat: await getChatItem(core, session.user.id, chatId),
      })
    }
    if (await isChatBanned(db, chatId, session.user.id))
      return c.json({ error: 'You are banned from this chat.' }, 403)
    const now = Date.now()
    if (invite.requiresApproval) {
      await db.run(
        `INSERT INTO chat_join_requests (id, chat_id, user_id, status, created_at)
         VALUES ($1, $2, $3, 'pending', $4)
         ON CONFLICT (chat_id, user_id) DO UPDATE SET status = 'pending', created_at = $4, decided_at = NULL`,
        [crypto.randomUUID(), chatId, session.user.id, now],
      )
      await ctx.notifyChat(chatId, {
        type: 'join.request',
        chatId,
        userId: session.user.id,
        displayName: session.user.displayName,
      })
      return c.json({ joined: false, pending: true })
    }
    const added = await addChatMember(db, chatId, session.user.id, now)
    if (added) {
      await db.run(
        'UPDATE chat_invites SET uses = uses + 1 WHERE code = $1',
        [code],
      )
      await db.run(
        `INSERT INTO chat_join_requests (id, chat_id, user_id, status, created_at, decided_at)
         VALUES ($1, $2, $3, 'approved', $4, $4)
         ON CONFLICT (chat_id, user_id) DO UPDATE SET status = 'approved', decided_at = $4`,
        [crypto.randomUUID(), chatId, session.user.id, now],
      )
      await ctx.notifyChat(chatId, { type: 'chat.refresh', chatId })
      await ctx.notifyChat(chatId, {
        type: 'member.joined',
        chatId,
        userId: session.user.id,
        displayName: session.user.displayName,
      })
      const chat = await getChatRow(db, chatId)
      if (chat) await sendWelcome(chat, now)
    }
    return c.json({
      joined: true,
      chat: await getChatItem(core, session.user.id, chatId),
    })
  })

  /* ------------------------------------------------ Join requests */
  app.get('/api/chats/:id/join-requests', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('id')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    if (!memberCan(membership, 'add_members') && membership.role !== 'owner')
      return c.json({ error: 'You cannot see join requests.' }, 403)
    const rows = await db.query<{
      id: string
      user_id: string
      display_name: string | null
      username: string | null
      created_at: number
    }>(
      `SELECT jr.id, jr.user_id, u.display_name, u.username, jr.created_at
       FROM chat_join_requests jr LEFT JOIN users u ON u.id = jr.user_id
       WHERE jr.chat_id = $1 AND jr.status = 'pending' ORDER BY jr.created_at ASC`,
      [chatId],
    )
    return c.json({
      requests: rows.map((row) => ({
        id: row.id,
        userId: row.user_id,
        displayName: row.display_name,
        username: row.username,
        createdAt: row.created_at,
      })),
    })
  })

  app.post('/api/chats/:id/join-requests/:requestId', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('id')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    if (!memberCan(membership, 'add_members') && membership.role !== 'owner')
      return c.json({ error: 'You cannot decide join requests.' }, 403)
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['approve']) || typeof body.approve !== 'boolean')
      return c.json({ error: 'Send approve true or false.' }, 400)
    const request = await db.one<{ id: string; user_id: string; status: string }>(
      'SELECT id, user_id, status FROM chat_join_requests WHERE id = $1 AND chat_id = $2',
      [c.req.param('requestId'), chatId],
    )
    if (!request) return c.json({ error: 'Join request not found.' }, 404)
    if (request.status !== 'pending')
      return c.json({ error: 'This request was already decided.' }, 400)
    const now = Date.now()
    await db.run(
      'UPDATE chat_join_requests SET status = $1, decided_at = $2, decided_by = $3 WHERE id = $4',
      [body.approve ? 'approved' : 'rejected', now, session.user.id, request.id],
    )
    if (body.approve) {
      const added = await addChatMember(db, chatId, request.user_id, now)
      if (added) {
        await ctx.notifyChat(chatId, { type: 'chat.refresh', chatId })
        await ctx.notifyChat(chatId, {
          type: 'member.joined',
          chatId,
          userId: request.user_id,
        })
        const chat = await getChatRow(db, chatId)
        if (chat) await sendWelcome(chat, now)
      }
    }
    hub.push([request.user_id], {
      type: 'join.request.decided',
      chatId,
      approved: body.approve,
    })
    return c.json({ ok: true })
  })

  /* ------------------------------------------------ Bans / restrict / moderation */
  app.post('/api/chats/:id/members/:userId/restrict', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('id')
    const targetId = c.req.param('userId')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    if (membership.chat.kind !== 'group')
      return c.json({ error: 'Restrictions exist only in groups.' }, 400)
    if (!memberCan(membership, 'ban') && membership.role !== 'owner')
      return c.json({ error: 'You cannot restrict members.' }, 403)
    const target = await getMembership(db, chatId, targetId)
    if (!target) return c.json({ error: 'Member not found.' }, 404)
    if (target.role === 'owner')
      return c.json({ error: 'The owner cannot be restricted.' }, 400)
    if (membership.role === 'admin' && target.role === 'admin')
      return c.json({ error: 'Only the owner can restrict an admin.' }, 403)
    const body = parseBody(await c.req.json().catch(() => null)) ?? {}
    if (!onlyKeys(body, ['seconds', 'until', 'reason']))
      return c.json({ error: 'Send the restriction time.' }, 400)
    const now = Date.now()
    let until: number | null = null
    if (body.until !== undefined && body.until !== null)
      until = readTimestamp(body.until)
    else if (body.seconds !== undefined && body.seconds !== null) {
      const seconds = readInt(body.seconds, 0, 365 * 24 * 60 * 60)
      if (seconds !== null) until = seconds === 0 ? null : now + seconds * 1000
    } else until = now + 24 * 60 * 60 * 1000
    if (until !== null && until <= now && until !== 0)
      return c.json({ error: 'Send a future restriction time.' }, 400)
    let reason: string | null = null
    if (body.reason !== undefined && body.reason !== null) {
      reason = cleanOptionalText(body.reason, 300) ?? null
      if (reason === undefined)
        return c.json({ error: 'Keep the reason under 300 characters.' }, 400)
    }
    await db.run(
      'UPDATE chat_members SET restricted_until = $1 WHERE chat_id = $2 AND user_id = $3',
      [until, chatId, targetId],
    )
    await logModeration(core, {
      chatId,
      actorId: session.user.id,
      targetUserId: targetId,
      action: until ? 'restrict' : 'unrestrict',
      details: reason,
      now,
    })
    hub.push([targetId], {
      type: 'member.restricted',
      chatId,
      restrictedUntil: until,
      reason,
    })
    return c.json({ ok: true, restrictedUntil: until })
  })

  app.get('/api/chats/:id/bans', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('id')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    if (!memberCan(membership, 'ban') && membership.role !== 'owner')
      return c.json({ error: 'You cannot see banned members.' }, 403)
    const rows = await db.query<{
      user_id: string
      created_at: number
      until: number | null
      reason: string | null
      display_name: string | null
    }>(
      `SELECT b.user_id, b.created_at, b.until, b.reason, u.display_name
       FROM chat_bans b LEFT JOIN users u ON u.id = b.user_id
       WHERE b.chat_id = $1 ORDER BY b.created_at DESC LIMIT 200`,
      [chatId],
    )
    return c.json({
      bans: rows.map((row) => ({
        userId: row.user_id,
        displayName: row.display_name,
        bannedAt: row.created_at,
        until: row.until,
        reason: row.reason,
      })),
    })
  })

  app.post('/api/chats/:id/bans', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('id')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    if (membership.chat.visibility !== 'public')
      return c.json({ error: 'Bans exist only in public chats.' }, 400)
    if (!memberCan(membership, 'ban') && membership.role !== 'owner')
      return c.json({ error: 'You cannot ban members.' }, 403)
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['userId', 'until', 'seconds', 'reason']) || !isId(body.userId))
      return c.json({ error: 'Send a user to ban.' }, 400)
    if (body.userId === session.user.id)
      return c.json({ error: 'You cannot ban yourself.' }, 400)
    const target = await getMembership(db, chatId, body.userId)
    if (target && target.role === 'owner')
      return c.json({ error: 'The owner cannot be banned.' }, 400)
    if (target && membership.role === 'admin' && target.role === 'admin')
      return c.json({ error: 'Only the owner can ban an admin.' }, 403)
    const now = Date.now()
    let until: number | null = null
    if (body.until !== undefined && body.until !== null) {
      until = readTimestamp(body.until)
      if (until === null) return c.json({ error: 'Send a valid ban time.' }, 400)
    } else if (body.seconds !== undefined && body.seconds !== null) {
      const seconds = readInt(body.seconds, 1, 365 * 24 * 60 * 60)
      if (seconds === null) return c.json({ error: 'Send a valid ban time.' }, 400)
      until = now + seconds * 1000
    }
    let reason: string | null = null
    if (body.reason !== undefined && body.reason !== null) {
      const parsed = cleanOptionalText(body.reason, 300)
      if (parsed === undefined) return c.json({ error: 'Keep the reason under 300 characters.' }, 400)
      reason = parsed
    }
    await db.run('DELETE FROM chat_members WHERE chat_id = $1 AND user_id = $2', [chatId, body.userId])
    await db.run(
      `INSERT INTO chat_bans (chat_id, user_id, created_at, until, reason, banned_by)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (chat_id, user_id) DO UPDATE SET until = EXCLUDED.until,
         reason = EXCLUDED.reason, banned_by = EXCLUDED.banned_by, created_at = EXCLUDED.created_at`,
      [chatId, body.userId, now, until, reason, session.user.id],
    )
    await logModeration(core, {
      chatId,
      actorId: session.user.id,
      targetUserId: body.userId,
      action: 'ban',
      details: reason,
      now,
    })
    await ctx.notifyChat(chatId, { type: 'chat.refresh', chatId })
    hub.push([body.userId], { type: 'chat.refresh', chatId })
    return c.json({ ok: true, until, reason }, 201)
  })

  app.delete('/api/chats/:id/bans/:userId', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('id')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    if (!memberCan(membership, 'ban') && membership.role !== 'owner')
      return c.json({ error: 'You cannot remove bans.' }, 403)
    await db.run('DELETE FROM chat_bans WHERE chat_id = $1 AND user_id = $2', [
      chatId,
      c.req.param('userId'),
    ])
    await logModeration(core, {
      chatId,
      actorId: session.user.id,
      targetUserId: c.req.param('userId'),
      action: 'unban',
    })
    return c.json({ ok: true })
  })

  app.get('/api/chats/:id/moderation-log', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('id')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    if (!memberCan(membership, 'ban') && membership.role !== 'owner')
      return c.json({ error: 'You cannot see the moderation log.' }, 403)
    const rows = await db.query<{
      id: string
      actor_id: string
      target_user_id: string | null
      action: string
      details: string | null
      created_at: number
      actor_name: string | null
      target_name: string | null
    }>(
      `SELECT ml.id, ml.actor_id, ml.target_user_id, ml.action, ml.details, ml.created_at,
              COALESCE(ua.display_name, ua.email) AS actor_name, ut.display_name AS target_name
       FROM moderation_log ml
       LEFT JOIN users ua ON ua.id = ml.actor_id
       LEFT JOIN users ut ON ut.id = ml.target_user_id
       WHERE ml.chat_id = $1 ORDER BY ml.created_at DESC LIMIT 100`,
      [chatId],
    )
    return c.json({
      entries: rows.map((row) => ({
        id: row.id,
        actorId: row.actor_id,
        actorName: row.actor_name ?? 'User',
        targetUserId: row.target_user_id,
        targetName: row.target_name,
        action: row.action,
        details: row.details,
        createdAt: row.created_at,
      })),
    })
  })

  /* ------------------------------------------------ Chat settings */
  app.get('/api/chats/:id/settings', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('id')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    const chat = membership.chat
    const canManage =
      membership.role === 'owner' || memberCan(membership, 'manage_settings')
    return c.json({
      chatId,
      canManage,
      visibility: chat.visibility,
      username: chat.username,
      description: chat.description,
      rules: chat.rules,
      slowModeSeconds: chat.slow_mode_seconds,
      joinApproval: chat.join_approval,
      isForum: chat.is_forum,
      discussionChatId: chat.discussion_chat_id,
      welcomeMessage: canManage ? chat.welcome_message : null,
      autoDeleteSeconds: chat.auto_delete_seconds,
      allowedReactions: parseAllowedReactions(chat.allowed_reactions),
      defaultPermissions:
        parseDefaultPermissions(chat.default_permissions) ??
        DEFAULT_MEMBER_PERMISSIONS,
    })
  })

  app.patch('/api/chats/:id/settings', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('id')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    if (membership.chat.kind !== 'group' && membership.chat.kind !== 'channel')
      return c.json({ error: 'These settings exist only for groups and channels.' }, 400)
    if (
      membership.role !== 'owner' &&
      !memberCan(membership, 'manage_settings')
    )
      return c.json({ error: 'You cannot change chat settings.' }, 403)
    const body = parseBody(await c.req.json().catch(() => null))
    const allowed = [
      'description',
      'rules',
      'slowModeSeconds',
      'joinApproval',
      'isForum',
      'discussionChatId',
      'welcomeMessage',
      'autoDeleteSeconds',
      'username',
      'visibility',
      'allowedReactions',
      'defaultPermissions',
    ]
    if (!body || !onlyKeys(body, allowed))
      return c.json({ error: 'Send the chat settings.' }, 400)
    const fields: Parameters<typeof updateChatRow>[2] = {}
    if (body.description !== undefined) {
      const value = cleanOptionalText(body.description, 1000)
      if (value === undefined)
        return c.json({ error: 'Keep the description under 1000 characters.' }, 400)
      fields.description = value
    }
    if (body.rules !== undefined) {
      const value = cleanOptionalText(body.rules, 4000)
      if (value === undefined)
        return c.json({ error: 'Keep the rules under 4000 characters.' }, 400)
      fields.rules = value
    }
    if (body.slowModeSeconds !== undefined) {
      const value = readInt(body.slowModeSeconds, 0, 86_400)
      if (value === null)
        return c.json({ error: 'Send slow mode between 0 and 86400 seconds.' }, 400)
      fields.slow_mode_seconds = value
    }
    if (body.joinApproval !== undefined) {
      const value = readBool(body.joinApproval)
      if (value === null)
        return c.json({ error: 'joinApproval must be true or false.' }, 400)
      fields.join_approval = value
    }
    if (body.isForum !== undefined) {
      if (membership.chat.kind !== 'group')
        return c.json({ error: 'Only groups can have topics.' }, 400)
      const value = readBool(body.isForum)
      if (value === null) return c.json({ error: 'isForum must be true or false.' }, 400)
      fields.is_forum = value
    }
    if (body.discussionChatId !== undefined) {
      if (membership.chat.kind !== 'channel')
        return c.json({ error: 'Only channels can have a discussion group.' }, 400)
      if (body.discussionChatId === null) fields.discussion_chat_id = null
      else if (!isId(body.discussionChatId))
        return c.json({ error: 'Send a valid discussion group.' }, 400)
      else {
        const target = await getChatRow(db, body.discussionChatId)
        if (!target || target.kind !== 'group')
          return c.json({ error: 'The discussion chat must be a group.' }, 400)
        if (!(await getMembership(db, target.id, session.user.id)))
          return c.json({ error: 'Join the discussion group first.' }, 403)
        fields.discussion_chat_id = target.id
      }
    }
    if (body.welcomeMessage !== undefined) {
      const value = cleanOptionalText(body.welcomeMessage, 500)
      if (value === undefined)
        return c.json({ error: 'Keep the welcome message under 500 characters.' }, 400)
      fields.welcome_message = value
    }
    if (body.autoDeleteSeconds !== undefined) {
      const value = readInt(body.autoDeleteSeconds, 0, 31 * 24 * 60 * 60)
      if (value === null)
        return c.json({ error: 'Send an auto-delete time or 0 to turn it off.' }, 400)
      fields.auto_delete_seconds = value
    }
    if (body.visibility !== undefined) {
      if (body.visibility !== 'private' && body.visibility !== 'public')
        return c.json({ error: 'Choose private or public.' }, 400)
      fields.visibility = body.visibility
    }
    if (body.username !== undefined) {
      if (body.username === null || body.username === '') fields.username = null
      else {
        const username =
          typeof body.username === 'string'
            ? body.username.trim().replace(/^@/, '').toLowerCase()
            : ''
        if (!USERNAME_PATTERN.test(username))
          return c.json(
            { error: 'Use 4 to 32 characters. Start with a letter. Use letters, numbers and _.' },
            400,
          )
        fields.username = username
      }
    }
    if (body.allowedReactions !== undefined) {
      if (body.allowedReactions === null) {
        fields.allowed_reactions = null
      } else if (Array.isArray(body.allowedReactions)) {
        if (body.allowedReactions.length > 50)
          return c.json({ error: 'Choose up to 50 allowed reactions.' }, 400)
        const list: string[] = []
        for (const item of body.allowedReactions) {
          if (typeof item !== 'string')
            return c.json({ error: 'Send valid reaction values.' }, 400)
          const clean = item.trim()
          if (!clean || clean.length > 64)
            return c.json({ error: 'Send valid reaction values.' }, 400)
          if (!list.includes(clean)) list.push(clean)
        }
        fields.allowed_reactions = JSON.stringify(list)
      } else {
        return c.json({ error: 'Send a list of reactions or null.' }, 400)
      }
    }
    if (body.defaultPermissions !== undefined) {
      if (membership.chat.kind !== 'group')
        return c.json({ error: 'Default member permissions exist only for groups.' }, 400)
      if (body.defaultPermissions === null) {
        fields.default_permissions = null
      } else if (
        body.defaultPermissions &&
        typeof body.defaultPermissions === 'object' &&
        !Array.isArray(body.defaultPermissions)
      ) {
        const raw = body.defaultPermissions as Record<string, unknown>
        if (
          !onlyKeys(raw, [
            'canSendMessages',
            'canSendMedia',
            'canSendPolls',
            'canAddMembers',
          ])
        )
          return c.json({ error: 'Send valid default permissions.' }, 400)
        const current =
          parseDefaultPermissions(membership.chat.default_permissions) ??
          DEFAULT_MEMBER_PERMISSIONS
        const next = { ...current }
        for (const key of [
          'canSendMessages',
          'canSendMedia',
          'canSendPolls',
          'canAddMembers',
        ] as const) {
          if (raw[key] !== undefined) {
            if (typeof raw[key] !== 'boolean')
              return c.json({ error: `${key} must be true or false.` }, 400)
            next[key] = raw[key] as boolean
          }
        }
        fields.default_permissions = JSON.stringify(next)
      } else {
        return c.json({ error: 'Send valid default permissions.' }, 400)
      }
    }
    if (Object.keys(fields).length === 0)
      return c.json({ error: 'Send something to change.' }, 400)
    try {
      await updateChatRow(db, chatId, fields, Date.now())
    } catch (error) {
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        String((error as { code?: unknown }).code) === '23505'
      )
        return c.json({ error: 'This username is taken.' }, 409)
      throw error
    }
    await ctx.notifyChat(chatId, { type: 'chat.refresh', chatId })
    return c.json({ ok: true })
  })

  /* ------------------------------------------------ Topics (forums) */
  app.get('/api/chats/:id/topics', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('id')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    const rows = await db.query<{
      id: string
      name: string
      icon_color: string | null
      closed: boolean
      pinned: boolean
      created_by: string
      created_at: number
      updated_at: number
      message_count: number
      last_message_at: number | null
    }>(
      `SELECT t.id, t.name, t.icon_color, t.closed, t.pinned, t.created_by, t.created_at, t.updated_at,
        (SELECT COUNT(*) FROM messages m WHERE m.topic_id = t.id AND m.deleted_at IS NULL) AS message_count,
        (SELECT MAX(m.created_at) FROM messages m WHERE m.topic_id = t.id AND m.deleted_at IS NULL) AS last_message_at
       FROM chat_topics t WHERE t.chat_id = $1
       ORDER BY t.pinned DESC, t.updated_at DESC LIMIT 100`,
      [chatId],
    )
    return c.json({
      topics: rows.map((row) => ({
        id: row.id,
        name: row.name,
        iconColor: row.icon_color,
        closed: Boolean(row.closed),
        pinned: Boolean(row.pinned),
        createdBy: row.created_by,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        messageCount: Number(row.message_count),
        lastMessageAt: row.last_message_at,
      })),
    })
  })

  app.post('/api/chats/:id/topics', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('id')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    if (membership.chat.kind !== 'group' || !membership.chat.is_forum)
      return c.json({ error: 'This group does not use topics.' }, 400)
    if (!memberCan(membership, 'manage_topics') && membership.role !== 'owner')
      return c.json({ error: 'You cannot create topics.' }, 403)
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['name', 'iconColor']))
      return c.json({ error: 'Send a topic name.' }, 400)
    const name = cleanText(body.name, 1, 60)
    if (!name) return c.json({ error: 'Use 1 to 60 characters for the topic name.' }, 400)
    let iconColor: string | null = null
    if (body.iconColor !== undefined && body.iconColor !== null) {
      const value = cleanOptionalText(body.iconColor, 16)
      if (value === undefined) return c.json({ error: 'Send a short icon color.' }, 400)
      iconColor = value
    }
    const id = crypto.randomUUID()
    const now = Date.now()
    await db.run(
      `INSERT INTO chat_topics (id, chat_id, name, icon_color, created_by, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $6)`,
      [id, chatId, name, iconColor, session.user.id, now],
    )
    await ctx.notifyChat(chatId, { type: 'topic.updated', chatId, topicId: id })
    return c.json(
      {
        topic: {
          id,
          name,
          iconColor,
          closed: false,
          pinned: false,
          createdBy: session.user.id,
          createdAt: now,
          updatedAt: now,
        },
      },
      201,
    )
  })

  app.patch('/api/chats/:id/topics/:topicId', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('id')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    if (!memberCan(membership, 'manage_topics') && membership.role !== 'owner')
      return c.json({ error: 'You cannot change topics.' }, 403)
    const topic = await db.one<{
      id: string
      name: string
      icon_color: string | null
      closed: boolean
      pinned: boolean
    }>(
      'SELECT id, name, icon_color, closed, pinned FROM chat_topics WHERE id = $1 AND chat_id = $2',
      [c.req.param('topicId'), chatId],
    )
    if (!topic) return c.json({ error: 'Topic not found.' }, 404)
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['name', 'iconColor', 'closed', 'pinned']))
      return c.json({ error: 'Send the topic changes.' }, 400)
    let name = topic.name
    let iconColor = topic.icon_color
    let closed = Boolean(topic.closed)
    let pinned = Boolean(topic.pinned)
    if (body.name !== undefined) {
      const value = cleanText(body.name, 1, 60)
      if (!value) return c.json({ error: 'Use 1 to 60 characters for the topic name.' }, 400)
      name = value
    }
    if (body.iconColor !== undefined) {
      const value = cleanOptionalText(body.iconColor, 16)
      if (value === undefined) return c.json({ error: 'Send a short icon color.' }, 400)
      iconColor = value
    }
    if (body.closed !== undefined) {
      const value = readBool(body.closed)
      if (value === null) return c.json({ error: 'closed must be true or false.' }, 400)
      closed = value
    }
    if (body.pinned !== undefined) {
      const value = readBool(body.pinned)
      if (value === null) return c.json({ error: 'pinned must be true or false.' }, 400)
      pinned = value
    }
    const now = Date.now()
    await db.run(
      `UPDATE chat_topics SET name = $1, icon_color = $2, closed = $3, pinned = $4, updated_at = $5
       WHERE id = $6`,
      [name, iconColor, closed, pinned, now, topic.id],
    )
    await ctx.notifyChat(chatId, { type: 'topic.updated', chatId, topicId: topic.id })
    return c.json({
      topic: {
        id: topic.id,
        name,
        iconColor,
        closed,
        pinned,
        updatedAt: now,
      },
    })
  })

  app.delete('/api/chats/:id/topics/:topicId', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('id')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    if (!memberCan(membership, 'manage_topics') && membership.role !== 'owner')
      return c.json({ error: 'You cannot delete topics.' }, 403)
    const changed = await db.run(
      'DELETE FROM chat_topics WHERE id = $1 AND chat_id = $2',
      [c.req.param('topicId'), chatId],
    )
    if (changed === 0) return c.json({ error: 'Topic not found.' }, 404)
    await ctx.notifyChat(chatId, { type: 'topic.updated', chatId })
    return c.json({ ok: true })
  })

  /* ------------------------------------------------ Polls */
  app.post('/api/chats/:id/polls', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('id')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    if (membership.chat.kind === FCHAT_KIND)
      return c.json({ error: 'FChat is a read-only chat.' }, 403)
    if (!canPostMessage(membership))
      return c.json({ error: 'You cannot post in this chat.' }, 403)
    if (membership.chat.kind === 'group' && membership.role === 'member') {
      const perms =
        parseDefaultPermissions(membership.chat.default_permissions) ??
        DEFAULT_MEMBER_PERMISSIONS
      if (!perms.canSendPolls)
        return c.json({ error: 'Members cannot create polls in this group.' }, 403)
    }
    const body = parseBody(await c.req.json().catch(() => null))
    const allowed = [
      'question',
      'options',
      'anonymous',
      'quiz',
      'multipleChoice',
      'correctOptionIndex',
      'closesInSeconds',
    ]
    if (!body || !onlyKeys(body, allowed))
      return c.json({ error: 'Send the poll.' }, 400)
    const question = cleanText(body.question, 1, 300)
    if (!question)
      return c.json({ error: 'Use 1 to 300 characters for the question.' }, 400)
    if (!Array.isArray(body.options) || body.options.length < 2 || body.options.length > 10)
      return c.json({ error: 'Send 2 to 10 poll options.' }, 400)
    const options: string[] = []
    for (const option of body.options) {
      const text = cleanText(option, 1, 100)
      if (!text) return c.json({ error: 'Each option needs 1 to 100 characters.' }, 400)
      options.push(text)
    }
    const anonymous = body.anonymous === undefined ? true : readBool(body.anonymous)
    const quiz = body.quiz === undefined ? false : readBool(body.quiz)
    const multipleChoice =
      body.multipleChoice === undefined ? false : readBool(body.multipleChoice)
    if (anonymous === null || quiz === null || multipleChoice === null)
      return c.json({ error: 'Send valid poll flags.' }, 400)
    if (quiz && multipleChoice)
      return c.json({ error: 'A quiz poll has one correct option.' }, 400)
    let correctIndex: number | null = null
    if (quiz) {
      const index = readInt(body.correctOptionIndex, 0, options.length - 1)
      if (index === null)
        return c.json({ error: 'Choose the correct option for the quiz.' }, 400)
      correctIndex = index
    } else if (body.correctOptionIndex !== undefined && body.correctOptionIndex !== null) {
      return c.json({ error: 'Non-quiz polls have no correct option.' }, 400)
    }
    let closesAt: number | null = null
    if (body.closesInSeconds !== undefined && body.closesInSeconds !== null) {
      const seconds = readInt(body.closesInSeconds, 5, 30 * 24 * 60 * 60)
      if (seconds === null) return c.json({ error: 'Send a valid poll time.' }, 400)
      closesAt = Date.now() + seconds * 1000
    }
    const check = await checkChatModeration(core, membership, session.user.id, question)
    if (check.blocked)
      return c.json({ error: check.error, code: check.code }, 403)
    const now = Date.now()
    const pollId = crypto.randomUUID()
    await db.run(
      `INSERT INTO polls (id, chat_id, creator_id, question, anonymous, quiz, multiple_choice, closes_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [pollId, chatId, session.user.id, question, anonymous, quiz, multipleChoice, closesAt, now],
    )
    for (let i = 0; i < options.length; i++) {
      await db.run(
        'INSERT INTO poll_options (id, poll_id, text, position, is_correct) VALUES ($1, $2, $3, $4, $5)',
        [crypto.randomUUID(), pollId, options[i], i, correctIndex === i],
      )
    }
    const row = await sendMessage(
      core,
      membership.chat,
      session.user.id,
      {
        body: question,
        kind: 'poll',
        mediaId: null,
        replyToId: null,
        clientId: null,
        forwardedFromId: null,
        pollId,
      },
      now,
    )
    await touchLastSent(core, chatId, session.user.id, now)
    const message = await afterNewMessage(core, hub, {
      chat: membership.chat,
      row,
      senderName: session.user.displayName ?? 'User',
      now,
    })
    return c.json({ message }, 201)
  })

  async function pollFor(pollId: string) {
    return db.one<{
      id: string
      chat_id: string
      message_id: string | null
      creator_id: string
      question: string
      anonymous: boolean
      quiz: boolean
      multiple_choice: boolean
      closed: boolean
      closes_at: number | null
    }>(
      'SELECT id, chat_id, message_id, creator_id, question, anonymous, quiz, multiple_choice, closed, closes_at FROM polls WHERE id = $1',
      [pollId],
    )
  }

  app.post('/api/polls/:id/vote', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const poll = await pollFor(c.req.param('id'))
    if (!poll) return c.json({ error: 'Poll not found.' }, 404)
    const membership = await getMembership(db, poll.chat_id, session.user.id)
    if (!membership) return c.json({ error: 'Poll not found.' }, 404)
    if (poll.closed || (poll.closes_at !== null && poll.closes_at <= Date.now()))
      return c.json({ error: 'This poll is closed.' }, 400)
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['optionIds']))
      return c.json({ error: 'Choose an option.' }, 400)
    const ids = readIdList(body.optionIds, 10)
    if (!ids || ids.length === 0)
      return c.json({ error: 'Choose an option.' }, 400)
    if (!poll.multiple_choice && ids.length !== 1)
      return c.json({ error: 'Choose one option.' }, 400)
    const options = await db.query<{ id: string }>(
      'SELECT id FROM poll_options WHERE poll_id = $1',
      [poll.id],
    )
    const valid = new Set(options.map((row) => row.id))
    if (ids.some((id) => !valid.has(id)))
      return c.json({ error: 'Choose a valid option.' }, 400)
    const existing = await db.query<{ option_id: string }>(
      'SELECT option_id FROM poll_votes WHERE poll_id = $1 AND user_id = $2',
      [poll.id, session.user.id],
    )
    if (poll.quiz && existing.length > 0)
      return c.json({ error: 'You already voted in this quiz.' }, 409)
    if (!poll.multiple_choice || poll.quiz) {
      await db.run('DELETE FROM poll_votes WHERE poll_id = $1 AND user_id = $2', [
        poll.id,
        session.user.id,
      ])
    }
    const now = Date.now()
    for (const optionId of ids) {
      await db.run(
        `INSERT INTO poll_votes (poll_id, option_id, user_id, created_at)
         VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
        [poll.id, optionId, session.user.id, now],
      )
    }
    const message = poll.message_id
      ? await getHydratedMessage(core, session.user.id, poll.message_id, now)
      : null
    if (message) {
      const members = await listChatMemberIds(db, poll.chat_id)
      hub.push(members, {
        type: 'poll.updated',
        chatId: poll.chat_id,
        messageId: poll.message_id,
        message,
      })
    }
    return c.json({ message })
  })

  app.post('/api/polls/:id/close', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const poll = await pollFor(c.req.param('id'))
    if (!poll) return c.json({ error: 'Poll not found.' }, 404)
    const membership = await getMembership(db, poll.chat_id, session.user.id)
    if (!membership) return c.json({ error: 'Poll not found.' }, 404)
    if (
      poll.creator_id !== session.user.id &&
      membership.role !== 'owner' &&
      !memberCan(membership, 'delete')
    )
      return c.json({ error: 'You cannot close this poll.' }, 403)
    await db.run('UPDATE polls SET closed = TRUE WHERE id = $1', [poll.id])
    const now = Date.now()
    const message = poll.message_id
      ? await getHydratedMessage(core, session.user.id, poll.message_id, now)
      : null
    if (message) {
      const members = await listChatMemberIds(db, poll.chat_id)
      hub.push(members, {
        type: 'poll.updated',
        chatId: poll.chat_id,
        messageId: poll.message_id,
        message,
      })
    }
    return c.json({ ok: true, message })
  })

  app.get('/api/polls/:id', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const poll = await pollFor(c.req.param('id'))
    if (!poll) return c.json({ error: 'Poll not found.' }, 404)
    const membership = await getMembership(db, poll.chat_id, session.user.id)
    if (!membership) return c.json({ error: 'Poll not found.' }, 404)
    const { loadPolls } = await import('../polls')
    const map = await loadPolls(core, [poll.id], session.user.id)
    return c.json({ poll: map.get(poll.id) ?? null })
  })

  /* ------------------------------------------------ Channel comments */
  app.get('/api/messages/:id/comments', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const row = await getMessageRow(db, c.req.param('id'))
    if (!row) return c.json({ error: 'Message not found.' }, 404)
    const membership = await getMembership(db, row.chat_id, session.user.id)
    if (!membership || membership.chat.kind !== 'channel')
      return c.json({ error: 'Message not found.' }, 404)
    if (!row.discussion_message_id) return c.json({ comments: [], discussionChatId: null })
    const mirror = await getMessageRow(db, row.discussion_message_id)
    if (!mirror) return c.json({ comments: [], discussionChatId: null })
    const discussion = await getChatRow(db, mirror.chat_id)
    if (!discussion) return c.json({ comments: [], discussionChatId: null })
    const joined = Boolean(await getMembership(db, discussion.id, session.user.id))
    if (!joined)
      return c.json({
        comments: [],
        discussionChatId: discussion.id,
        discussionName: discussion.name,
        joined: false,
      })
    const commentRows = await db.query<{ id: string }>(
      `SELECT id FROM messages WHERE chat_id = $1 AND reply_to_id = $2 AND deleted_at IS NULL
       ORDER BY seq ASC LIMIT 100`,
      [discussion.id, mirror.id],
    )
    const { getHydratedMessage: hydrate } = await import('../chats')
    const comments = []
    for (const item of commentRows) {
      const comment = await hydrate(core, session.user.id, item.id)
      if (comment) comments.push(comment)
    }
    return c.json({
      comments,
      discussionChatId: discussion.id,
      discussionName: discussion.name,
      joined: true,
      mirrorMessageId: mirror.id,
    })
  })

  app.post('/api/messages/:id/comments', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const row = await getMessageRow(db, c.req.param('id'))
    if (!row) return c.json({ error: 'Message not found.' }, 404)
    const membership = await getMembership(db, row.chat_id, session.user.id)
    if (!membership || membership.chat.kind !== 'channel')
      return c.json({ error: 'Message not found.' }, 404)
    if (!row.discussion_message_id)
      return c.json({ error: 'This channel has no discussion group.' }, 400)
    const mirror = await getMessageRow(db, row.discussion_message_id)
    if (!mirror) return c.json({ error: 'This post has no comment thread.' }, 404)
    const discussionMembership = await getMembership(db, mirror.chat_id, session.user.id)
    if (!discussionMembership)
      return c.json({ error: 'Join the discussion group to comment.' }, 403)
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['body']))
      return c.json({ error: 'Send a comment.' }, 400)
    const text = cleanText(body.body, 1, 2000)
    if (!text) return c.json({ error: 'Send a comment.' }, 400)
    const check = await checkChatModeration(core, discussionMembership, session.user.id, text)
    if (check.blocked)
      return c.json({ error: check.error, code: check.code }, 403)
    const now = Date.now()
    const commentRow = await sendMessage(
      core,
      discussionMembership.chat,
      session.user.id,
      {
        body: text,
        kind: 'text',
        mediaId: null,
        replyToId: mirror.id,
        clientId: null,
        forwardedFromId: null,
      },
      now,
    )
    await touchLastSent(core, mirror.chat_id, session.user.id, now)
    const message = await afterNewMessage(core, hub, {
      chat: discussionMembership.chat,
      row: commentRow,
      senderName: session.user.displayName ?? 'User',
      now,
    })
    return c.json({ message }, 201)
  })

  /* ------------------------------------------------ Chat statistics */
  app.get('/api/chats/:id/stats', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('id')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    if (membership.role !== 'owner' && !memberCan(membership, 'manage_settings'))
      return c.json({ error: 'Only chat admins can see statistics.' }, 403)
    const now = Date.now()
    const day = 24 * 60 * 60 * 1000
    const counts = await db.one<{
      members: number
      messages: number
      messages_today: number
      messages_week: number
      joined_week: number
      banned: number
    }>(
      `SELECT
        (SELECT COUNT(*) FROM chat_members WHERE chat_id = $1) AS members,
        (SELECT COUNT(*) FROM messages WHERE chat_id = $1 AND deleted_at IS NULL) AS messages,
        (SELECT COUNT(*) FROM messages WHERE chat_id = $1 AND deleted_at IS NULL AND created_at > $2) AS messages_today,
        (SELECT COUNT(*) FROM messages WHERE chat_id = $1 AND deleted_at IS NULL AND created_at > $3) AS messages_week,
        (SELECT COUNT(*) FROM chat_members WHERE chat_id = $1 AND joined_at > $3) AS joined_week,
        (SELECT COUNT(*) FROM chat_bans WHERE chat_id = $1) AS banned`,
      [chatId, now - day, now - 7 * day],
    )
    const active = await db.one<{ count: number }>(
      `SELECT COUNT(DISTINCT sender_id) AS count FROM messages
       WHERE chat_id = $1 AND deleted_at IS NULL AND created_at > $2`,
      [chatId, now - 7 * day],
    )
    const top = await db.query<{ sender_id: string; name: string | null; count: number }>(
      `SELECT m.sender_id, COALESCE(u.display_name, b.name, u.email) AS name, COUNT(*) AS count
       FROM messages m
       LEFT JOIN users u ON u.id = m.sender_id
       LEFT JOIN bots b ON b.id = m.sender_id
       WHERE m.chat_id = $1 AND m.deleted_at IS NULL AND m.created_at > $2
       GROUP BY m.sender_id, u.display_name, b.name, u.email
       ORDER BY count DESC LIMIT 10`,
      [chatId, now - 30 * day],
    )
    return c.json({
      chatId,
      kind: membership.chat.kind,
      createdAt: membership.chat.created_at,
      memberCount: Number(counts?.members ?? 0),
      messageCount: Number(counts?.messages ?? 0),
      messagesToday: Number(counts?.messages_today ?? 0),
      messagesWeek: Number(counts?.messages_week ?? 0),
      joinedWeek: Number(counts?.joined_week ?? 0),
      activeMembers7d: Number(active?.count ?? 0),
      bannedCount: Number(counts?.banned ?? 0),
      topPosters: top.map((row) => ({
        userId: row.sender_id,
        displayName: row.name ?? 'User',
        count: Number(row.count),
      })),
    })
  })

  /* ------------------------------------------------ Keyword filters */
  app.get('/api/chats/:id/filters', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('id')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    if (membership.role !== 'owner' && !memberCan(membership, 'manage_settings'))
      return c.json({ error: 'Only chat admins can see filters.' }, 403)
    const rows = await db.query<{ id: string; keyword: string; action: string; created_at: number }>(
      'SELECT id, keyword, action, created_at FROM chat_filters WHERE chat_id = $1 ORDER BY created_at DESC',
      [chatId],
    )
    return c.json({
      filters: rows.map((row) => ({
        id: row.id,
        keyword: row.keyword,
        action: row.action,
        createdAt: row.created_at,
      })),
    })
  })

  app.post('/api/chats/:id/filters', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('id')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    if (membership.chat.kind !== 'group')
      return c.json({ error: 'Filters exist only in groups.' }, 400)
    if (membership.role !== 'owner' && !memberCan(membership, 'manage_settings'))
      return c.json({ error: 'Only chat admins can add filters.' }, 403)
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['keyword', 'action']))
      return c.json({ error: 'Send a keyword and action.' }, 400)
    const keyword = cleanText(body.keyword, 1, 100)
    if (!keyword) return c.json({ error: 'Use 1 to 100 characters for the keyword.' }, 400)
    if (!['delete', 'flag', 'mute', 'ban'].includes(body.action as string))
      return c.json({ error: 'Choose action delete, flag, mute or ban.' }, 400)
    const count = await db.one<{ count: number }>(
      'SELECT COUNT(*) AS count FROM chat_filters WHERE chat_id = $1',
      [chatId],
    )
    if (Number(count?.count ?? 0) >= 100)
      return c.json({ error: 'You can add up to 100 filters.' }, 400)
    const id = crypto.randomUUID()
    const now = Date.now()
    await db.run(
      'INSERT INTO chat_filters (id, chat_id, keyword, action, created_by, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
      [id, chatId, keyword, body.action, session.user.id, now],
    )
    return c.json({ filter: { id, keyword, action: body.action, createdAt: now } }, 201)
  })

  app.delete('/api/chats/:id/filters/:filterId', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('id')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    if (membership.role !== 'owner' && !memberCan(membership, 'manage_settings'))
      return c.json({ error: 'Only chat admins can remove filters.' }, 403)
    await db.run('DELETE FROM chat_filters WHERE id = $1 AND chat_id = $2', [
      c.req.param('filterId'),
      chatId,
    ])
    return c.json({ ok: true })
  })

  void parsePermissions
  void ALL_PERMISSIONS
  void ALL_PERMISSIONS
  void logModeration
  void createGroupOrChannel
  void isBlockedBetween
  void deleteMessageById
  void setMessagePinned
  void readIdList
}

export type { ChatPermission }
