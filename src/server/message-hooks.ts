import type { LinkPreview, Message } from '../shared/types'
import {
  getChatRow,
  getHydratedMessage,
  listChatMemberIds,
  sendMessage,
  type ChatRow,
  type MessageRow,
} from './chats'
import type { Db } from './db'
import type { Core } from './media'
import { pushChatNotification } from './push'
import type { Hub } from './realtime'

const MENTION_PATTERN = /(?:^|[^\w@])@([a-z][a-z0-9_]{2,31})/gi
const HASHTAG_PATTERN = /(?:^|[^\w#])#([\p{L}\p{N}_]{1,64})/gu
const URL_PATTERN = /https?:\/\/[^\s<>"']+/i

function isPrivateIpv4(host: string): boolean {
  const parts = host.split('.')
  if (parts.length !== 4) return false
  const nums = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : NaN))
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false
  const [a, b] = nums as [number, number, number, number]
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  return false
}

export function isPrivateHost(rawHostname: string): boolean {
  const host = rawHostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
  if (!host) return true
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true
  }
  if (isPrivateIpv4(host)) return true
  if (host.includes(':')) {
    if (host === '::' || host === '::1') return true
    if (/^(fc|fd|fe8|fe9|fea|feb)/i.test(host)) return true
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(host)
    if (mapped?.[1] && isPrivateIpv4(mapped[1])) return true
  }
  return false
}

export function validatePreviewUrl(rawUrl: string): URL | null {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  if (parsed.username || parsed.password) return null
  if (isPrivateHost(parsed.hostname)) return null
  return parsed
}

function decodeEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
}

function meta(html: string, property: string): string | null {
  const patterns = [
    new RegExp(
      `<meta[^>]+(?:property|name)=["']${property}["'][^>]+content=["']([^"']+)["']`,
      'i',
    ),
    new RegExp(
      `<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${property}["']`,
      'i',
    ),
  ]
  for (const pattern of patterns) {
    const match = pattern.exec(html)
    if (match?.[1]) return decodeEntities(match[1]).trim().slice(0, 300)
  }
  return null
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const body = response.body
  if (!body) return (await response.text()).slice(0, maxBytes)
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let total = 0
  let out = ''
  try {
    while (total < maxBytes) {
      const { value, done } = await reader.read()
      if (done || !value) break
      const slice =
        total + value.byteLength > maxBytes
          ? value.subarray(0, maxBytes - total)
          : value
      out += decoder.decode(slice, { stream: true })
      total += slice.byteLength
    }
    out += decoder.decode()
  } finally {
    await reader.cancel().catch(() => undefined)
  }
  return out
}

export async function fetchLinkPreview(url: string): Promise<LinkPreview | null> {
  try {
    let current = validatePreviewUrl(url)
    if (!current) return null
    let response: Response | null = null
    for (let hop = 0; hop <= 3; hop += 1) {
      response = await fetch(current.toString(), {
        signal: AbortSignal.timeout(4000),
        redirect: 'manual',
        headers: { 'User-Agent': 'FChatLinkPreview/1.0' },
      })
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location')
        if (!location || hop === 3) return null
        let nextUrl: URL
        try {
          nextUrl = new URL(location, current)
        } catch {
          return null
        }
        const validated = validatePreviewUrl(nextUrl.toString())
        if (!validated) return null
        current = validated
        continue
      }
      break
    }
    if (!response || !response.ok) return null
    const type = response.headers.get('content-type') ?? ''
    if (!type.toLowerCase().includes('text/html')) return null
    const html = await readBoundedText(response, 80_000)
    const title =
      meta(html, 'og:title') ??
      (() => {
        const match = /<title[^>]*>([^<]*)<\/title>/i.exec(html)
        return match?.[1] ? decodeEntities(match[1]).trim().slice(0, 300) : null
      })()
    const description =
      meta(html, 'og:description') ?? meta(html, 'description')
    const siteName = meta(html, 'og:site_name') ?? current.hostname
    let imageUrl = meta(html, 'og:image')
    if (imageUrl) {
      try {
        const resolved = new URL(imageUrl, current)
        imageUrl = validatePreviewUrl(resolved.toString())
          ? resolved.toString()
          : null
      } catch {
        imageUrl = null
      }
    }
    if (!title && !description) return null
    return {
      url: current.toString(),
      title,
      description,
      imageUrl,
      siteName,
    }
  } catch {
    return null
  }
}

/**
 * Finds @mentions and #hashtags in a message, stores them, and stores a link
 * preview for the first http(s) link. Returns the mentioned user ids.
 */
export async function enrichMessageText(
  core: Core,
  messageId: string,
  body: string,
  now = Date.now(),
): Promise<string[]> {
  const mentionedUserIds: string[] = []
  await core.db.run('DELETE FROM message_mentions WHERE message_id = $1', [messageId])
  await core.db.run('DELETE FROM message_hashtags WHERE message_id = $1', [messageId])
  if (body) {
    const usernames = new Set<string>()
    for (const match of body.matchAll(MENTION_PATTERN)) {
      const username = match[1]!.toLowerCase()
      usernames.add(username)
    }
    if (usernames.size > 0) {
      const rows = await core.db.query<{ id: string }>(
        'SELECT id FROM users WHERE username = ANY($1::text[]) AND username IS NOT NULL',
        [[...usernames]],
      )
      for (const row of rows) {
        mentionedUserIds.push(row.id)
        await core.db.run(
          `INSERT INTO message_mentions (message_id, user_id, created_at)
           VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
          [messageId, row.id, now],
        )
      }
    }
    const tags = new Set<string>()
    for (const match of body.matchAll(HASHTAG_PATTERN)) {
      const tag = match[1]!.toLowerCase().slice(0, 64)
      if (tag) tags.add(tag)
    }
    for (const tag of tags) {
      await core.db.run(
        'INSERT INTO message_hashtags (message_id, tag) VALUES ($1, $2) ON CONFLICT DO NOTHING',
        [messageId, tag],
      )
    }
  }
  const urlMatch = body ? URL_PATTERN.exec(body) : null
  if (urlMatch) {
    const preview = await fetchLinkPreview(urlMatch[0].replace(/[).,!?]+$/, ''))
    await core.db.run('UPDATE messages SET preview = $1 WHERE id = $2', [
      preview ? JSON.stringify(preview) : null,
      messageId,
    ])
  } else {
    await core.db.run('UPDATE messages SET preview = NULL WHERE id = $1', [messageId])
  }
  return mentionedUserIds
}

async function recordBotUpdate(
  db: Db,
  botId: string,
  update: Record<string, unknown>,
  webhookUrl: string | null,
  now: number,
): Promise<void> {
  await db.run(
    'INSERT INTO bot_updates (bot_id, body, created_at) VALUES ($1, $2, $3)',
    [botId, JSON.stringify(update), now],
  )
  if (!webhookUrl) return
  try {
    const response = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(update),
      signal: AbortSignal.timeout(3000),
    })
    if (response.ok) {
      // Webhook accepted: do not keep the update in the polling queue.
      await db.run(
        `DELETE FROM bot_updates WHERE bot_id = $1 AND body = $2`,
        [botId, JSON.stringify(update)],
      )
    }
  } catch {
    // Update stays in the queue. The bot can fetch it with getUpdates.
  }
}

export async function deliverBotUpdates(
  core: Core,
  event: Record<string, unknown>,
  now = Date.now(),
): Promise<void> {
  const chatId = event.chatId
  if (typeof chatId !== 'string') return
  const bots = await core.db.query<{ id: string; webhook_url: string | null }>(
    `SELECT b.id, b.webhook_url FROM chat_members cm
     JOIN bots b ON b.id = cm.user_id WHERE cm.chat_id = $1`,
    [chatId],
  )
  for (const bot of bots) {
    await recordBotUpdate(core.db, bot.id, event, bot.webhook_url, now)
  }
}

async function maybeBusinessAutoReply(
  core: Core,
  hub: Hub,
  chat: ChatRow,
  incoming: MessageRow,
  senderName: string,
  now: number,
): Promise<void> {
  if (chat.kind !== 'direct') return
  const other = await core.db.one<{
    id: string
    business_greeting: string | null
    business_away: string | null
  }>(
    `SELECT cm.user_id AS id, u.business_greeting, u.business_away
     FROM chat_members cm JOIN users u ON u.id = cm.user_id
     WHERE cm.chat_id = $1 AND cm.user_id != $2 LIMIT 1`,
    [chat.id, incoming.sender_id],
  )
  if (!other) return
  const greeting = other.business_greeting?.trim()
  const away = other.business_away?.trim()
  let reply: string | null = null
  if (greeting) {
    const previous = await core.db.one<{ count: number }>(
      'SELECT COUNT(*) AS count FROM messages WHERE chat_id = $1 AND sender_id = $2 AND deleted_at IS NULL',
      [chat.id, other.id],
    )
    if (Number(previous?.count ?? 0) === 0) reply = greeting
  }
  if (!reply) {
    const rules = await core.db.query<{ keyword: string; reply: string }>(
      'SELECT keyword, reply FROM business_auto_replies WHERE owner_id = $1 ORDER BY created_at ASC LIMIT 50',
      [other.id],
    )
    const lower = incoming.body.toLowerCase()
    const matched = rules.find((rule) => lower.includes(rule.keyword.toLowerCase()))
    if (matched) reply = matched.reply
  }
  if (!reply && away && hub.count(other.id) === 0) {
    const recent = await core.db.one<{ found: number }>(
      `SELECT 1 AS found FROM messages
       WHERE chat_id = $1 AND sender_id = $2 AND body = $3 AND created_at > $4 LIMIT 1`,
      [chat.id, other.id, away, now - 8 * 60 * 60_000],
    )
    if (!recent) reply = away
  }
  if (!reply) return
  const nowTs = Date.now()
  const row = await sendMessage(
    core,
    chat,
    other.id,
    {
      body: reply,
      kind: 'text',
      mediaId: null,
      replyToId: null,
      clientId: null,
      forwardedFromId: null,
    },
    nowTs,
  )
  await afterNewMessage(core, hub, {
    chat,
    row,
    senderName: 'Business',
    now: nowTs,
    skipBusiness: true,
    skipBots: true,
  })
}

export type AfterNewMessageOptions = {
  chat: ChatRow
  row: MessageRow
  senderName: string
  now?: number
  skipBusiness?: boolean
  skipBots?: boolean
  skipPush?: boolean
  /** When the chat row is a channel post, mirror it to this discussion chat. */
  discussionChat?: ChatRow | null
}

/**
 * Everything that happens after a message row is stored: mentions, hashtags,
 * link preview, realtime push, discussion mirror, bots, business replies and
 * offline push notifications. Returns the hydrated message.
 */
export async function afterNewMessage(
  core: Core,
  hub: Hub,
  options: AfterNewMessageOptions,
): Promise<Message | null> {
  const { chat, row, senderName } = options
  const now = options.now ?? Date.now()
  const mentioned = await enrichMessageText(core, row.id, row.body, now)
  let hydrated = await getHydratedMessage(core, row.sender_id, row.id, now)

  // Link a channel post to a comment thread in its discussion group.
  if (
    chat.kind === 'channel' &&
    chat.discussion_chat_id &&
    options.discussionChat &&
    !row.discussion_message_id
  ) {
    try {
      const mirror = await sendMessage(
        core,
        options.discussionChat,
        row.sender_id,
        {
          body: row.body,
          kind: row.kind,
          mediaId: row.media_id,
          replyToId: null,
          clientId: null,
          forwardedFromId: row.forwarded_from_id ?? row.id,
          silent: true,
          topicId: null,
          pollId: null,
          preview: row.preview,
          replyMarkup: null,
        },
        now,
      )
      await core.db.run(
        'UPDATE messages SET discussion_message_id = $1 WHERE id = $2',
        [mirror.id, row.id],
      )
      const mirrorHydrated = await getHydratedMessage(core, row.sender_id, mirror.id, now)
      if (mirrorHydrated) {
        const discussionMembers = await listChatMemberIds(core.db, options.discussionChat.id)
        hub.push(discussionMembers, {
          type: 'message.new',
          chatId: options.discussionChat.id,
          message: mirrorHydrated,
        })
      }
      hydrated = await getHydratedMessage(core, row.sender_id, row.id, now)
    } catch {
      // The comment mirror is best effort. The channel post still exists.
    }
  }

  const members = await listChatMemberIds(core.db, chat.id)
  if (hydrated) {
    hub.push(
      members.filter((id) => id !== row.sender_id),
      { type: 'message.new', chatId: chat.id, message: hydrated },
    )
    for (const userId of mentioned) {
      if (userId === row.sender_id) continue
      hub.push([userId], {
        type: 'mention',
        chatId: chat.id,
        messageId: row.id,
        message: hydrated,
      })
    }
  }

  if (!options.skipBots && hydrated) {
    await deliverBotUpdates(core, {
      type: 'message',
      chatId: chat.id,
      message: hydrated,
      senderName,
      updateId: row.seq,
    }, now)
  }

  if (!options.skipPush && hydrated) {
    const title = chat.kind === 'direct' ? '' : chat.name
    const previewBody =
      row.kind === 'text'
        ? row.body
        : row.body || `[${row.kind}]`
    await pushChatNotification(core, hub, {
      chatId: chat.id,
      chatName: title,
      senderId: row.sender_id,
      senderName,
      body: previewBody,
      previewBody,
      silent: Boolean(row.silent),
      mentionedUserIds: mentioned,
    })
  }

  if (!options.skipBusiness) {
    await maybeBusinessAutoReply(core, hub, chat, row, senderName, now)
  }
  return hydrated
}

/** Re-fetches the chat row (used after settings change). */
export async function freshChat(db: Db, chatId: string): Promise<ChatRow | null> {
  return getChatRow(db, chatId)
}
