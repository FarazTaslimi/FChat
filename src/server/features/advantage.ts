import {
  canPostMessage,
  FCHAT_KIND,
  getChatRow,
  getMembership,
  sendMessage,
} from '../chats'
import type { FeatureContext } from '../feature-context'
import {
  cleanOptionalText,
  cleanText,
  isId,
  onlyKeys,
  parseBody,
  readIdList,
  readInt,
} from '../http'
import { afterNewMessage } from '../message-hooks'

const DEVICE_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,100}$/
const E2EE_FEATURES = [
  'summarize',
  'translate',
  'transcribe',
  'smart-replies',
  'rewrite',
  'correct',
  'search',
  'assistant',
]

function jsonPreview(value: Record<string, unknown>): string {
  return JSON.stringify(value)
}

export function registerAdvantageFeatures(ctx: FeatureContext): void {
  const { app, core, hub } = ctx
  const { db } = core

  /* ------------------------------------------------ Open meta / no phone */
  function about() {
    return {
      name: 'FChat',
      phoneRequired: false,
      emailOnly: true,
      selfHost: true,
      e2ee: true,
      e2eeDefault: true,
      freeFeatures: true,
      openExport: true,
      privacyMode: true,
      businessInbox: true,
      supportedAuth: ['email'],
      ai: {
        available: Boolean(core.config.aiBaseUrl && core.config.aiApiKey && core.config.aiModel),
        free: true,
        features: E2EE_FEATURES,
      },
      push: {
        available: Boolean(core.config.fcmServiceAccount),
        free: true,
      },
      turn: {
        available: Boolean(
          core.config.turnUrl &&
            (core.config.turnSecret ||
              (core.config.turnUsername && core.config.turnCredential)),
        ),
      },
      qrLogin: true,
      e2eeAlgorithms: ['x25519-aes256-gcm', 'x25519-chacha20-poly1305'],
    }
  }

  app.get('/api/about', (c) => c.json(about()))
  app.get('/api/features', (c) => c.json({ features: about() }))
  app.get('/api/auth/options', (c) =>
    c.json({ methods: ['email'], phoneRequired: false, emailOnly: true }),
  )

  /* ------------------------------------------------ E2EE keys / backup */
  type KeyRow = {
    id: string
    user_id: string
    device_id: string
    label: string | null
    public_key: string
    encrypted_private_key: string | null
    created_at: number
    updated_at: number
  }

  function mapKey(row: KeyRow, includePrivate: boolean) {
    return {
      id: row.id,
      userId: row.user_id,
      deviceId: row.device_id,
      label: row.label,
      publicKey: row.public_key,
      ...(includePrivate ? { encryptedPrivateKey: row.encrypted_private_key } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  app.get('/api/e2ee/status', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const keys = await db.one<{ count: number }>(
      'SELECT COUNT(*) AS count FROM e2ee_keys WHERE user_id = $1',
      [session.user.id],
    )
    const backup = await db.one<{ found: number }>(
      'SELECT 1 AS found FROM e2ee_backups WHERE user_id = $1',
      [session.user.id],
    )
    const prefs = await db.one<{ e2ee_default: boolean }>(
      'SELECT e2ee_default FROM users WHERE id = $1',
      [session.user.id],
    )
    return c.json({
      available: true,
      default: prefs?.e2ee_default !== false,
      devices: Number(keys?.count ?? 0),
      backup: Boolean(backup),
      algorithms: ['x25519-aes256-gcm', 'x25519-chacha20-poly1305'],
    })
  })

  app.get('/api/e2ee/keys', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const includePrivate = c.req.query('includePrivate') === '1' || c.req.query('includePrivate') === 'true'
    const rows = await db.query<KeyRow>(
      `SELECT id, user_id, device_id, label, public_key, encrypted_private_key, created_at, updated_at
       FROM e2ee_keys WHERE user_id = $1 ORDER BY created_at ASC`,
      [session.user.id],
    )
    return c.json({ keys: rows.map((row) => mapKey(row, includePrivate)) })
  })

  app.put('/api/e2ee/keys', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const body = parseBody(await c.req.json().catch(() => null))
    if (
      !body ||
      !onlyKeys(body, ['deviceId', 'label', 'publicKey', 'encryptedPrivateKey']) ||
      typeof body.deviceId !== 'string' ||
      !DEVICE_ID_PATTERN.test(body.deviceId)
    )
      return c.json({ error: 'Send a valid deviceId and public key.' }, 400)
    if (
      typeof body.publicKey !== 'string' ||
      body.publicKey.length < 16 ||
      body.publicKey.length > 8000
    )
      return c.json({ error: 'Send a valid public key.' }, 400)
    let encryptedPrivateKey: string | null = null
    if (body.encryptedPrivateKey !== undefined && body.encryptedPrivateKey !== null) {
      if (
        typeof body.encryptedPrivateKey !== 'string' ||
        body.encryptedPrivateKey.length === 0 ||
        body.encryptedPrivateKey.length > 48_000
      )
        return c.json({ error: 'Send a valid encrypted private key.' }, 400)
      encryptedPrivateKey = body.encryptedPrivateKey
    }
    let label: string | null = null
    if (body.label !== undefined && body.label !== null) {
      const parsed = cleanOptionalText(body.label, 60)
      if (parsed === undefined) return c.json({ error: 'Keep the device label under 60 characters.' }, 400)
      label = parsed
    }
    const now = Date.now()
    const existing = await db.one<KeyRow>(
      'SELECT id, user_id, device_id, label, public_key, encrypted_private_key, created_at, updated_at FROM e2ee_keys WHERE user_id = $1 AND device_id = $2',
      [session.user.id, body.deviceId],
    )
    if (existing) {
      await db.run(
        `UPDATE e2ee_keys SET public_key = $1, encrypted_private_key = COALESCE($2, encrypted_private_key),
           label = COALESCE($3, label), updated_at = $4 WHERE id = $5`,
        [body.publicKey, encryptedPrivateKey, label, now, existing.id],
      )
      const updated = (await db.one<KeyRow>(
        'SELECT id, user_id, device_id, label, public_key, encrypted_private_key, created_at, updated_at FROM e2ee_keys WHERE id = $1',
        [existing.id],
      ))!
      return c.json({ key: mapKey(updated, false) })
    }
    const count = await db.one<{ count: number }>(
      'SELECT COUNT(*) AS count FROM e2ee_keys WHERE user_id = $1',
      [session.user.id],
    )
    if (Number(count?.count ?? 0) >= 20)
      return c.json({ error: 'You can register up to 20 devices.' }, 400)
    const id = crypto.randomUUID()
    await db.run(
      `INSERT INTO e2ee_keys (id, user_id, device_id, label, public_key, encrypted_private_key, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $7)`,
      [id, session.user.id, body.deviceId, label, body.publicKey, encryptedPrivateKey, now],
    )
    const created = (await db.one<KeyRow>(
      'SELECT id, user_id, device_id, label, public_key, encrypted_private_key, created_at, updated_at FROM e2ee_keys WHERE id = $1',
      [id],
    ))!
    return c.json({ key: mapKey(created, false) }, 201)
  })

  app.delete('/api/e2ee/keys/:deviceId', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    await db.run('DELETE FROM e2ee_keys WHERE user_id = $1 AND device_id = $2', [
      session.user.id,
      c.req.param('deviceId'),
    ])
    return c.json({ ok: true })
  })

  app.get('/api/e2ee/keys/user/:userId', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const targetId = c.req.param('userId')
    if (!isId(targetId)) return c.json({ error: 'Send a valid user.' }, 400)
    const target = await db.one<{ id: string }>('SELECT id FROM users WHERE id = $1', [targetId])
    if (!target) return c.json({ error: 'User not found.' }, 404)
    const blocked = await db.one<{ found: number }>(
      `SELECT 1 AS found FROM blocks
       WHERE (blocker_id = $1 AND blocked_id = $2) OR (blocker_id = $2 AND blocked_id = $1) LIMIT 1`,
      [session.user.id, targetId],
    )
    if (blocked) return c.json({ keys: [] })
    const rows = await db.query<KeyRow>(
      `SELECT id, user_id, device_id, label, public_key, encrypted_private_key, created_at, updated_at
       FROM e2ee_keys WHERE user_id = $1 ORDER BY created_at ASC`,
      [targetId],
    )
    return c.json({ keys: rows.map((row) => mapKey(row, false)) })
  })

  app.get('/api/e2ee/backup', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const row = await db.one<{
      payload: string
      salt: string | null
      iv: string | null
      version: number
      updated_at: number
    }>(
      'SELECT payload, salt, iv, version, updated_at FROM e2ee_backups WHERE user_id = $1',
      [session.user.id],
    )
    return c.json({
      backup: row
        ? {
            payload: row.payload,
            salt: row.salt,
            iv: row.iv,
            version: row.version,
            updatedAt: row.updated_at,
          }
        : null,
    })
  })

  app.put('/api/e2ee/backup', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const body = parseBody(await c.req.json().catch(() => null))
    if (
      !body ||
      !onlyKeys(body, ['payload', 'salt', 'iv', 'version']) ||
      typeof body.payload !== 'string' ||
      body.payload.length === 0 ||
      body.payload.length > 200_000
    )
      return c.json({ error: 'Send an encrypted key backup.' }, 400)
    let salt: string | null = null
    let iv: string | null = null
    if (body.salt !== undefined && body.salt !== null) {
      salt = cleanOptionalText(body.salt, 500) ?? null
      if (salt === undefined) return c.json({ error: 'Send a valid salt.' }, 400)
    }
    if (body.iv !== undefined && body.iv !== null) {
      iv = cleanOptionalText(body.iv, 500) ?? null
      if (iv === undefined) return c.json({ error: 'Send a valid iv.' }, 400)
    }
    const version = readInt(body.version ?? 1, 1, 100) ?? 1
    const now = Date.now()
    await db.run(
      `INSERT INTO e2ee_backups (user_id, payload, salt, iv, version, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (user_id) DO UPDATE SET payload = $2, salt = $3, iv = $4, version = $5, updated_at = $6`,
      [session.user.id, body.payload, salt, iv, version, now],
    )
    return c.json({ ok: true, updatedAt: now })
  })

  app.delete('/api/e2ee/backup', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    await db.run('DELETE FROM e2ee_backups WHERE user_id = $1', [session.user.id])
    return c.json({ ok: true })
  })

  /* ------------------------------------------------ AI status */
  app.get('/api/ai/status', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    return c.json({
      available: Boolean(core.config.aiBaseUrl && core.config.aiApiKey && core.config.aiModel),
      model: core.config.aiBaseUrl && core.config.aiModel ? core.config.aiModel : null,
      free: true,
      features: E2EE_FEATURES,
    })
  })

  /* ------------------------------------------------ Business inbox */
  type LabelRow = { id: string; owner_id: string; name: string; color: string | null; created_at: number }
  const LABEL_COLUMNS = 'id, owner_id, name, color, created_at'

  function mapLabel(row: LabelRow) {
    return { id: row.id, name: row.name, color: row.color, createdAt: row.created_at }
  }

  app.get('/api/business/labels', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const rows = await db.query<LabelRow>(
      `SELECT ${LABEL_COLUMNS} FROM business_labels WHERE owner_id = $1 ORDER BY created_at ASC`,
      [session.user.id],
    )
    return c.json({ labels: rows.map(mapLabel) })
  })

  app.post('/api/business/labels', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['name', 'color'])) return c.json({ error: 'Send a label name.' }, 400)
    const name = cleanText(body.name, 1, 30)
    if (!name) return c.json({ error: 'Use 1 to 30 characters for the label name.' }, 400)
    let color: string | null = null
    if (body.color !== undefined && body.color !== null) {
      const parsed = cleanOptionalText(body.color, 20)
      if (parsed === undefined) return c.json({ error: 'Send a short label color.' }, 400)
      color = parsed
    }
    const count = await db.one<{ count: number }>(
      'SELECT COUNT(*) AS count FROM business_labels WHERE owner_id = $1',
      [session.user.id],
    )
    if (Number(count?.count ?? 0) >= 50)
      return c.json({ error: 'You can create up to 50 labels.' }, 400)
    const existing = await db.one<{ id: string }>(
      'SELECT id FROM business_labels WHERE owner_id = $1 AND name = $2',
      [session.user.id, name],
    )
    if (existing) return c.json({ error: 'You already have a label with this name.' }, 409)
    const id = crypto.randomUUID()
    const now = Date.now()
    await db.run(
      'INSERT INTO business_labels (id, owner_id, name, color, created_at) VALUES ($1, $2, $3, $4, $5)',
      [id, session.user.id, name, color, now],
    )
    return c.json({ label: { id, name, color, createdAt: now } }, 201)
  })

  app.patch('/api/business/labels/:id', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const row = await db.one<LabelRow>(
      `SELECT ${LABEL_COLUMNS} FROM business_labels WHERE id = $1 AND owner_id = $2`,
      [c.req.param('id'), session.user.id],
    )
    if (!row) return c.json({ error: 'Label not found.' }, 404)
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['name', 'color']) || Object.keys(body).length === 0)
      return c.json({ error: 'Send a new label name or color.' }, 400)
    let name = row.name
    if (body.name !== undefined) {
      const parsed = cleanText(body.name, 1, 30)
      if (!parsed) return c.json({ error: 'Use 1 to 30 characters for the label name.' }, 400)
      name = parsed
      if (name !== row.name) {
        const taken = await db.one<{ id: string }>(
          'SELECT id FROM business_labels WHERE owner_id = $1 AND name = $2 AND id != $3',
          [session.user.id, name, row.id],
        )
        if (taken) return c.json({ error: 'You already have a label with this name.' }, 409)
      }
    }
    let color = row.color
    if (body.color !== undefined) {
      if (body.color === null) color = null
      else {
        const parsed = cleanOptionalText(body.color, 20)
        if (parsed === undefined) return c.json({ error: 'Send a short label color.' }, 400)
        color = parsed
      }
    }
    await db.run('UPDATE business_labels SET name = $1, color = $2 WHERE id = $3', [name, color, row.id])
    return c.json({ label: { id: row.id, name, color, createdAt: row.created_at } })
  })

  app.delete('/api/business/labels/:id', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const row = await db.one<{ id: string }>(
      'SELECT id FROM business_labels WHERE id = $1 AND owner_id = $2',
      [c.req.param('id'), session.user.id],
    )
    if (!row) return c.json({ error: 'Label not found.' }, 404)
    await db.run('DELETE FROM business_chat_labels WHERE label_id = $1', [row.id])
    await db.run('DELETE FROM business_labels WHERE id = $1', [row.id])
    return c.json({ ok: true })
  })

  app.get('/api/business/chats/:chatId/labels', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('chatId')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    const rows = await db.query<LabelRow>(
      `SELECT bl.id, bl.owner_id, bl.name, bl.color, bl.created_at
       FROM business_chat_labels bcl JOIN business_labels bl ON bl.id = bcl.label_id
       WHERE bcl.chat_id = $1 AND bl.owner_id = $2 ORDER BY bl.created_at ASC`,
      [chatId, session.user.id],
    )
    return c.json({ labels: rows.map(mapLabel) })
  })

  app.put('/api/business/chats/:chatId/labels', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.param('chatId')
    const membership = await getMembership(db, chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['labelIds'])) return c.json({ error: 'Send the label ids.' }, 400)
    const labelIds = body.labelIds === null ? [] : readIdList(body.labelIds, 50)
    if (!labelIds) return c.json({ error: 'Send the label ids.' }, 400)
    const own = await db.query<{ id: string }>(
      'SELECT id FROM business_labels WHERE owner_id = $1',
      [session.user.id],
    )
    const ownIds = new Set(own.map((row) => row.id))
    for (const id of labelIds) {
      if (!ownIds.has(id)) return c.json({ error: 'Label not found.' }, 404)
    }
    const mine = await db.query<{ label_id: string }>(
      `SELECT bcl.label_id FROM business_chat_labels bcl
       JOIN business_labels bl ON bl.id = bcl.label_id
       WHERE bcl.chat_id = $1 AND bl.owner_id = $2`,
      [chatId, session.user.id],
    )
    for (const row of mine) {
      await db.run('DELETE FROM business_chat_labels WHERE label_id = $1 AND chat_id = $2', [
        row.label_id,
        chatId,
      ])
    }
    for (const id of labelIds) {
      await db.run(
        'INSERT INTO business_chat_labels (label_id, chat_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
        [id, chatId],
      )
    }
    const rows = await db.query<LabelRow>(
      `SELECT bl.id, bl.owner_id, bl.name, bl.color, bl.created_at
       FROM business_chat_labels bcl JOIN business_labels bl ON bl.id = bcl.label_id
       WHERE bcl.chat_id = $1 AND bl.owner_id = $2 ORDER BY bl.created_at ASC`,
      [chatId, session.user.id],
    )
    return c.json({ labels: rows.map(mapLabel) })
  })

  app.get('/api/business/inbox', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const archived = c.req.query('archived') ?? 'exclude'
    if (!['exclude', 'only', 'include'].includes(archived))
      return c.json({ error: 'archived must be exclude, only or include.' }, 400)
    const now = Date.now()
    const where: string[] = ["c.kind = 'direct'", 'cm.user_id = $1']
    if (archived === 'exclude') where.push('cm.archived = FALSE')
    if (archived === 'only') where.push('cm.archived = TRUE')
    const chats = await db.query<{
      id: string
      updated_at: number
      archived: boolean
      pinned: boolean
      last_read_at: number
    }>(
      `SELECT c.id, c.updated_at, cm.archived, cm.pinned, cm.last_read_at
       FROM chat_members cm JOIN chats c ON c.id = cm.chat_id
       WHERE ${where.join(' AND ')}
       ORDER BY c.updated_at DESC, c.id DESC LIMIT 100`,
      [session.user.id],
    )
    const items = []
    for (const chat of chats) {
      const peer = await db.one<{
        user_id: string
        display_name: string | null
        username: string | null
      }>(
        `SELECT cm.user_id, COALESCE(u.display_name, b.name) AS display_name,
                COALESCE(u.username, b.username) AS username
         FROM chat_members cm
         LEFT JOIN users u ON u.id = cm.user_id
         LEFT JOIN bots b ON b.id = cm.user_id
         WHERE cm.chat_id = $1 AND cm.user_id != $2 LIMIT 1`,
        [chat.id, session.user.id],
      )
      const last = await db.one<{ body: string; kind: string; created_at: number }>(
        `SELECT body, kind, created_at FROM messages
         WHERE chat_id = $1 AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > $2)
         ORDER BY seq DESC LIMIT 1`,
        [chat.id, now],
      )
      const unread = await db.one<{ count: number }>(
        `SELECT COUNT(*) AS count FROM messages
         WHERE chat_id = $1 AND created_at > $2 AND sender_id != $3 AND deleted_at IS NULL
           AND (expires_at IS NULL OR expires_at > $4)`,
        [chat.id, chat.last_read_at, session.user.id, now],
      )
      const labels = await db.query<LabelRow>(
        `SELECT bl.id, bl.owner_id, bl.name, bl.color, bl.created_at
         FROM business_chat_labels bcl JOIN business_labels bl ON bl.id = bcl.label_id
         WHERE bcl.chat_id = $1 AND bl.owner_id = $2 ORDER BY bl.created_at ASC`,
        [chat.id, session.user.id],
      )
      items.push({
        chatId: chat.id,
        peer: peer
          ? {
              id: peer.user_id,
              displayName: peer.display_name ?? 'User',
              username: peer.username,
            }
          : null,
        lastMessage: last?.body ?? null,
        lastMessageKind: last?.kind ?? null,
        lastMessageAt: last?.created_at ?? null,
        unreadCount: Number(unread?.count ?? 0),
        archived: Boolean(chat.archived),
        pinned: Boolean(chat.pinned),
        labels: labels.map(mapLabel),
        updatedAt: chat.updated_at,
      })
    }
    return c.json({ items })
  })

  /* ------------------------------------------------ Story / post cross-share */
  type Target = { chatId: string; chat: NonNullable<Awaited<ReturnType<typeof getChatRow>>> }
  async function resolveTargets(
    userId: string,
    rawChatIds: unknown,
  ): Promise<{ targets: Target[] } | { error: string; status: 400 | 403 | 404 }> {
    const ids = readIdList(rawChatIds, 10)
    if (!ids || ids.length === 0)
      return { error: 'Choose 1 to 10 chats to share to.', status: 400 }
    const targets: Target[] = []
    for (const chatId of ids) {
      const membership = await getMembership(db, chatId, userId)
      if (!membership) return { error: 'Chat not found.', status: 404 }
      if (membership.chat.kind === FCHAT_KIND)
        return { error: 'You cannot share to FChat.', status: 403 }
      if (!canPostMessage(membership))
        return { error: 'You cannot post in this channel.', status: 403 }
      targets.push({ chatId, chat: membership.chat })
    }
    return { targets }
  }

  async function shareToChats(
    userId: string,
    senderName: string,
    targets: Target[],
    bodyText: string,
    preview: Record<string, unknown>,
    now: number,
  ) {
    const messages = []
    for (const target of targets) {
      const row = await sendMessage(
        core,
        target.chat,
        userId,
        {
          body: bodyText,
          kind: 'text',
          mediaId: null,
          replyToId: null,
          clientId: null,
          forwardedFromId: null,
          preview: jsonPreview(preview),
        },
        now,
      )
      const hydrated = await afterNewMessage(core, hub, {
        chat: target.chat,
        row,
        senderName,
        now,
        skipBusiness: true,
      })
      messages.push({ chatId: target.chatId, message: hydrated! })
    }
    return messages
  }

  app.post('/api/stories/:id/share', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const story = await db.one<{
      id: string
      user_id: string
      caption: string
      audience: string
      expires_at: number
      deleted_at: number | null
    }>(
      'SELECT id, user_id, caption, audience, expires_at, deleted_at FROM stories WHERE id = $1',
      [c.req.param('id')],
    )
    const now = Date.now()
    if (!story || story.deleted_at !== null || (story.expires_at <= now && story.user_id !== session.user.id))
      return c.json({ error: 'Story not found.' }, 404)
    if (story.user_id !== session.user.id && story.audience !== 'public')
      return c.json({ error: 'Story not found.' }, 404)
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['chatIds', 'comment']))
      return c.json({ error: 'Send the chats to share to.' }, 400)
    const resolved = await resolveTargets(session.user.id, body.chatIds)
    if ('error' in resolved) return c.json({ error: resolved.error }, resolved.status)
    let comment = ''
    if (body.comment !== undefined && body.comment !== null) {
      const parsed = cleanText(body.comment, 0, 500)
      if (parsed === null) return c.json({ error: 'Keep the comment under 500 characters.' }, 400)
      comment = parsed
    }
    const author = await db.one<{ display_name: string | null; username: string | null }>(
      'SELECT display_name, username FROM users WHERE id = $1',
      [story.user_id],
    )
    const username = author?.username ?? null
    const text = comment || `Shared a story${username ? ` from @${username}` : ''}`
    const messages = await shareToChats(
      session.user.id,
      session.user.displayName ?? 'User',
      resolved.targets,
      text,
      {
        type: 'story',
        storyId: story.id,
        userId: story.user_id,
        username,
        caption: story.caption.slice(0, 200),
        expiresAt: story.expires_at,
      },
      now,
    )
    for (const item of messages) {
      await db.run(
        `INSERT INTO story_shares (id, story_id, chat_id, message_id, user_id, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [crypto.randomUUID(), story.id, item.chatId, item.message.id, session.user.id, now],
      )
    }
    return c.json({ messages: messages.map((item) => item.message) }, 201)
  })

  type PostRow = {
    id: string
    user_id: string
    body: string
    visibility: string
    deleted_at: number | null
  }

  async function canSharePost(post: PostRow, viewerId: string): Promise<boolean> {
    if (post.deleted_at !== null) return false
    if (post.user_id === viewerId) return true
    if (post.visibility === 'public') return true
    if (post.visibility === 'private') return false
    const row = await db.one<{ found: number }>(
      `SELECT 1 AS found FROM follows WHERE follower_id = $1 AND following_id = $2`,
      [viewerId, post.user_id],
    )
    const contact = await db.one<{ found: number }>(
      `SELECT 1 AS found FROM contacts WHERE owner_id = $1 AND contact_id = $2`,
      [post.user_id, viewerId],
    )
    return Boolean(row || contact)
  }

  app.post('/api/posts/:id/share', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const post = await db.one<PostRow>(
      'SELECT id, user_id, body, visibility, deleted_at FROM posts WHERE id = $1',
      [c.req.param('id')],
    )
    if (!post || !(await canSharePost(post, session.user.id)))
      return c.json({ error: 'Post not found.' }, 404)
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['chatIds', 'comment']))
      return c.json({ error: 'Send the chats to share to.' }, 400)
    const resolved = await resolveTargets(session.user.id, body.chatIds)
    if ('error' in resolved) return c.json({ error: resolved.error }, resolved.status)
    let comment = ''
    if (body.comment !== undefined && body.comment !== null) {
      const parsed = cleanText(body.comment, 0, 500)
      if (parsed === null) return c.json({ error: 'Keep the comment under 500 characters.' }, 400)
      comment = parsed
    }
    const author = await db.one<{ display_name: string | null; username: string | null }>(
      'SELECT display_name, username FROM users WHERE id = $1',
      [post.user_id],
    )
    const username = author?.username ?? null
    const text = comment || `Shared a post${username ? ` from @${username}` : ''}`
    const now = Date.now()
    const messages = await shareToChats(
      session.user.id,
      session.user.displayName ?? 'User',
      resolved.targets,
      text,
      {
        type: 'post',
        postId: post.id,
        userId: post.user_id,
        username,
        excerpt: post.body.slice(0, 200),
      },
      now,
    )
    for (const item of messages) {
      await db.run(
        `INSERT INTO post_shares (id, post_id, chat_id, message_id, user_id, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [crypto.randomUUID(), post.id, item.chatId, item.message.id, session.user.id, now],
      )
    }
    return c.json({ messages: messages.map((item) => item.message) }, 201)
  })

  app.post('/api/posts/:id/discuss', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const post = await db.one<PostRow>(
      'SELECT id, user_id, body, visibility, deleted_at FROM posts WHERE id = $1',
      [c.req.param('id')],
    )
    if (!post || !(await canSharePost(post, session.user.id)))
      return c.json({ error: 'Post not found.' }, 404)
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['chatId', 'comment']) || !isId(body.chatId))
      return c.json({ error: 'Send a chat to discuss in.' }, 400)
    const resolved = await resolveTargets(session.user.id, [body.chatId])
    if ('error' in resolved) return c.json({ error: resolved.error }, resolved.status)
    let comment = ''
    if (body.comment !== undefined && body.comment !== null) {
      const parsed = cleanText(body.comment, 0, 500)
      if (parsed === null) return c.json({ error: 'Keep the comment under 500 characters.' }, 400)
      comment = parsed
    }
    const author = await db.one<{ display_name: string | null; username: string | null }>(
      'SELECT display_name, username FROM users WHERE id = $1',
      [post.user_id],
    )
    const username = author?.username ?? null
    const now = Date.now()
    const messages = await shareToChats(
      session.user.id,
      session.user.displayName ?? 'User',
      resolved.targets,
      comment || `Let's discuss this post${username ? ` from @${username}` : ''}`,
      {
        type: 'post',
        postId: post.id,
        userId: post.user_id,
        username,
        excerpt: post.body.slice(0, 200),
      },
      now,
    )
    const first = messages[0]!
    await db.run(
      `INSERT INTO post_shares (id, post_id, chat_id, message_id, user_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [crypto.randomUUID(), post.id, first.chatId, first.message.id, session.user.id, now],
    )
    return c.json({ message: first.message, chatId: first.chatId }, 201)
  })

  /* ------------------------------------------------ FChat + public feed */
  app.get('/api/fchat/stream', async (c) => {
    const session = await ctx.account(c)
    if (session instanceof Response) return session
    const limitRaw = Number(c.req.query('limit'))
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(50, Math.floor(limitRaw)) : 20
    const beforeRaw = Number(c.req.query('before'))
    const before = Number.isFinite(beforeRaw) && beforeRaw > 0 ? beforeRaw : null
    const fchatChat = await db.one<{ id: string }>(
      `SELECT c.id FROM chat_members cm JOIN chats c ON c.id = cm.chat_id
       WHERE cm.user_id = $1 AND c.kind = $2 LIMIT 1`,
      [session.user.id, FCHAT_KIND],
    )
    const fchatRows = fchatChat
      ? await db.query<{
          id: string
          body: string
          kind: string
          created_at: number
          preview: string | null
        }>(
          `SELECT id, body, kind, created_at, preview FROM messages
           WHERE chat_id = $1 AND deleted_at IS NULL
             AND ($2::double precision IS NULL OR created_at < $2)
           ORDER BY created_at DESC, seq DESC LIMIT $3`,
          [fchatChat.id, before, limit],
        )
      : []
    const postRows = await db.query<{
      id: string
      user_id: string
      body: string
      created_at: number
      display_name: string | null
      username: string | null
      likes_count: number
      comments_count: number
      reposts_count: number
    }>(
      `SELECT p.id, p.user_id, p.body, p.created_at, u.display_name, u.username,
              (SELECT COUNT(*) FROM post_likes pl WHERE pl.post_id = p.id) AS likes_count,
              (SELECT COUNT(*) FROM post_comments pc WHERE pc.post_id = p.id AND pc.deleted_at IS NULL) AS comments_count,
              (SELECT COUNT(*) FROM posts r WHERE r.repost_of = p.id AND r.deleted_at IS NULL) AS reposts_count
       FROM posts p LEFT JOIN users u ON u.id = p.user_id
       WHERE p.deleted_at IS NULL AND p.visibility = 'public'
         AND NOT EXISTS (
           SELECT 1 FROM blocks b
           WHERE (b.blocker_id = $1 AND b.blocked_id = p.user_id)
              OR (b.blocker_id = p.user_id AND b.blocked_id = $1)
         )
         AND ($2::double precision IS NULL OR p.created_at < $2)
       ORDER BY p.created_at DESC LIMIT $3`,
      [session.user.id, before, limit],
    )
    type StreamItem = { id: string; type: 'fchat' | 'post'; createdAt: number; [key: string]: unknown }
    const items: StreamItem[] = []
    for (const row of fchatRows) {
      let preview: unknown = null
      if (row.preview) {
        try {
          preview = JSON.parse(row.preview)
        } catch {
          preview = null
        }
      }
      items.push({
        id: row.id,
        type: 'fchat',
        body: row.body,
        kind: row.kind,
        senderName: 'FChat',
        preview,
        createdAt: row.created_at,
      })
    }
    for (const row of postRows) {
      items.push({
        id: row.id,
        type: 'post',
        body: row.body,
        author: {
          id: row.user_id,
          displayName: row.display_name ?? 'User',
          username: row.username,
        },
        likesCount: Number(row.likes_count),
        commentsCount: Number(row.comments_count),
        repostsCount: Number(row.reposts_count),
        createdAt: row.created_at,
      })
    }
    items.sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1))
    const page = items.slice(0, limit)
    return c.json({
      items: page,
      nextBefore: page.length ? page[page.length - 1]!.createdAt : null,
    })
  })
}
