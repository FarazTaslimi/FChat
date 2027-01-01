import type { Hono } from 'hono'
import {
  canPostMessage,
  deleteMessageById,
  FCHAT_KIND,
  findMessageByClientId,
  getChatRow,
  getHydratedMessage,
  getMembership,
  getMessageRow,
  listChatMemberIds,
  MESSAGE_COLUMNS,
  MESSAGE_MAX_LENGTH,
  MESSAGE_MEDIA_KINDS,
  sendMessage,
  type ChatRow,
  type MessageRow,
} from '../chats'
import type { MessageKind } from '../config'
import { getMediaRow, getMediaRows, isMediaGone, mediaUrl, verifyMediaUploaded } from '../media'
import { fetchLinkPreview, validatePreviewUrl } from '../message-hooks'
import type { FeatureContext } from '../feature-context'
import {
  cleanOptionalText,
  cleanText,
  isId,
  onlyKeys,
  parseBody,
  readBool,
  readIdList,
  readInt,
  readTimestamp,
} from '../http'

const CLIENT_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/

function readBodyAndCaption(value: unknown, kind: MessageKind): string | null {
  if (typeof value !== 'string') return null
  const text = value.replace(/\r\n/g, '\n').trim()
  if (CONTROL_CHARS.test(text)) return null
  if (kind === 'text') {
    if (text.length < 1 || text.length > MESSAGE_MAX_LENGTH) return null
  } else if (text.length > MESSAGE_MAX_LENGTH) {
    return null
  }
  return text
}

export function registerMessageFeatures(ctx: FeatureContext): void {
  const { app, core, hub } = ctx
  const { db } = core

  /* ------------------------------------------------ Edit history */
  app.get('/api/messages/:id/edits', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const row = await getMessageRow(db, c.req.param('id'))
    if (!row) return c.json({ error: 'Message not found.' }, 404)
    const membership = await getMembership(db, row.chat_id, session.user.id)
    if (!membership) return c.json({ error: 'Message not found.' }, 404)
    if (membership.chat.kind === FCHAT_KIND)
      return c.json({ error: 'FChat messages have no edit history.' }, 403)
    const edits = await db.query<{ body: string; edited_at: number }>(
      'SELECT body, edited_at FROM message_edits WHERE message_id = $1 ORDER BY edited_at ASC',
      [row.id],
    )
    return c.json({
      messageId: row.id,
      current: { body: row.body, editedAt: row.edited_at ?? null },
      edits: edits.map((edit) => ({ body: edit.body, editedAt: edit.edited_at })),
    })
  })

  /* ------------------------------------------------ Bulk actions */
  app.post('/api/messages/bulk-delete', async (c) => {
    const blocked = ctx.limited(c, `bulk:${ctx.clientIp(c)}`, 60, 60_000)
    if (blocked) return blocked
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['messageIds', 'scope']))
      return c.json({ error: 'Send the message ids.' }, 400)
    const ids = readIdList(body.messageIds, 100)
    if (!ids || ids.length === 0)
      return c.json({ error: 'Choose 1 to 100 messages.' }, 400)
    const scope = body.scope === 'me' ? 'me' : 'all'
    if (body.scope !== undefined && body.scope !== 'me' && body.scope !== 'all')
      return c.json({ error: 'Choose scope me or all.' }, 400)
    let deleted = 0
    const changedChats = new Set<string>()
    for (const id of ids) {
      const row = await getMessageRow(db, id)
      if (!row || row.deleted_at !== null) continue
      const membership = await getMembership(db, row.chat_id, session.user.id)
      if (!membership || membership.chat.kind === FCHAT_KIND) continue
      if (scope === 'me') {
        await db.run(
          `INSERT INTO message_hides (message_id, user_id, hidden_at)
           VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
          [row.id, session.user.id, Date.now()],
        )
        deleted += 1
        changedChats.add(row.chat_id)
        continue
      }
      const allowed =
        row.sender_id === session.user.id ||
        membership.role === 'owner' ||
        (membership.role === 'admin' &&
          (membership.permissions.length === 0 ||
            membership.permissions.includes('delete')))
      if (!allowed) continue
      const { deleteMessageById } = await import('../chats')
      await deleteMessageById(core, row.id, row.chat_id, Date.now())
      deleted += 1
      changedChats.add(row.chat_id)
      await ctx.notifyChat(row.chat_id, {
        type: 'message.deleted',
        chatId: row.chat_id,
        messageId: row.id,
      })
    }
    for (const chatId of changedChats) {
      await ctx.notifyChat(chatId, { type: 'chat.refresh', chatId })
    }
    return c.json({ ok: true, deleted })
  })

  app.post('/api/messages/bulk-forward', async (c) => {
    const blocked = ctx.limited(c, `bulk-forward:${ctx.clientIp(c)}`, 30, 60_000)
    if (blocked) return blocked
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['messageIds', 'toChatIds']))
      return c.json({ error: 'Send message ids and chat ids.' }, 400)
    const ids = readIdList(body.messageIds, 50)
    const toChatIds = readIdList(body.toChatIds, 10)
    if (!ids || ids.length === 0)
      return c.json({ error: 'Choose 1 to 50 messages.' }, 400)
    if (!toChatIds || toChatIds.length === 0)
      return c.json({ error: 'Choose 1 to 10 chats.' }, 400)
    const now = Date.now()
    const targets: { chat: ChatRow; chatId: string }[] = []
    for (const targetId of toChatIds) {
      const membership = await getMembership(db, targetId, session.user.id)
      if (!membership) return c.json({ error: 'Chat not found.' }, 404)
      const chat = membership.chat
      if (chat.kind === FCHAT_KIND)
        return c.json({ error: 'You cannot forward to FChat.' }, 403)
      if (!canPostMessage(membership))
        return c.json({ error: 'You cannot post in this chat.' }, 403)
      targets.push({ chat, chatId: targetId })
    }
    const created: string[] = []
    let skipped = 0
    for (const id of ids) {
      const source = await getMessageRow(db, id)
      if (!source || source.deleted_at !== null) {
        skipped += 1
        continue
      }
      const sourceMembership = await getMembership(db, source.chat_id, session.user.id)
      if (
        !sourceMembership ||
        sourceMembership.chat.kind === FCHAT_KIND ||
        sourceMembership.chat.kind === 'secret'
      ) {
        skipped += 1
        continue
      }
      if (source.media_id) {
        const media = await getMediaRow(db, source.media_id)
        if (!media || isMediaGone(media, now)) {
          skipped += 1
          continue
        }
      }
      for (const target of targets) {
        const row = await sendMessage(
          core,
          target.chat,
          session.user.id,
          {
            body: source.body,
            kind: source.kind,
            mediaId: source.media_id,
            replyToId: null,
            clientId: null,
            forwardedFromId: source.forwarded_from_id ?? source.id,
          },
          now,
        )
        created.push(row.id)
        const { afterNewMessage } = await import('../message-hooks')
        await afterNewMessage(core, hub, {
          chat: target.chat,
          row,
          senderName: session.user.displayName ?? 'User',
          now,
        })
      }
    }
    const { getHydratedMessage } = await import('../chats')
    const messages = []
    for (const id of created) {
      const message = await getHydratedMessage(core, session.user.id, id, now)
      if (message) messages.push(message)
    }
    return c.json({ messages, skipped }, 201)
  })

  /* ------------------------------------------------ Drafts */
  app.get('/api/chats/:id/draft', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('id')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    const row = await db.one<{ body: string; reply_to_id: string | null; updated_at: number }>(
      'SELECT body, reply_to_id, updated_at FROM chat_drafts WHERE chat_id = $1 AND user_id = $2',
      [chatId, session.user.id],
    )
    return c.json({
      draft: row
        ? { body: row.body, replyToId: row.reply_to_id, updatedAt: row.updated_at }
        : null,
    })
  })

  app.put('/api/chats/:id/draft', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('id')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['body', 'replyToId']))
      return c.json({ error: 'Send a draft.' }, 400)
    if (body.body === null || body.body === '') {
      await db.run(
        'DELETE FROM chat_drafts WHERE chat_id = $1 AND user_id = $2',
        [chatId, session.user.id],
      )
      return c.json({ ok: true, draft: null })
    }
    const text = cleanText(body.body, 0, MESSAGE_MAX_LENGTH)
    if (text === null)
      return c.json(
        { error: `Use up to ${MESSAGE_MAX_LENGTH} characters for the draft.` },
        400,
      )
    let replyToId: string | null = null
    if (body.replyToId !== undefined && body.replyToId !== null) {
      if (!isId(body.replyToId))
        return c.json({ error: 'Send a valid reply target.' }, 400)
      const target = await getMessageRow(db, body.replyToId)
      if (!target || target.chat_id !== chatId)
        return c.json({ error: 'The replied message was not found.' }, 400)
      replyToId = target.id
    }
    const now = Date.now()
    await db.run(
      `INSERT INTO chat_drafts (chat_id, user_id, body, reply_to_id, updated_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (chat_id, user_id) DO UPDATE SET body = EXCLUDED.body,
         reply_to_id = EXCLUDED.reply_to_id, updated_at = EXCLUDED.updated_at`,
      [chatId, session.user.id, text, replyToId, now],
    )
    return c.json({ draft: { body: text, replyToId, updatedAt: now } })
  })

  app.delete('/api/chats/:id/draft', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('id')
    await db.run('DELETE FROM chat_drafts WHERE chat_id = $1 AND user_id = $2', [
      chatId,
      session.user.id,
    ])
    return c.json({ ok: true })
  })

  /* ------------------------------------------------ Scheduled messages */
  async function readScheduledInput(
    session: { user: { id: string } },
    chatId: string,
    raw: unknown,
    allowKeys: string[],
  ): Promise<
    | {
        ok: true
        input: {
          kind: MessageKind
          body: string
          mediaId: string | null
          replyToId: string | null
          clientId: string | null
          silent: boolean
          topicId: string | null
          scheduledFor: number
        }
      }
    | { ok: false; response: Response }
  > {
    const body = parseBody(raw)
    if (!body || !onlyKeys(body, allowKeys))
      return { ok: false, response: Response.json({ error: 'Send the message details.' }, { status: 400 }) }
    const kindRaw = body.kind === undefined ? 'text' : body.kind
    if (
      typeof kindRaw !== 'string' ||
      (kindRaw !== 'text' && !MESSAGE_MEDIA_KINDS.includes(kindRaw as MessageKind))
    )
      return { ok: false, response: Response.json({ error: 'Choose a valid message type.' }, { status: 400 }) }
    const kind = kindRaw as MessageKind
    const text = readBodyAndCaption(body.body, kind)
    if (text === null)
      return {
        ok: false,
        response: Response.json(
          { error: `Use 1 to ${MESSAGE_MAX_LENGTH} characters for the message.` },
          { status: 400 },
        ),
      }
    if (kind === 'text' && body.mediaId !== undefined && body.mediaId !== null)
      return { ok: false, response: Response.json({ error: 'A text message cannot have media.' }, { status: 400 }) }
    const scheduledFor = readTimestamp(body.scheduledFor)
    if (scheduledFor === null || scheduledFor < Date.now() - 60_000)
      return { ok: false, response: Response.json({ error: 'Send a future time for the message.' }, { status: 400 }) }
    if (scheduledFor > Date.now() + 365 * 24 * 60 * 60_000)
      return { ok: false, response: Response.json({ error: 'The scheduled time is too far away.' }, { status: 400 }) }
    let silent = false
    if (body.silent !== undefined) {
      const value = readBool(body.silent)
      if (value === null)
        return { ok: false, response: Response.json({ error: 'silent must be true or false.' }, { status: 400 }) }
      silent = value
    }
    let topicId: string | null = null
    if (body.topicId !== undefined && body.topicId !== null) {
      if (!isId(body.topicId))
        return { ok: false, response: Response.json({ error: 'Send a valid topic.' }, { status: 400 }) }
      const topic = await db.one<{ id: string; closed: boolean }>(
        'SELECT id, closed FROM chat_topics WHERE id = $1 AND chat_id = $2',
        [body.topicId, chatId],
      )
      if (!topic)
        return { ok: false, response: Response.json({ error: 'Topic not found.' }, { status: 400 }) }
      topicId = topic.id
    }
    let replyToId: string | null = null
    if (body.replyToId !== undefined && body.replyToId !== null) {
      if (!isId(body.replyToId))
        return { ok: false, response: Response.json({ error: 'Send a valid reply target.' }, { status: 400 }) }
      const target = await getMessageRow(db, body.replyToId)
      if (!target || target.chat_id !== chatId || target.deleted_at !== null)
        return { ok: false, response: Response.json({ error: 'The replied message was not found.' }, { status: 400 }) }
      replyToId = target.id
    }
    let clientId: string | null = null
    if (body.clientId !== undefined && body.clientId !== null) {
      if (typeof body.clientId !== 'string' || !CLIENT_ID_PATTERN.test(body.clientId))
        return { ok: false, response: Response.json({ error: 'Send a valid client id.' }, { status: 400 }) }
      clientId = body.clientId
    }
    let mediaId: string | null = null
    if (kind !== 'text') {
      if (typeof body.mediaId !== 'string' || !body.mediaId)
        return { ok: false, response: Response.json({ error: 'Upload the file first.' }, { status: 400 }) }
      const media = await getMediaRow(db, body.mediaId)
      if (!media || media.owner_id !== session.user.id)
        return { ok: false, response: Response.json({ error: 'File not found.' }, { status: 404 }) }
      if (media.kind !== kind)
        return { ok: false, response: Response.json({ error: 'This file does not match the message type.' }, { status: 400 }) }
      if (isMediaGone(media, Date.now()))
        return {
          ok: false,
          response: Response.json(
            { error: 'This file has expired. Upload it again.', code: 'media_expired' },
            { status: 400 },
          ),
        }
      if (!(await verifyMediaUploaded(core, media)))
        return { ok: false, response: Response.json({ error: 'Upload the file first.' }, { status: 400 }) }
      mediaId = media.id
    }
    return {
      ok: true,
      input: { kind, body: text, mediaId, replyToId, clientId, silent, topicId, scheduledFor },
    }
  }

  app.get('/api/chats/:id/scheduled', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('id')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    const rows = await db.query<{
      id: string
      chat_id: string
      kind: MessageKind
      body: string
      media_id: string | null
      reply_to_id: string | null
      silent: boolean
      scheduled_for: number
      created_at: number
      sent_at: number | null
      message_id: string | null
    }>(
      `SELECT id, chat_id, kind, body, media_id, reply_to_id, silent, scheduled_for,
              created_at, sent_at, message_id FROM scheduled_messages
       WHERE chat_id = $1 AND sender_id = $2 AND cancelled_at IS NULL
       ORDER BY scheduled_for ASC LIMIT 100`,
      [chatId, session.user.id],
    )
    return c.json({
      scheduled: rows.map((row) => ({
        id: row.id,
        chatId: row.chat_id,
        kind: row.kind,
        body: row.body,
        mediaId: row.media_id,
        replyToId: row.reply_to_id,
        silent: Boolean(row.silent),
        scheduledFor: row.scheduled_for,
        createdAt: row.created_at,
        sentAt: row.sent_at,
        messageId: row.message_id,
      })),
    })
  })

  app.post('/api/chats/:id/scheduled', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('id')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    if (membership.chat.kind === FCHAT_KIND)
      return c.json({ error: 'FChat is a read-only chat.' }, 403)
    if (!canPostMessage(membership))
      return c.json({ error: 'You cannot post in this chat.' }, 403)
    const read = await readScheduledInput(session, chatId, await c.req.json().catch(() => null), [
      'kind',
      'body',
      'mediaId',
      'replyToId',
      'clientId',
      'silent',
      'topicId',
      'scheduledFor',
    ])
    if (!read.ok) return read.response
    const input = read.input
    const now = Date.now()
    const id = crypto.randomUUID()
    await db.run(
      `INSERT INTO scheduled_messages (id, chat_id, sender_id, kind, body, media_id, reply_to_id, client_id, silent, topic_id, scheduled_for, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        id,
        chatId,
        session.user.id,
        input.kind,
        input.body,
        input.mediaId,
        input.replyToId,
        input.clientId,
        input.silent,
        input.topicId,
        input.scheduledFor,
        now,
      ],
    )
    return c.json(
      {
        scheduled: {
          id,
          chatId,
          kind: input.kind,
          body: input.body,
          mediaId: input.mediaId,
          replyToId: input.replyToId,
          silent: input.silent,
          scheduledFor: input.scheduledFor,
          createdAt: now,
          sentAt: null,
          messageId: null,
        },
      },
      201,
    )
  })

  app.patch('/api/scheduled/:id', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const row = await db.one<{
      id: string
      chat_id: string
      sender_id: string
      sent_at: number | null
      cancelled_at: number | null
      scheduled_for: number
      body: string
      kind: MessageKind
    }>(
      'SELECT id, chat_id, sender_id, sent_at, cancelled_at, scheduled_for, body, kind FROM scheduled_messages WHERE id = $1',
      [c.req.param('id')],
    )
    if (!row || row.sender_id !== session.user.id)
      return c.json({ error: 'Scheduled message not found.' }, 404)
    if (row.sent_at !== null || row.cancelled_at !== null)
      return c.json({ error: 'This message was already sent or cancelled.' }, 400)
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['body', 'scheduledFor']))
      return c.json({ error: 'Send a new time or text.' }, 400)
    let text = row.body
    if (body.body !== undefined) {
      const parsed = readBodyAndCaption(body.body, row.kind)
      if (parsed === null)
        return c.json({ error: 'Send a valid message text.' }, 400)
      text = parsed
    }
    let when = row.scheduled_for
    if (body.scheduledFor !== undefined) {
      const parsed = readTimestamp(body.scheduledFor)
      if (parsed === null || parsed < Date.now() - 60_000)
        return c.json({ error: 'Send a future time for the message.' }, 400)
      when = parsed
    }
    await db.run(
      'UPDATE scheduled_messages SET body = $1, scheduled_for = $2 WHERE id = $3',
      [text, when, row.id],
    )
    return c.json({ ok: true, scheduled: { id: row.id, body: text, scheduledFor: when } })
  })

  app.delete('/api/scheduled/:id', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const changed = await db.run(
      `UPDATE scheduled_messages SET cancelled_at = $1
       WHERE id = $2 AND sender_id = $3 AND sent_at IS NULL AND cancelled_at IS NULL`,
      [Date.now(), c.req.param('id'), session.user.id],
    )
    if (changed === 0) return c.json({ error: 'Scheduled message not found.' }, 404)
    return c.json({ ok: true })
  })

  /* ------------------------------------------------ Reminders */
  app.post('/api/messages/:id/remind', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const row = await getMessageRow(db, c.req.param('id'))
    if (!row) return c.json({ error: 'Message not found.' }, 404)
    const membership = await getMembership(db, row.chat_id, session.user.id)
    if (!membership || membership.chat.kind === FCHAT_KIND)
      return c.json({ error: 'Message not found.' }, 404)
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['remindAt', 'inMinutes']))
      return c.json({ error: 'Send a reminder time.' }, 400)
    const now = Date.now()
    let remindAt: number | null = null
    if (body.remindAt !== undefined)
      remindAt = readTimestamp(body.remindAt)
    else if (body.inMinutes !== undefined) {
      const minutes = readInt(body.inMinutes, 1, 60 * 24 * 365)
      if (minutes !== null) remindAt = now + minutes * 60_000
    }
    if (remindAt === null || remindAt < now + 1000)
      return c.json({ error: 'Send a future reminder time.' }, 400)
    if (remindAt > now + 365 * 24 * 60 * 60_000)
      return c.json({ error: 'The reminder time is too far away.' }, 400)
    const id = crypto.randomUUID()
    await db.run(
      `INSERT INTO message_reminders (id, user_id, message_id, chat_id, remind_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [id, session.user.id, row.id, row.chat_id, remindAt, now],
    )
    return c.json({ reminder: { id, messageId: row.id, chatId: row.chat_id, remindAt } }, 201)
  })

  app.get('/api/reminders', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const rows = await db.query<{
      id: string
      message_id: string
      chat_id: string
      remind_at: number
      sent_at: number | null
      created_at: number
    }>(
      `SELECT id, message_id, chat_id, remind_at, sent_at, created_at FROM message_reminders
       WHERE user_id = $1 AND sent_at IS NULL ORDER BY remind_at ASC LIMIT 100`,
      [session.user.id],
    )
    return c.json({
      reminders: rows.map((row) => ({
        id: row.id,
        messageId: row.message_id,
        chatId: row.chat_id,
        remindAt: row.remind_at,
        createdAt: row.created_at,
      })),
    })
  })

  app.delete('/api/reminders/:id', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    await db.run('DELETE FROM message_reminders WHERE id = $1 AND user_id = $2', [
      c.req.param('id'),
      session.user.id,
    ])
    return c.json({ ok: true })
  })

  /* ------------------------------------------------ Bookmarks, notes, tags */
  app.put('/api/messages/:id/mark', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const row = await getMessageRow(db, c.req.param('id'))
    if (!row || row.deleted_at !== null)
      return c.json({ error: 'Message not found.' }, 404)
    const membership = await getMembership(db, row.chat_id, session.user.id)
    if (!membership || membership.chat.kind === FCHAT_KIND)
      return c.json({ error: 'Message not found.' }, 404)
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['bookmark', 'important', 'note', 'tags']))
      return c.json({ error: 'Send the mark details.' }, 400)
    const current = await db.one<{
      bookmark: boolean
      important: boolean
      note: string | null
      tags: string | null
    }>('SELECT bookmark, important, note, tags FROM message_marks WHERE user_id = $1 AND message_id = $2', [
      session.user.id,
      row.id,
    ])
    let bookmark = current?.bookmark ?? false
    let important = current?.important ?? false
    let note = current?.note ?? null
    let tags = current?.tags ?? null
    if (body.bookmark !== undefined) {
      const value = readBool(body.bookmark)
      if (value === null) return c.json({ error: 'bookmark must be true or false.' }, 400)
      bookmark = value
    }
    if (body.important !== undefined) {
      const value = readBool(body.important)
      if (value === null) return c.json({ error: 'important must be true or false.' }, 400)
      important = value
    }
    if (body.note !== undefined) {
      const value = cleanOptionalText(body.note, 1000)
      if (value === undefined) return c.json({ error: 'Keep the note under 1000 characters.' }, 400)
      note = value
    }
    if (body.tags !== undefined) {
      if (body.tags === null) tags = null
      else if (Array.isArray(body.tags)) {
        const list: string[] = []
        for (const tag of body.tags.slice(0, 20)) {
          if (typeof tag !== 'string') return c.json({ error: 'Send valid tags.' }, 400)
          const clean = tag.trim().replace(/^#/, '').toLowerCase().slice(0, 32)
          if (clean) list.push(clean)
        }
        tags = list.length ? JSON.stringify(list) : null
      } else return c.json({ error: 'Send valid tags.' }, 400)
    }
    const now = Date.now()
    await db.run(
      `INSERT INTO message_marks (user_id, message_id, bookmark, important, note, tags, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (user_id, message_id) DO UPDATE SET bookmark = EXCLUDED.bookmark,
         important = EXCLUDED.important, note = EXCLUDED.note, tags = EXCLUDED.tags,
         updated_at = EXCLUDED.updated_at`,
      [session.user.id, row.id, bookmark, important, note, tags, now],
    )
    return c.json({
      mark: {
        messageId: row.id,
        bookmark,
        important,
        note,
        tags: tags ? (JSON.parse(tags) as string[]) : [],
      },
    })
  })

  app.delete('/api/messages/:id/mark', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    await db.run('DELETE FROM message_marks WHERE user_id = $1 AND message_id = $2', [
      session.user.id,
      c.req.param('id'),
    ])
    return c.json({ ok: true })
  })

  app.get('/api/marks', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const filter = c.req.query('type') ?? 'all'
    const now = Date.now()
    const rows = await db.query<{
      message_id: string
      chat_id: string
      chat_name: string
      chat_kind: string
      sender_name: string | null
      body: string
      kind: string
      created_at: number
      bookmark: boolean
      important: boolean
      note: string | null
      tags: string | null
    }>(
      `SELECT m.id AS message_id, m.chat_id, c.name AS chat_name, c.kind AS chat_kind,
              COALESCE(u.display_name, b.name) AS sender_name, m.body, m.kind, m.created_at,
              mm.bookmark, mm.important, mm.note, mm.tags
       FROM message_marks mm
       JOIN messages m ON m.id = mm.message_id
       JOIN chats c ON c.id = m.chat_id
       JOIN chat_members cm ON cm.chat_id = m.chat_id AND cm.user_id = $1
       LEFT JOIN users u ON u.id = m.sender_id
       LEFT JOIN bots b ON b.id = m.sender_id
       WHERE mm.user_id = $1 AND m.deleted_at IS NULL
         AND (m.expires_at IS NULL OR m.expires_at > $2)
         AND ($3 = 'all' OR ($3 = 'bookmark' AND mm.bookmark) OR ($3 = 'important' AND mm.important))
       ORDER BY mm.updated_at DESC LIMIT 100`,
      [session.user.id, now, filter],
    )
    return c.json({
      marks: rows.map((row) => ({
        messageId: row.message_id,
        chatId: row.chat_id,
        chatName: row.chat_kind === 'direct' ? (row.sender_name ?? 'User') : row.chat_name,
        chatKind: row.chat_kind,
        senderName: row.sender_name ?? 'User',
        body: row.body,
        kind: row.kind,
        createdAt: row.created_at,
        bookmark: Boolean(row.bookmark),
        important: Boolean(row.important),
        note: row.note,
        tags: row.tags ? (JSON.parse(row.tags) as string[]) : [],
      })),
    })
  })

  /* ------------------------------------------------ Collections */
  app.get('/api/collections', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const rows = await db.query<{ id: string; name: string; created_at: number; count: number }>(
      `SELECT mc.id, mc.name, mc.created_at,
        (SELECT COUNT(*) FROM collection_messages x WHERE x.collection_id = mc.id) AS count
       FROM message_collections mc WHERE mc.user_id = $1 ORDER BY mc.created_at DESC`,
      [session.user.id],
    )
    return c.json({
      collections: rows.map((row) => ({
        id: row.id,
        name: row.name,
        createdAt: row.created_at,
        count: Number(row.count),
      })),
    })
  })

  app.post('/api/collections', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['name']))
      return c.json({ error: 'Send a name.' }, 400)
    const name = cleanText(body.name, 1, 60)
    if (!name) return c.json({ error: 'Use 1 to 60 characters for the name.' }, 400)
    const id = crypto.randomUUID()
    const now = Date.now()
    await db.run(
      'INSERT INTO message_collections (id, user_id, name, created_at) VALUES ($1, $2, $3, $4)',
      [id, session.user.id, name, now],
    )
    return c.json({ collection: { id, name, createdAt: now, count: 0 } }, 201)
  })

  async function ownCollection(userId: string, id: string) {
    return db.one<{ id: string; user_id: string; name: string; created_at: number }>(
      'SELECT id, user_id, name, created_at FROM message_collections WHERE id = $1 AND user_id = $2',
      [id, userId],
    )
  }

  app.get('/api/collections/:id', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const collection = await ownCollection(session.user.id, c.req.param('id'))
    if (!collection) return c.json({ error: 'Collection not found.' }, 404)
    const rows = await db.query<{
      id: string
      chat_id: string
      chat_name: string
      chat_kind: string
      body: string
      kind: string
      created_at: number
      sender_name: string | null
    }>(
      `SELECT m.id, m.chat_id, c.name AS chat_name, c.kind AS chat_kind, m.body, m.kind,
              m.created_at, COALESCE(u.display_name, b.name) AS sender_name
       FROM collection_messages cm
       JOIN messages m ON m.id = cm.message_id
       JOIN chats c ON c.id = m.chat_id
       JOIN chat_members cmem ON cmem.chat_id = m.chat_id AND cmem.user_id = $1
       LEFT JOIN users u ON u.id = m.sender_id
       LEFT JOIN bots b ON b.id = m.sender_id
       WHERE cm.collection_id = $2 AND m.deleted_at IS NULL
       ORDER BY cm.added_at DESC LIMIT 200`,
      [session.user.id, collection.id],
    )
    return c.json({
      collection: {
        id: collection.id,
        name: collection.name,
        createdAt: collection.created_at,
      },
      messages: rows.map((row) => ({
        id: row.id,
        chatId: row.chat_id,
        chatName: row.chat_kind === 'direct' ? (row.sender_name ?? 'User') : row.chat_name,
        chatKind: row.chat_kind,
        senderName: row.sender_name ?? 'User',
        body: row.body,
        kind: row.kind,
        createdAt: row.created_at,
      })),
    })
  })

  app.patch('/api/collections/:id', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const collection = await ownCollection(session.user.id, c.req.param('id'))
    if (!collection) return c.json({ error: 'Collection not found.' }, 404)
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['name']))
      return c.json({ error: 'Send a name.' }, 400)
    const name = cleanText(body.name, 1, 60)
    if (!name) return c.json({ error: 'Use 1 to 60 characters for the name.' }, 400)
    await db.run('UPDATE message_collections SET name = $1 WHERE id = $2', [
      name,
      collection.id,
    ])
    return c.json({ collection: { ...collection, name } })
  })

  app.delete('/api/collections/:id', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const collection = await ownCollection(session.user.id, c.req.param('id'))
    if (!collection) return c.json({ error: 'Collection not found.' }, 404)
    await db.run('DELETE FROM collection_messages WHERE collection_id = $1', [collection.id])
    await db.run('DELETE FROM message_collections WHERE id = $1', [collection.id])
    return c.json({ ok: true })
  })

  app.put('/api/collections/:id/messages/:messageId', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const collection = await ownCollection(session.user.id, c.req.param('id'))
    if (!collection) return c.json({ error: 'Collection not found.' }, 404)
    const row = await getMessageRow(db, c.req.param('messageId'))
    if (!row || row.deleted_at !== null)
      return c.json({ error: 'Message not found.' }, 404)
    const membership = await getMembership(db, row.chat_id, session.user.id)
    if (!membership || membership.chat.kind === FCHAT_KIND)
      return c.json({ error: 'Message not found.' }, 404)
    await db.run(
      `INSERT INTO collection_messages (collection_id, message_id, added_at)
       VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
      [collection.id, row.id, Date.now()],
    )
    return c.json({ ok: true })
  })

  app.delete('/api/collections/:id/messages/:messageId', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const collection = await ownCollection(session.user.id, c.req.param('id'))
    if (!collection) return c.json({ error: 'Collection not found.' }, 404)
    await db.run(
      'DELETE FROM collection_messages WHERE collection_id = $1 AND message_id = $2',
      [collection.id, c.req.param('messageId')],
    )
    return c.json({ ok: true })
  })

  /* ------------------------------------------------ Quick replies */
  app.get('/api/quick-replies', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const rows = await db.query<{ id: string; title: string; body: string; created_at: number; updated_at: number }>(
      'SELECT id, title, body, created_at, updated_at FROM quick_replies WHERE user_id = $1 ORDER BY title ASC',
      [session.user.id],
    )
    return c.json({
      quickReplies: rows.map((row) => ({
        id: row.id,
        title: row.title,
        body: row.body,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      })),
    })
  })

  app.post('/api/quick-replies', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['title', 'body']))
      return c.json({ error: 'Send a title and text.' }, 400)
    const title = cleanText(body.title, 1, 60)
    const text = cleanText(body.body, 1, MESSAGE_MAX_LENGTH)
    if (!title || !text)
      return c.json({ error: 'Use a short title and message text.' }, 400)
    const count = await db.one<{ count: number }>(
      'SELECT COUNT(*) AS count FROM quick_replies WHERE user_id = $1',
      [session.user.id],
    )
    if (Number(count?.count ?? 0) >= 100)
      return c.json({ error: 'You reached the 100 quick reply limit.' }, 400)
    const id = crypto.randomUUID()
    const now = Date.now()
    await db.run(
      'INSERT INTO quick_replies (id, user_id, title, body, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $5)',
      [id, session.user.id, title, text, now],
    )
    return c.json({ quickReply: { id, title, body: text, createdAt: now, updatedAt: now } }, 201)
  })

  app.patch('/api/quick-replies/:id', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const row = await db.one<{ id: string; title: string; body: string; created_at: number }>(
      'SELECT id, title, body, created_at FROM quick_replies WHERE id = $1 AND user_id = $2',
      [c.req.param('id'), session.user.id],
    )
    if (!row) return c.json({ error: 'Quick reply not found.' }, 404)
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['title', 'body']))
      return c.json({ error: 'Send a title or text.' }, 400)
    let title = row.title
    let text = row.body
    if (body.title !== undefined) {
      const parsed = cleanText(body.title, 1, 60)
      if (!parsed) return c.json({ error: 'Use 1 to 60 characters for the title.' }, 400)
      title = parsed
    }
    if (body.body !== undefined) {
      const parsed = cleanText(body.body, 1, MESSAGE_MAX_LENGTH)
      if (!parsed) return c.json({ error: 'Send valid message text.' }, 400)
      text = parsed
    }
    const now = Date.now()
    await db.run(
      'UPDATE quick_replies SET title = $1, body = $2, updated_at = $3 WHERE id = $4',
      [title, text, now, row.id],
    )
    return c.json({
      quickReply: { id: row.id, title, body: text, createdAt: row.created_at, updatedAt: now },
    })
  })

  app.delete('/api/quick-replies/:id', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    await db.run('DELETE FROM quick_replies WHERE id = $1 AND user_id = $2', [
      c.req.param('id'),
      session.user.id,
    ])
    return c.json({ ok: true })
  })

  /* ------------------------------------------------ Advanced message search */
  app.get('/api/messages/search', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const blocked = ctx.limited(c, `search:${session.user.id}`, 60, 60_000)
    if (blocked) return blocked
    const q = (c.req.query('q') ?? '').trim()
    if (q.length > 100) return c.json({ error: 'The search text is too long.' }, 400)
    const now = Date.now()
    const params: unknown[] = [session.user.id, now]
    const add = (value: unknown): string => {
      params.push(value)
      return `$${params.length}`
    }
    const where: string[] = [
      'm.deleted_at IS NULL',
      '(m.expires_at IS NULL OR m.expires_at > $2)',
      'NOT EXISTS (SELECT 1 FROM message_hides h WHERE h.message_id = m.id AND h.user_id = $1)',
    ]
    if (q) {
      const p = add(`%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`)
      where.push(`m.body ILIKE ${p} ESCAPE '\\'`)
    }
    const chatId = c.req.query('chatId')
    if (chatId) {
      if (!isId(chatId)) return c.json({ error: 'Send a valid chat.' }, 400)
      where.push(`m.chat_id = ${add(chatId)}`)
    }
    const from = c.req.query('from')
    if (from) {
      if (!isId(from)) return c.json({ error: 'Send a valid sender.' }, 400)
      where.push(`m.sender_id = ${add(from)}`)
    }
    const kind = c.req.query('kind')
    if (kind) {
      if (kind !== 'text' && !MESSAGE_MEDIA_KINDS.includes(kind as MessageKind))
        return c.json({ error: 'Choose a valid message type.' }, 400)
      where.push(`m.kind = ${add(kind)}`)
    }
    const topicId = c.req.query('topicId')
    if (topicId) {
      if (!isId(topicId)) return c.json({ error: 'Send a valid topic.' }, 400)
      where.push(`m.topic_id = ${add(topicId)}`)
    }
    const dateFrom = c.req.query('dateFrom')
    if (dateFrom) {
      const value = readTimestamp(Number(dateFrom))
      if (value === null) return c.json({ error: 'Send a valid start date.' }, 400)
      where.push(`m.created_at >= ${add(value)}`)
    }
    const dateTo = c.req.query('dateTo')
    if (dateTo) {
      const value = readTimestamp(Number(dateTo))
      if (value === null) return c.json({ error: 'Send a valid end date.' }, 400)
      where.push(`m.created_at <= ${add(value)}`)
    }
    if (c.req.query('hasLink') === 'true') where.push("(m.preview IS NOT NULL OR m.body ILIKE '%http%')")
    if (c.req.query('pinned') === 'true') where.push('m.pinned_at IS NOT NULL')
    if (c.req.query('hashtag')) {
      const tag = (c.req.query('hashtag') ?? '').replace(/^#/, '').toLowerCase()
      if (!/^[\p{L}\p{N}_]{1,64}$/u.test(tag))
        return c.json({ error: 'Send a valid hashtag.' }, 400)
      where.push(
        `EXISTS (SELECT 1 FROM message_hashtags mh WHERE mh.message_id = m.id AND mh.tag = ${add(tag)})`,
      )
    }
    const before = c.req.query('before')
    if (before) {
      if (!isId(before)) return c.json({ error: 'Send a valid page marker.' }, 400)
      const anchor = await db.one<{ seq: number }>('SELECT seq FROM messages WHERE id = $1', [before])
      if (anchor) where.push(`m.seq < ${add(anchor.seq)}`)
    }
    const limitRaw = c.req.query('limit')
    const limit = Math.min(50, Math.max(1, Number(limitRaw) || 30))
    const rows = await db.query<{
      id: string
      chat_id: string
      chat_name: string
      chat_kind: string
      kind: MessageKind
      body: string
      created_at: number
      sender_id: string
      sender_name: string | null
    }>(
      `SELECT m.id, m.chat_id, c.name AS chat_name, c.kind AS chat_kind, m.kind, m.body,
              m.created_at, m.sender_id, COALESCE(u.display_name, b.name) AS sender_name
       FROM messages m
       JOIN chat_members cm ON cm.chat_id = m.chat_id AND cm.user_id = $1
       JOIN chats c ON c.id = m.chat_id
       LEFT JOIN users u ON u.id = m.sender_id
       LEFT JOIN bots b ON b.id = m.sender_id
       WHERE ${where.join(' AND ')}
       ORDER BY m.seq DESC LIMIT ${limit}`,
      params,
    )
    return c.json({
      messages: rows.map((row) => ({
        id: row.id,
        chatId: row.chat_id,
        chatName: row.chat_kind === 'direct' ? (row.sender_name ?? 'User') : row.chat_name,
        chatKind: row.chat_kind,
        senderId: row.sender_id,
        senderName: row.sender_name ?? 'User',
        body: row.body,
        kind: row.kind,
        createdAt: row.created_at,
      })),
    })
  })

  /* ------------------------------------------------ Hashtags */
  app.get('/api/hashtags', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const q = (c.req.query('q') ?? '').trim().replace(/^#/, '').toLowerCase()
    if (q.length > 64) return c.json({ error: 'The search text is too long.' }, 400)
    const rows = await db.query<{ tag: string; count: number }>(
      `SELECT mh.tag, COUNT(*) AS count
       FROM message_hashtags mh
       JOIN messages m ON m.id = mh.message_id
       JOIN chat_members cm ON cm.chat_id = m.chat_id AND cm.user_id = $1
       WHERE m.deleted_at IS NULL AND ($2 = '' OR mh.tag LIKE $3)
       GROUP BY mh.tag ORDER BY count DESC, mh.tag ASC LIMIT 30`,
      [session.user.id, q, `${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`],
    )
    return c.json({ hashtags: rows.map((row) => ({ tag: row.tag, count: Number(row.count) })) })
  })

  /* ------------------------------------------------ Export conversation */
  app.get('/api/chats/:id/export', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const blocked = ctx.limited(c, `export:${session.user.id}`, 5, 60 * 60_000)
    if (blocked) return blocked
    const chatId = c.req.param('id')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    if (membership.chat.kind === 'secret')
      return c.json({ error: 'Secret chats cannot be exported.' }, 403)
    const now = Date.now()
    const rows = await db.query<{
      id: string
      sender_id: string
      sender_name: string | null
      kind: string
      body: string
      created_at: number
      edited_at: number | null
    }>(
      `SELECT m.id, m.sender_id, COALESCE(u.display_name, b.name) AS sender_name, m.kind,
              m.body, m.created_at, m.edited_at
       FROM messages m
       LEFT JOIN users u ON u.id = m.sender_id
       LEFT JOIN bots b ON b.id = m.sender_id
       WHERE m.chat_id = $1 AND m.deleted_at IS NULL
         AND (m.expires_at IS NULL OR m.expires_at > $2)
         AND NOT EXISTS (SELECT 1 FROM message_hides h WHERE h.message_id = m.id AND h.user_id = $3)
       ORDER BY m.seq ASC`,
      [chatId, now, session.user.id],
    )
    const members = await db.query<{ id: string; name: string | null }>(
      `SELECT cm.user_id AS id, COALESCE(u.display_name, b.name) AS name
       FROM chat_members cm
       LEFT JOIN users u ON u.id = cm.user_id
       LEFT JOIN bots b ON b.id = cm.user_id
       WHERE cm.chat_id = $1`,
      [chatId],
    )
    if (c.req.query('format') === 'text') {
      const lines = rows.map((row) => {
        const stamp = new Date(row.created_at).toISOString()
        return `[${stamp}] ${row.sender_name ?? 'User'}: ${row.body}`
      })
      return c.json({
        format: 'text',
        chat: membership.chat.name,
        text: lines.join('\n'),
      })
    }
    return c.json({
      exportedAt: now,
      chat: {
        id: membership.chat.id,
        kind: membership.chat.kind,
        name: membership.chat.name,
        visibility: membership.chat.visibility,
      },
      members: members.map((row) => ({ id: row.id, name: row.name ?? 'User' })),
      messages: rows.map((row) => ({
        id: row.id,
        senderId: row.sender_id,
        senderName: row.sender_name ?? 'User',
        kind: row.kind,
        body: row.body,
        createdAt: row.created_at,
        editedAt: row.edited_at,
      })),
    })
  })

  /* ------------------------------------------------ Message read-by list */
  app.get('/api/messages/:id/readers', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const row = await getMessageRow(db, c.req.param('id'))
    if (!row || row.deleted_at !== null)
      return c.json({ error: 'Message not found.' }, 404)
    const membership = await getMembership(db, row.chat_id, session.user.id)
    if (!membership || membership.chat.kind === FCHAT_KIND)
      return c.json({ error: 'Message not found.' }, 404)
    if (
      membership.chat.kind === 'direct' ||
      membership.chat.kind === 'secret'
    ) {
      const privacy = await db.one<{ read_receipts: boolean }>(
        'SELECT read_receipts FROM users WHERE id = $1',
        [session.user.id],
      )
      if (privacy?.read_receipts === false) return c.json({ readers: [] })
    }
    const readerRows = await db.query<{
      user_id: string
      display_name: string | null
      avatar_media_id: string | null
      last_read_at: number
    }>(
      `SELECT cm.user_id, u.display_name, u.avatar_media_id, cm.last_read_at
       FROM chat_members cm
       JOIN users u ON u.id = cm.user_id
       WHERE cm.chat_id = $1 AND cm.user_id != $2
         AND cm.last_read_at >= $3 AND u.read_receipts = TRUE
       ORDER BY cm.last_read_at DESC LIMIT 100`,
      [row.chat_id, row.sender_id, row.created_at],
    )
    const avatarIds = readerRows
      .map((r) => r.avatar_media_id)
      .filter((id): id is string => Boolean(id))
    const avatars = await getMediaRows(db, avatarIds)
    const now = Date.now()
    const readers = await Promise.all(
      readerRows.map(async (reader) => {
        const media = reader.avatar_media_id
          ? avatars.get(reader.avatar_media_id)
          : undefined
        const avatarUrl = media ? await mediaUrl(core, media, now) : null
        return {
          userId: reader.user_id,
          displayName: reader.display_name ?? 'User',
          avatarUrl,
          readAt: Number(reader.last_read_at),
        }
      }),
    )
    return c.json({ readers })
  })

  /* ------------------------------------------------ View-once consumption */
  app.post('/api/messages/:id/viewed', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const row = await getMessageRow(db, c.req.param('id'))
    if (!row) return c.json({ error: 'Message not found.' }, 404)
    const membership = await getMembership(db, row.chat_id, session.user.id)
    if (!membership || membership.chat.kind === FCHAT_KIND)
      return c.json({ error: 'Message not found.' }, 404)
    if (!row.view_once)
      return c.json({ error: 'This is not a view-once message.' }, 400)
    if (row.sender_id === session.user.id)
      return c.json({ error: 'The sender cannot consume a view-once message.' }, 403)
    if (row.deleted_at !== null || row.viewed_at !== null)
      return c.json({ error: 'This message has already been viewed.' }, 410)
    const now = Date.now()
    await db.run(
      'UPDATE messages SET viewed_at = $1 WHERE id = $2 AND viewed_at IS NULL',
      [now, row.id],
    )
    await deleteMessageById(core, row.id, row.chat_id, now)
    await ctx.notifyChat(row.chat_id, {
      type: 'message.deleted',
      chatId: row.chat_id,
      messageId: row.id,
      viewOnce: true,
    })
    return c.json({ ok: true, viewedAt: now })
  })

  /* ------------------------------------------------ Link previews (SSRF-safe) */
  app.post('/api/links/preview', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const blocked = ctx.limited(c, `preview:${session.user.id}`, 30, 60_000)
    if (blocked) return blocked
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['url']) || typeof body.url !== 'string')
      return c.json({ error: 'Send a URL.' }, 400)
    const parsed = validatePreviewUrl(body.url.trim())
    if (!parsed)
      return c.json({ error: 'This URL cannot be previewed.' }, 400)
    const preview = await fetchLinkPreview(parsed.toString())
    return c.json(
      preview ?? {
        url: parsed.toString(),
        title: null,
        description: null,
        imageUrl: null,
        siteName: null,
      },
    )
  })

  /* ------------------------------------------------ Channel / group view counters */
  app.post('/api/chats/:id/messages/views', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('id')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership || membership.chat.kind === FCHAT_KIND)
      return c.json({ error: 'Chat not found.' }, 404)
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['messageIds']))
      return c.json({ error: 'Send message ids.' }, 400)
    const ids = readIdList(body.messageIds, 100)
    if (!ids || ids.length === 0)
      return c.json({ error: 'Send 1 to 100 message ids.' }, 400)
    const now = Date.now()
    const valid = await db.query<{ id: string }>(
      `SELECT id FROM messages
       WHERE chat_id = $1 AND id = ANY($2) AND deleted_at IS NULL`,
      [chatId, ids],
    )
    for (const msg of valid) {
      const inserted = await db.run(
        `INSERT INTO message_views (message_id, user_id, viewed_at)
         VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
        [msg.id, session.user.id, now],
      )
      if (inserted > 0) {
        await db.run(
          'UPDATE messages SET views_count = views_count + 1 WHERE id = $1',
          [msg.id],
        )
      }
    }
    const countRows = await db.query<{ id: string; views_count: number }>(
      'SELECT id, views_count FROM messages WHERE chat_id = $1 AND id = ANY($2)',
      [chatId, ids],
    )
    const views: Record<string, number> = {}
    for (const row of countRows) views[row.id] = Number(row.views_count ?? 0)
    return c.json({ views })
  })

  /* ------------------------------------------------ Event sync cursor */
  app.get('/api/sync', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const sinceRaw = c.req.query('since') ?? '0'
    const since = Number(sinceRaw)
    if (!Number.isSafeInteger(since) || since < 0)
      return c.json({ error: 'since must be a non-negative integer.' }, 400)
    const bounds = await db.one<{
      min_seq: string | number | null
      max_seq: string | number | null
    }>(
      'SELECT MIN(seq) AS min_seq, MAX(seq) AS max_seq FROM user_events WHERE user_id = $1',
      [session.user.id],
    )
    const minSeq = bounds?.min_seq != null ? Number(bounds.min_seq) : null
    const maxSeq = bounds?.max_seq != null ? Number(bounds.max_seq) : null
    const fullResetRequired =
      since > 0 && minSeq !== null && minSeq > since + 1
    const rows = await db.query<{ seq: string | number; event: string }>(
      `SELECT seq, event FROM user_events
       WHERE user_id = $1 AND seq > $2
       ORDER BY seq ASC LIMIT 500`,
      [session.user.id, since],
    )
    const events = rows.map((row) => {
      let parsed: Record<string, unknown> = {}
      try {
        parsed = JSON.parse(row.event) as Record<string, unknown>
      } catch {
        parsed = {}
      }
      return { seq: Number(row.seq), ...parsed }
    })
    return c.json({
      seq: maxSeq ?? since,
      events,
      fullResetRequired,
    })
  })

  void getHydratedMessage
}

export { MESSAGE_COLUMNS }
