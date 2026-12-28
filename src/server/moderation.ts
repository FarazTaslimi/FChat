import type { Membership } from './chats'
import type { Core } from './media'

export async function logModeration(
  core: Core,
  entry: {
    chatId: string
    actorId: string
    targetUserId?: string | null
    action: string
    details?: string | null
    now?: number
  },
): Promise<void> {
  await core.db.run(
    `INSERT INTO moderation_log (id, chat_id, actor_id, target_user_id, action, details, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      crypto.randomUUID(),
      entry.chatId,
      entry.actorId,
      entry.targetUserId ?? null,
      entry.action,
      entry.details ?? null,
      entry.now ?? Date.now(),
    ],
  )
}

export type ModerationResult = {
  blocked: boolean
  error?: string
  code?: string
  /** true when the filter action muted, banned or logged something. */
  action?: string
}

/**
 * Checks restrictions, slow mode and keyword filters before a member posts.
 * Owners and admins are exempt from slow mode and keyword filters.
 */
export async function checkChatModeration(
  core: Core,
  membership: Membership,
  senderId: string,
  body: string,
  now = Date.now(),
): Promise<ModerationResult> {
  const chat = membership.chat
  if (
    membership.restrictedUntil &&
    membership.restrictedUntil > now &&
    membership.role === 'member'
  ) {
    const until = new Date(membership.restrictedUntil).toISOString()
    return {
      blocked: true,
      code: 'restricted',
      error: `You are restricted in this chat until ${until}.`,
    }
  }
  const isStaff = membership.role === 'owner' || membership.role === 'admin'
  if (
    !isStaff &&
    chat.kind === 'group' &&
    chat.slow_mode_seconds > 0 &&
    membership.lastSentAt &&
    now - membership.lastSentAt < chat.slow_mode_seconds * 1000
  ) {
    const wait = Math.ceil(
      (chat.slow_mode_seconds * 1000 - (now - membership.lastSentAt)) / 1000,
    )
    return {
      blocked: true,
      code: 'slow_mode',
      error: `Slow mode is on. Wait ${wait} seconds before you send another message.`,
    }
  }
  if (isStaff || !body) return { blocked: false }
  const filters = await core.db.query<{ id: string; keyword: string; action: string }>(
    'SELECT id, keyword, action FROM chat_filters WHERE chat_id = $1',
    [chat.id],
  )
  if (filters.length === 0) return { blocked: false }
  const lower = body.toLowerCase()
  const matched = filters.find((filter) => lower.includes(filter.keyword.toLowerCase()))
  if (!matched) return { blocked: false }
  await logModeration(core, {
    chatId: chat.id,
    actorId: senderId,
    targetUserId: senderId,
    action: `filter:${matched.action}`,
    details: matched.keyword,
    now,
  })
  if (matched.action === 'flag') return { blocked: false, action: 'flag' }
  if (matched.action === 'mute') {
    await core.db.run(
      'UPDATE chat_members SET restricted_until = $1 WHERE chat_id = $2 AND user_id = $3',
      [now + 60 * 60_000, chat.id, senderId],
    )
    return {
      blocked: true,
      code: 'filtered',
      error: 'This message is not allowed in this chat. You are muted for 1 hour.',
    }
  }
  if (matched.action === 'ban') {
    await core.db.run(
      `DELETE FROM chat_members WHERE chat_id = $1 AND user_id = $2`,
      [chat.id, senderId],
    )
    await core.db.run(
      `INSERT INTO chat_bans (chat_id, user_id, created_at, until, reason, banned_by)
       VALUES ($1, $2, $3, NULL, $4, $5) ON CONFLICT (chat_id, user_id) DO NOTHING`,
      [chat.id, senderId, now, `Filter: ${matched.keyword}`, 'filter'],
    )
    return {
      blocked: true,
      code: 'filtered',
      error: 'This message is not allowed in this chat. You are banned.',
    }
  }
  return {
    blocked: true,
    code: 'filtered',
    error: 'This message is not allowed in this chat.',
  }
}

/** Records that the member sent a message (for slow mode). */
export async function touchLastSent(
  core: Core,
  chatId: string,
  userId: string,
  now = Date.now(),
): Promise<void> {
  await core.db.run(
    'UPDATE chat_members SET last_sent_at = $1 WHERE chat_id = $2 AND user_id = $3',
    [now, chatId, userId],
  )
}
