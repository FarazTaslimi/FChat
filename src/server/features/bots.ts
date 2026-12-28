import type { Context } from 'hono'
import {
  FCHAT_KIND,
  getChatRow,
  getHydratedMessage,
  getMembership,
  getMessageRow,
  listChatMemberIds,
  sendMessage,
  MESSAGE_MAX_LENGTH,
} from '../chats'
import type { FeatureContext } from '../feature-context'
import {
  cleanOptionalText,
  cleanText,
  isId,
  onlyKeys,
  parseBody,
  readBool,
} from '../http'
import { afterNewMessage, deliverBotUpdates } from '../message-hooks'
import { generateToken, hashToken, readRequestToken } from '../sessions'

const BOT_USERNAME_PATTERN = /^[a-z][a-z0-9_]{2,31}$/
const COMMAND_PATTERN = /^[a-z0-9_]{1,32}$/
const PRIVATE_HOST = /^(localhost|127\.|10\.|192\.168\.|169\.254\.|0\.|\[::1\])/i

type BotRow = {
  id: string
  owner_id: string
  name: string
  username: string
  description: string
  about: string
  token_hash: string
  webhook_url: string | null
  menu_url: string | null
  commands: string
  created_at: number
  updated_at: number
}

const BOT_COLUMNS =
  'id, owner_id, name, username, description, about, token_hash, webhook_url, menu_url, commands, created_at, updated_at'

function readWebhookUrl(value: unknown): string | null | 'bad' {
  if (value === null || value === '') return null
  if (typeof value !== 'string') return 'bad'
  try {
    const url = new URL(value.trim())
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'bad'
    if (PRIVATE_HOST.test(url.hostname)) return 'bad'
    if (url.toString().length > 500) return 'bad'
    return url.toString()
  } catch {
    return 'bad'
  }
}

function readCommands(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (!Array.isArray(value) || value.length > 100) return null
  const out: { command: string; description: string }[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null
    const entry = item as Record<string, unknown>
    if (!onlyKeys(entry, ['command', 'description'])) return null
    if (typeof entry.command !== 'string') return null
    const command = entry.command.trim().replace(/^\//, '').toLowerCase()
    if (!COMMAND_PATTERN.test(command)) return null
    const description =
      entry.description === undefined ? '' : cleanText(entry.description, 0, 256)
    if (description === null) return null
    out.push({ command, description })
  }
  return JSON.stringify(out)
}

function mapBot(row: BotRow, includeOwner = true) {
  return {
    id: row.id,
    ...(includeOwner ? { ownerId: row.owner_id } : {}),
    name: row.name,
    username: row.username,
    description: row.description,
    about: row.about,
    webhookUrl: row.webhook_url ?? null,
    menuUrl: row.menu_url ?? null,
    commands: JSON.parse(row.commands || '[]'),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export function registerBotFeatures(ctx: FeatureContext): void {
  const { app, core, hub } = ctx
  const { db } = core

  /* ------------------------------------------------ Bot management */
  app.post('/api/bots', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const body = parseBody(await c.req.json().catch(() => null))
    if (
      !body ||
      !onlyKeys(body, ['name', 'username', 'description', 'about', 'webhookUrl', 'menuUrl', 'commands'])
    )
      return c.json({ error: 'Send the bot details.' }, 400)
    const name = cleanText(body.name, 1, 60)
    if (!name) return c.json({ error: 'Use 1 to 60 characters for the bot name.' }, 400)
    if (typeof body.username !== 'string')
      return c.json({ error: 'Send a bot username.' }, 400)
    const username = body.username.trim().replace(/^@/, '').toLowerCase()
    if (!BOT_USERNAME_PATTERN.test(username))
      return c.json(
        { error: 'Use 3 to 32 characters. Start with a letter. Use letters, numbers and _.' },
        400,
      )
    const description =
      body.description === undefined ? '' : cleanText(body.description, 0, 500)
    if (description === null)
      return c.json({ error: 'Keep the description under 500 characters.' }, 400)
    const about = body.about === undefined ? '' : cleanText(body.about, 0, 1000)
    if (about === null) return c.json({ error: 'Keep the about text under 1000 characters.' }, 400)
    const webhookUrl = body.webhookUrl === undefined ? null : readWebhookUrl(body.webhookUrl)
    if (webhookUrl === 'bad') return c.json({ error: 'Send a valid webhook URL.' }, 400)
    const menuUrl = body.menuUrl === undefined ? null : readWebhookUrl(body.menuUrl)
    if (menuUrl === 'bad') return c.json({ error: 'Send a valid menu URL.' }, 400)
    const commands = body.commands === undefined ? '[]' : readCommands(body.commands)
    if (commands === null)
      return c.json({ error: 'Send a valid command list.' }, 400)
    const count = await db.one<{ count: number }>(
      'SELECT COUNT(*) AS count FROM bots WHERE owner_id = $1',
      [session.user.id],
    )
    if (Number(count?.count ?? 0) >= 20)
      return c.json({ error: 'You can create up to 20 bots.' }, 400)
    const takenUser = await db.one<{ id: string }>(
      'SELECT id FROM users WHERE username = $1',
      [username],
    )
    const takenBot = await db.one<{ id: string }>(
      'SELECT id FROM bots WHERE username = $1',
      [username],
    )
    if (takenUser || takenBot) return c.json({ error: 'This username is taken.' }, 409)
    const id = crypto.randomUUID()
    const token = generateToken()
    const now = Date.now()
    await db.run(
      `INSERT INTO bots (id, owner_id, name, username, description, about, token_hash, webhook_url, menu_url, commands, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11)`,
      [id, session.user.id, name, username, description, about, await hashToken(token), webhookUrl, menuUrl, commands, now],
    )
    const row = (await db.one<BotRow>(`SELECT ${BOT_COLUMNS} FROM bots WHERE id = $1`, [id]))!
    return c.json({ bot: mapBot(row), token }, 201)
  })

  app.get('/api/bots', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const rows = await db.query<BotRow>(
      `SELECT ${BOT_COLUMNS} FROM bots WHERE owner_id = $1 ORDER BY created_at DESC`,
      [session.user.id],
    )
    return c.json({ bots: rows.map((row) => mapBot(row)) })
  })

  app.get('/api/bots/search', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const q = (c.req.query('q') ?? '').trim().replace(/^@/, '').toLowerCase()
    if (q.length > 32) return c.json({ error: 'The search text is too long.' }, 400)
    const rows = await db.query<BotRow>(
      `SELECT ${BOT_COLUMNS} FROM bots
       WHERE ($1 = '' OR username LIKE $2 OR LOWER(name) LIKE $2)
       ORDER BY username LIMIT 30`,
      [q, `${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`],
    )
    return c.json({
      bots: rows.map((row) => ({
        ...mapBot(row, false),
        isOwner: row.owner_id === session.user.id,
      })),
    })
  })

  async function ownedBot(userId: string, id: string) {
    return db.one<BotRow>(
      `SELECT ${BOT_COLUMNS} FROM bots WHERE id = $1 AND owner_id = $2`,
      [id, userId],
    )
  }

  app.get('/api/bots/:id', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const row = await ownedBot(session.user.id, c.req.param('id'))
    if (!row) return c.json({ error: 'Bot not found.' }, 404)
    return c.json({ bot: mapBot(row) })
  })

  app.patch('/api/bots/:id', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const row = await ownedBot(session.user.id, c.req.param('id'))
    if (!row) return c.json({ error: 'Bot not found.' }, 404)
    const body = parseBody(await c.req.json().catch(() => null))
    if (
      !body ||
      !onlyKeys(body, ['name', 'description', 'about', 'webhookUrl', 'menuUrl', 'commands'])
    )
      return c.json({ error: 'Send the bot changes.' }, 400)
    let name = row.name
    let description = row.description
    let about = row.about
    let webhookUrl = row.webhook_url
    let menuUrl = row.menu_url
    let commands = row.commands
    if (body.name !== undefined) {
      const parsed = cleanText(body.name, 1, 60)
      if (!parsed) return c.json({ error: 'Use 1 to 60 characters for the bot name.' }, 400)
      name = parsed
    }
    if (body.description !== undefined) {
      const parsed = cleanText(body.description, 0, 500)
      if (parsed === null) return c.json({ error: 'Keep the description under 500 characters.' }, 400)
      description = parsed
    }
    if (body.about !== undefined) {
      const parsed = cleanText(body.about, 0, 1000)
      if (parsed === null) return c.json({ error: 'Keep the about text under 1000 characters.' }, 400)
      about = parsed
    }
    if (body.webhookUrl !== undefined) {
      const parsed = readWebhookUrl(body.webhookUrl)
      if (parsed === 'bad') return c.json({ error: 'Send a valid webhook URL.' }, 400)
      webhookUrl = parsed
    }
    if (body.menuUrl !== undefined) {
      const parsed = readWebhookUrl(body.menuUrl)
      if (parsed === 'bad') return c.json({ error: 'Send a valid menu URL.' }, 400)
      menuUrl = parsed
    }
    if (body.commands !== undefined) {
      const parsed = readCommands(body.commands)
      if (parsed === null) return c.json({ error: 'Send a valid command list.' }, 400)
      commands = parsed
    }
    await db.run(
      `UPDATE bots SET name = $1, description = $2, about = $3, webhook_url = $4,
         menu_url = $5, commands = $6, updated_at = $7 WHERE id = $8`,
      [name, description, about, webhookUrl, menuUrl, commands, Date.now(), row.id],
    )
    const updated = (await ownedBot(session.user.id, row.id))!
    return c.json({ bot: mapBot(updated) })
  })

  app.post('/api/bots/:id/token', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const row = await ownedBot(session.user.id, c.req.param('id'))
    if (!row) return c.json({ error: 'Bot not found.' }, 404)
    const token = generateToken()
    await db.run('UPDATE bots SET token_hash = $1, updated_at = $2 WHERE id = $3', [
      await hashToken(token),
      Date.now(),
      row.id,
    ])
    return c.json({ token })
  })

  app.delete('/api/bots/:id', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const row = await ownedBot(session.user.id, c.req.param('id'))
    if (!row) return c.json({ error: 'Bot not found.' }, 404)
    const memberships = await db.query<{ chat_id: string }>(
      'SELECT chat_id FROM chat_members WHERE user_id = $1',
      [row.id],
    )
    for (const membership of memberships) {
      await db.run('DELETE FROM chat_members WHERE chat_id = $1 AND user_id = $2', [
        membership.chat_id,
        row.id,
      ])
      await ctx.notifyChat(membership.chat_id, {
        type: 'chat.refresh',
        chatId: membership.chat_id,
      })
    }
    await db.run('DELETE FROM bot_updates WHERE bot_id = $1', [row.id])
    await db.run('DELETE FROM bots WHERE id = $1', [row.id])
    return c.json({ ok: true })
  })

  /* ------------------------------------------------ Bot API (bot token) */
  async function botAuth(c: Context): Promise<BotRow | Response> {
    const token =
      readRequestToken(c.req.raw) ||
      c.req.header('x-bot-token') ||
      ''
    if (!token) return c.json({ error: 'Send a bot token.' }, 401)
    const row = await db.one<BotRow>(
      `SELECT ${BOT_COLUMNS} FROM bots WHERE token_hash = $1`,
      [await hashToken(token)],
    )
    if (!row) return c.json({ error: 'Bad bot token.' }, 401)
    return row
  }

  app.get('/api/bot/getMe', async (c) => {
    const bot = await botAuth(c)
    if (bot instanceof Response) return bot
    return c.json({ bot: mapBot(bot, false) })
  })

  app.post('/api/bot/sendMessage', async (c) => {
    const bot = await botAuth(c)
    if (bot instanceof Response) return bot
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['chatId', 'text', 'replyMarkup', 'silent', 'replyToId']))
      return c.json({ error: 'Send a chat and text.' }, 400)
    if (!isId(body.chatId)) return c.json({ error: 'Send a chat.' }, 400)
    const text = cleanText(body.text, 1, MESSAGE_MAX_LENGTH)
    if (!text) return c.json({ error: 'Send message text.' }, 400)
    const chat = await getChatRow(db, body.chatId)
    if (!chat) return c.json({ error: 'Chat not found.' }, 404)
    if (chat.kind === FCHAT_KIND)
      return c.json({ error: 'A bot cannot post in FChat.' }, 403)
    const membership = await getMembership(db, chat.id, bot.id)
    if (!membership)
      return c.json({ error: 'Add the bot to this chat first.' }, 403)
    let replyMarkup: string | null = null
    if (body.replyMarkup !== undefined && body.replyMarkup !== null) {
      if (typeof body.replyMarkup !== 'object')
        return c.json({ error: 'Send a valid reply markup.' }, 400)
      replyMarkup = JSON.stringify(body.replyMarkup)
      if (replyMarkup.length > 4000)
        return c.json({ error: 'The reply markup is too large.' }, 400)
    }
    let silent = false
    if (body.silent !== undefined) {
      const value = readBool(body.silent)
      if (value === null) return c.json({ error: 'silent must be true or false.' }, 400)
      silent = value
    }
    let replyToId: string | null = null
    if (body.replyToId !== undefined && body.replyToId !== null) {
      if (!isId(body.replyToId)) return c.json({ error: 'Send a valid reply target.' }, 400)
      const target = await getMessageRow(db, body.replyToId)
      if (!target || target.chat_id !== chat.id || target.deleted_at !== null)
        return c.json({ error: 'The replied message was not found.' }, 400)
      replyToId = target.id
    }
    const now = Date.now()
    const row = await sendMessage(
      core,
      chat,
      bot.id,
      {
        body: text,
        kind: 'text',
        mediaId: null,
        replyToId,
        clientId: null,
        forwardedFromId: null,
        silent,
        replyMarkup,
      },
      now,
    )
    const message = await afterNewMessage(core, hub, {
      chat,
      row,
      senderName: bot.name,
      now,
      skipBots: true,
      skipBusiness: true,
    })
    return c.json({ message }, 201)
  })

  app.post('/api/bot/editMessageText', async (c) => {
    const bot = await botAuth(c)
    if (bot instanceof Response) return bot
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['messageId', 'text', 'replyMarkup']))
      return c.json({ error: 'Send a message and text.' }, 400)
    if (!isId(body.messageId)) return c.json({ error: 'Send a message.' }, 400)
    const text = cleanText(body.text, 1, MESSAGE_MAX_LENGTH)
    if (!text) return c.json({ error: 'Send message text.' }, 400)
    const row = await getMessageRow(db, body.messageId)
    if (!row || row.sender_id !== bot.id || row.deleted_at !== null)
      return c.json({ error: 'Message not found.' }, 404)
    const chat = await getChatRow(db, row.chat_id)
    if (!chat) return c.json({ error: 'Chat not found.' }, 404)
    let replyMarkup = row.reply_markup
    if (body.replyMarkup !== undefined) {
      if (body.replyMarkup === null) replyMarkup = null
      else if (typeof body.replyMarkup !== 'object')
        return c.json({ error: 'Send a valid reply markup.' }, 400)
      else {
        replyMarkup = JSON.stringify(body.replyMarkup)
        if (replyMarkup.length > 4000)
          return c.json({ error: 'The reply markup is too large.' }, 400)
      }
    }
    const now = Date.now()
    await db.run(
      'UPDATE messages SET body = $1, reply_markup = $2, edited_at = $3 WHERE id = $4',
      [text, replyMarkup, now, row.id],
    )
    await db.run('UPDATE chats SET updated_at = $1 WHERE id = $2', [now, row.chat_id])
    const { enrichMessageText } = await import('../message-hooks')
    await enrichMessageText(core, row.id, text, now)
    const message = await getHydratedMessage(core, bot.id, row.id, now)
    const members = await listChatMemberIds(db, row.chat_id)
    hub.push(members, { type: 'message.updated', chatId: row.chat_id, message })
    return c.json({ message })
  })

  app.post('/api/bot/deleteMessage', async (c) => {
    const bot = await botAuth(c)
    if (bot instanceof Response) return bot
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['messageId']) || !isId(body.messageId))
      return c.json({ error: 'Send a message.' }, 400)
    const row = await getMessageRow(db, body.messageId)
    if (!row || row.sender_id !== bot.id)
      return c.json({ error: 'Message not found.' }, 404)
    const { deleteMessageById } = await import('../chats')
    await deleteMessageById(core, row.id, row.chat_id, Date.now())
    await ctx.notifyChat(row.chat_id, {
      type: 'message.deleted',
      chatId: row.chat_id,
      messageId: row.id,
    })
    return c.json({ ok: true })
  })

  app.post('/api/bot/setWebhook', async (c) => {
    const bot = await botAuth(c)
    if (bot instanceof Response) return bot
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['url'])) return c.json({ error: 'Send a URL.' }, 400)
    const url = readWebhookUrl(body.url)
    if (url === 'bad') return c.json({ error: 'Send a valid webhook URL.' }, 400)
    await db.run('UPDATE bots SET webhook_url = $1, updated_at = $2 WHERE id = $3', [
      url,
      Date.now(),
      bot.id,
    ])
    return c.json({ ok: true, webhookUrl: url })
  })

  app.delete('/api/bot/setWebhook', async (c) => {
    const bot = await botAuth(c)
    if (bot instanceof Response) return bot
    await db.run('UPDATE bots SET webhook_url = NULL, updated_at = $1 WHERE id = $2', [
      Date.now(),
      bot.id,
    ])
    return c.json({ ok: true })
  })

  app.get('/api/bot/getUpdates', async (c) => {
    const bot = await botAuth(c)
    if (bot instanceof Response) return bot
    const offset = Math.max(0, Number(c.req.query('offset')) || 0)
    const limit = Math.min(100, Math.max(1, Number(c.req.query('limit')) || 50))
    if (offset > 0) {
      await db.run('DELETE FROM bot_updates WHERE bot_id = $1 AND seq < $2', [bot.id, offset])
    }
    const rows = await db.query<{ seq: number; body: string }>(
      'SELECT seq, body FROM bot_updates WHERE bot_id = $1 AND seq >= $2 ORDER BY seq ASC LIMIT $3',
      [bot.id, offset, limit],
    )
    const updates = rows.map((row) => {
      const parsed = JSON.parse(row.body) as Record<string, unknown>
      return { update_id: Number(row.seq), ...parsed }
    })
    return c.json({
      updates,
      nextOffset: rows.length ? Number(rows[rows.length - 1]!.seq) + 1 : offset,
    })
  })

  app.post('/api/bot/answerCallbackQuery', async (c) => {
    const bot = await botAuth(c)
    if (bot instanceof Response) return bot
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['callbackQueryId', 'text']))
      return c.json({ error: 'Send the callback query id.' }, 400)
    if (!isId(body.callbackQueryId))
      return c.json({ error: 'Send the callback query id.' }, 400)
    // The answer is delivered to the user through their open socket.
    hub.push([bot.owner_id], {
      type: 'bot.callback.answer',
      callbackQueryId: body.callbackQueryId,
      text: typeof body.text === 'string' ? body.text.slice(0, 500) : null,
    })
    return c.json({ ok: true })
  })

  /* ------------------------------------------------ User callback buttons */
  app.post('/api/messages/:id/callback', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const row = await getMessageRow(db, c.req.param('id'))
    if (!row || row.deleted_at !== null)
      return c.json({ error: 'Message not found.' }, 404)
    const membership = await getMembership(db, row.chat_id, session.user.id)
    if (!membership || membership.chat.kind === FCHAT_KIND)
      return c.json({ error: 'Message not found.' }, 404)
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['data']) || typeof body.data !== 'string')
      return c.json({ error: 'Send the button data.' }, 400)
    const markup = row.reply_markup ? (JSON.parse(row.reply_markup) as Record<string, unknown>) : null
    const buttons = markup && Array.isArray(markup.inline_keyboard)
      ? (markup.inline_keyboard as unknown[])
      : []
    let found = false
    for (const line of buttons) {
      if (!Array.isArray(line)) continue
      for (const button of line) {
        if (button && typeof button === 'object' && (button as { callback_data?: unknown }).callback_data === body.data)
          found = true
      }
    }
    if (!found) return c.json({ error: 'Button not found.' }, 400)
    const callbackQueryId = crypto.randomUUID()
    const message = await getHydratedMessage(core, session.user.id, row.id)
    await deliverBotUpdates(core, {
      type: 'callback_query',
      callbackQueryId,
      from: { id: session.user.id, displayName: session.user.displayName },
      chatId: row.chat_id,
      data: body.data,
      message,
    })
    return c.json({ ok: true, callbackQueryId }, 201)
  })
}
