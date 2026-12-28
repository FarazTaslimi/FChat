import { deleteInactiveAccounts } from './account-purge'
import {
  addFchatMessage,
  canPostMessage,
  deleteMessageById,
  getMembership,
  listChatMemberIds,
  MESSAGE_COLUMNS,
  sendMessage,
} from './chats'
import type { MessageKind } from './config'
import type { Db } from './db'
import type { Core } from './media'
import { releaseMediaIfUnused } from './media'
import { afterNewMessage } from './message-hooks'
import type { Hub } from './realtime'

/** Deletes messages past their auto-delete / self-destruct time. */
export async function cleanupExpiredMessages(
  core: Core,
  hub: Hub,
  now = Date.now(),
): Promise<number> {
  const rows = await core.db.query<{ id: string; chat_id: string }>(
    `SELECT id, chat_id FROM messages
     WHERE deleted_at IS NULL AND expires_at IS NOT NULL AND expires_at <= $1
     LIMIT 200`,
    [now],
  )
  const chats = new Set<string>()
  for (const row of rows) {
    await deleteMessageById(core, row.id, row.chat_id, now)
    chats.add(row.chat_id)
  }
  for (const chatId of chats) {
    const members = await listChatMemberIds(core.db, chatId)
    hub.push(members, { type: 'chat.refresh', chatId })
  }
  return rows.length
}

/** Sends scheduled messages whose time has come. */
export async function deliverDueScheduledMessages(
  core: Core,
  hub: Hub,
  now = Date.now(),
): Promise<number> {
  const due = await core.db.query<{
    id: string
    chat_id: string
    sender_id: string
    kind: MessageKind
    body: string
    media_id: string | null
    reply_to_id: string | null
    client_id: string | null
    silent: boolean
    topic_id: string | null
  }>(
    `SELECT id, chat_id, sender_id, kind, body, media_id, reply_to_id, client_id,
            silent, topic_id FROM scheduled_messages
     WHERE sent_at IS NULL AND cancelled_at IS NULL AND scheduled_for <= $1
     ORDER BY scheduled_for ASC LIMIT 50`,
    [now],
  )
  let sent = 0
  for (const item of due) {
    const membership = await getMembership(core.db, item.chat_id, item.sender_id)
    if (!membership || membership.chat.kind === 'fchat') {
      await core.db.run(
        'UPDATE scheduled_messages SET cancelled_at = $1 WHERE id = $2',
        [now, item.id],
      )
      continue
    }
    if (!canPostMessage(membership)) {
      await core.db.run(
        'UPDATE scheduled_messages SET cancelled_at = $1 WHERE id = $2',
        [now, item.id],
      )
      continue
    }
    if (item.media_id) {
      const media = await core.db.one<{ id: string; status: string; expires_at: number | null; deleted_at: number | null }>(
        'SELECT id, status, expires_at, deleted_at FROM media WHERE id = $1',
        [item.media_id],
      )
      if (
        !media ||
        media.status === 'deleted' ||
        media.deleted_at !== null ||
        (media.expires_at !== null && media.expires_at <= now)
      ) {
        await core.db.run(
          'UPDATE scheduled_messages SET cancelled_at = $1 WHERE id = $2',
          [now, item.id],
        )
        continue
      }
    }
    let topicId = item.topic_id
    if (topicId) {
      const topic = await core.db.one<{ id: string }>(
        'SELECT id FROM chat_topics WHERE id = $1 AND chat_id = $2',
        [topicId, item.chat_id],
      )
      if (!topic) topicId = null
    }
    let replyToId = item.reply_to_id
    if (replyToId) {
      const target = await core.db.one<{ id: string; deleted_at: number | null }>(
        'SELECT id, deleted_at FROM messages WHERE id = $1 AND chat_id = $2',
        [replyToId, item.chat_id],
      )
      if (!target || target.deleted_at !== null) replyToId = null
    }
    try {
      const chat = membership.chat
      const row = await sendMessage(
        core,
        chat,
        item.sender_id,
        {
          body: item.body,
          kind: item.kind,
          mediaId: item.media_id,
          replyToId,
          clientId: item.client_id,
          forwardedFromId: null,
          silent: item.silent,
          topicId,
          expiresAt:
            chat.auto_delete_seconds > 0
              ? now + chat.auto_delete_seconds * 1000
              : null,
        },
        now,
      )
      await core.db.run(
        'UPDATE scheduled_messages SET sent_at = $1, message_id = $2 WHERE id = $3',
        [now, row.id, item.id],
      )
      const sender = await core.db.one<{ display_name: string | null }>(
        'SELECT display_name FROM users WHERE id = $1',
        [item.sender_id],
      )
      const discussion =
        chat.kind === 'channel' && chat.discussion_chat_id
          ? await core.db.one<Parameters<typeof sendMessage>[1]>(
              `SELECT id, user_id, kind, name, visibility, direct_key, avatar_media_id, username,
                      description, rules, slow_mode_seconds, join_approval, is_forum,
                      discussion_chat_id, welcome_message, auto_delete_seconds, created_at, updated_at
               FROM chats WHERE id = $1`,
              [chat.discussion_chat_id],
            )
          : null
      await afterNewMessage(core, hub, {
        chat,
        row,
        senderName: sender?.display_name ?? 'User',
        now,
        discussionChat: discussion ?? null,
      })
      sent += 1
    } catch {
      // Keep the row for the next run.
    }
  }
  return sent
}

/** Sends message reminders whose time has come. */
export async function sendDueReminders(
  core: Core,
  hub: Hub,
  now = Date.now(),
): Promise<number> {
  const due = await core.db.query<{
    id: string
    user_id: string
    message_id: string
    chat_id: string
  }>(
    `SELECT id, user_id, message_id, chat_id FROM message_reminders
     WHERE sent_at IS NULL AND remind_at <= $1 ORDER BY remind_at ASC LIMIT 50`,
    [now],
  )
  let sent = 0
  for (const item of due) {
    const user = await core.db.one<{ id: string; email: string }>(
      'SELECT id, email FROM users WHERE id = $1',
      [item.user_id],
    )
    if (!user) {
      await core.db.run('DELETE FROM message_reminders WHERE id = $1', [item.id])
      continue
    }
    const row = await core.db.one<{ body: string; kind: string; deleted_at: number | null }>(
      'SELECT body, kind, deleted_at FROM messages WHERE id = $1',
      [item.message_id],
    )
    const chat = await core.db.one<{ name: string; kind: string }>(
      'SELECT name, kind FROM chats WHERE id = $1',
      [item.chat_id],
    )
    const preview =
      row && row.deleted_at === null
        ? (row.body || `[${row.kind}]`).slice(0, 200)
        : 'The message was deleted.'
    const chatName = chat ? (chat.kind === 'saved' ? 'Saved Messages' : chat.name) : 'a chat'
    await addFchatMessage(
      core.db,
      user,
      `Reminder from ${chatName}: ${preview}`,
      now,
    )
    await core.db.run('UPDATE message_reminders SET sent_at = $1 WHERE id = $2', [
      now,
      item.id,
    ])
    hub.push([item.user_id], {
      type: 'reminder',
      reminderId: item.id,
      chatId: item.chat_id,
      messageId: item.message_id,
    })
    hub.push([item.user_id], { type: 'chat.refresh' })
    sent += 1
  }
  return sent
}

/** Marks expired stories deleted and frees their media. */
export async function cleanupStories(core: Core, now = Date.now()): Promise<number> {
  const rows = await core.db.query<{ id: string }>(
    `SELECT id FROM stories WHERE deleted_at IS NULL AND expires_at <= $1 LIMIT 200`,
    [now],
  )
  for (const row of rows) {
    await core.db.run('UPDATE stories SET deleted_at = $1 WHERE id = $2', [now, row.id])
    const media = await core.db.query<{ media_id: string }>(
      'SELECT media_id FROM story_media WHERE story_id = $1',
      [row.id],
    )
    for (const item of media) await releaseMediaIfUnused(core, item.media_id, now)
  }
  return rows.length
}

/** Ends old active calls and cancels past scheduled calls. */
export async function cleanupCalls(core: Core, hub: Hub, now = Date.now()): Promise<number> {
  const stale = await core.db.query<{ id: string }>(
    `SELECT id FROM calls WHERE status = 'active' AND started_at IS NOT NULL AND started_at < $1 LIMIT 100`,
    [now - 12 * 60 * 60_000],
  )
  for (const row of stale) {
    await core.db.run(
      "UPDATE calls SET status = 'ended', ended_at = COALESCE(ended_at, $1) WHERE id = $2",
      [now, row.id],
    )
    await core.db.run(
      "UPDATE call_participants SET state = 'missed' WHERE call_id = $1 AND joined_at IS NULL AND state = 'invited'",
      [row.id],
    )
    const participants = await core.db.query<{ user_id: string }>(
      'SELECT user_id FROM call_participants WHERE call_id = $1',
      [row.id],
    )
    hub.push(
      participants.map((p) => p.user_id),
      { type: 'call.ended', callId: row.id },
    )
  }
  await core.db.run(
    `UPDATE calls SET status = 'cancelled'
     WHERE status = 'scheduled' AND scheduled_for IS NOT NULL AND scheduled_for < $1`,
    [now - 24 * 60 * 60_000],
  )
  return stale.length
}

export async function runMaintenance(
  core: Core,
  hub: Hub,
  now = Date.now(),
): Promise<{
  expiredMessages: number
  scheduledSent: number
  remindersSent: number
  expiredStories: number
  endedCalls: number
}> {
  const expiredMessages = await cleanupExpiredMessages(core, hub, now)
  const scheduledSent = await deliverDueScheduledMessages(core, hub, now)
  const remindersSent = await sendDueReminders(core, hub, now)
  const expiredStories = await cleanupStories(core, now)
  const endedCalls = await cleanupCalls(core, hub, now)
  return { expiredMessages, scheduledSent, remindersSent, expiredStories, endedCalls }
}

export async function cleanupInactiveAccounts(
  core: Core,
  hub: Hub,
  now = Date.now(),
): Promise<number> {
  const deleted = await deleteInactiveAccounts(core, core.config.inactivityDays, now)
  for (const userId of deleted) hub.closeUser?.(userId)
  return deleted.length
}

export function messageColumns(): string {
  return MESSAGE_COLUMNS
}

export type { Db }
