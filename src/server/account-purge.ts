import {
  deleteChatData,
  deleteMessageById,
} from './chats'
import type { Core, MediaRow } from './media'
import { deleteMediaRecord } from './media'

/** Deletes all data of one account. Used by account delete and cleanup. */
export async function purgeAccount(
  core: Core,
  userId: string,
  now = Date.now(),
): Promise<void> {
  const { db } = core
  const owned = await db.query<{ id: string; kind: string }>(
    'SELECT id, kind FROM chats WHERE user_id = $1',
    [userId],
  )
  // Data that points at chats owned by this user, before chats are removed.
  await db.run(
    `DELETE FROM business_chat_labels
     WHERE chat_id IN (SELECT id FROM chats WHERE user_id = $1)
        OR label_id IN (SELECT id FROM business_labels WHERE owner_id = $1)`,
    [userId],
  )
  await db.run('DELETE FROM business_labels WHERE owner_id = $1', [userId])
  await db.run('DELETE FROM e2ee_keys WHERE user_id = $1', [userId])
  await db.run('DELETE FROM e2ee_backups WHERE user_id = $1', [userId])
  await db.run('DELETE FROM story_shares WHERE user_id = $1', [userId])
  await db.run('DELETE FROM post_shares WHERE user_id = $1', [userId])
  for (const chat of owned) {
    if (
      chat.kind === 'fchat' ||
      chat.kind === 'saved' ||
      chat.kind === 'group' ||
      chat.kind === 'channel' ||
      chat.kind === 'direct'
    ) {
      await deleteChatData(core, chat.id, now)
    }
  }
  const sent = await db.query<{ id: string; chat_id: string }>(
    'SELECT id, chat_id FROM messages WHERE sender_id = $1 AND deleted_at IS NULL',
    [userId],
  )
  for (const row of sent) await deleteMessageById(core, row.id, row.chat_id, now)

  const ownedChatIds = owned.map((chat) => chat.id)
  const ownedChats = 'SELECT id FROM chats WHERE user_id = $1'
  const messageIds =
    'SELECT id FROM messages WHERE sender_id = $1 OR chat_id IN (SELECT id FROM chats WHERE user_id = $1)'

  await db.run('DELETE FROM reactions WHERE user_id = $1', [userId])
  await db.run('DELETE FROM message_edits WHERE message_id IN (SELECT id FROM messages WHERE sender_id = $1)', [userId])
  await db.run('DELETE FROM message_mentions WHERE user_id = $1', [userId])
  await db.run('DELETE FROM message_reminders WHERE user_id = $1', [userId])
  await db.run('DELETE FROM message_marks WHERE user_id = $1', [userId])
  await db.run('DELETE FROM collection_messages WHERE collection_id IN (SELECT id FROM message_collections WHERE user_id = $1)', [userId])
  await db.run('DELETE FROM message_collections WHERE user_id = $1', [userId])
  await db.run('DELETE FROM quick_replies WHERE user_id = $1', [userId])
  await db.run('DELETE FROM chat_drafts WHERE user_id = $1', [userId])
  await db.run('DELETE FROM scheduled_messages WHERE sender_id = $1', [userId])
  await db.run('DELETE FROM chat_folders WHERE user_id = $1', [userId])
  await db.run('DELETE FROM folder_shares WHERE created_by = $1', [userId])
  await db.run('DELETE FROM polls WHERE creator_id = $1', [userId])
  await db.run('DELETE FROM poll_votes WHERE user_id = $1', [userId])
  await db.run('DELETE FROM stories WHERE user_id = $1', [userId])
  await db.run('DELETE FROM story_views WHERE user_id = $1', [userId])
  await db.run('DELETE FROM story_reactions WHERE user_id = $1', [userId])
  await db.run('DELETE FROM story_replies WHERE user_id = $1', [userId])
  await db.run('DELETE FROM story_highlights WHERE user_id = $1', [userId])
  await db.run('DELETE FROM close_friends WHERE owner_id = $1 OR user_id = $1', [userId])
  await db.run('DELETE FROM follows WHERE follower_id = $1 OR following_id = $1', [userId])
  await db.run('DELETE FROM posts WHERE user_id = $1', [userId])
  await db.run('DELETE FROM post_likes WHERE user_id = $1', [userId])
  await db.run('DELETE FROM post_comments WHERE user_id = $1', [userId])
  await db.run('DELETE FROM call_participants WHERE user_id = $1', [userId])
  await db.run('DELETE FROM calls WHERE creator_id = $1 OR callee_id = $1', [userId])
  await db.run('DELETE FROM push_tokens WHERE user_id = $1', [userId])
  await db.run('DELETE FROM security_log WHERE user_id = $1', [userId])
  await db.run('DELETE FROM notes WHERE owner_id = $1', [userId])
  await db.run('DELETE FROM lists WHERE owner_id = $1', [userId])
  await db.run('DELETE FROM events WHERE creator_id = $1', [userId])
  await db.run('DELETE FROM event_rsvps WHERE user_id = $1', [userId])
  await db.run('DELETE FROM business_catalog WHERE owner_id = $1', [userId])
  await db.run('DELETE FROM business_auto_replies WHERE owner_id = $1', [userId])
  await db.run('DELETE FROM bots WHERE owner_id = $1', [userId])
  await db.run('DELETE FROM installed_packs WHERE user_id = $1', [userId])
  await db.run('DELETE FROM sticker_packs WHERE owner_id = $1', [userId])
  await db.run('DELETE FROM contacts WHERE owner_id = $1 OR contact_id = $1', [userId])
  await db.run('DELETE FROM blocks WHERE blocker_id = $1 OR blocked_id = $1', [userId])
  await db.run('DELETE FROM chat_members WHERE user_id = $1', [userId])
  await db.run('DELETE FROM chat_bans WHERE user_id = $1', [userId])
  await db.run('DELETE FROM chat_join_requests WHERE user_id = $1', [userId])
  await db.run('DELETE FROM sessions WHERE user_id = $1', [userId])
  await db.run('DELETE FROM reports WHERE reporter_id = $1', [userId])
  void messageIds
  void ownedChatIds
  void ownedChats
  const user = await db.one<{ email: string }>(
    'SELECT email FROM users WHERE id = $1',
    [userId],
  )
  if (user)
    await db.run('DELETE FROM verification_codes WHERE email = $1', [user.email])
  const media = await db.query<MediaRow>(
    `SELECT id, owner_id, kind, mime_type, size_bytes, file_name, duration_ms, width, height, storage_key, status, expires_at, deleted_at, created_at
     FROM media WHERE owner_id = $1 AND deleted_at IS NULL`,
    [userId],
  )
  for (const row of media) await deleteMediaRecord(core, row, now)
  await db.run('DELETE FROM media WHERE owner_id = $1', [userId])
  await db.run('DELETE FROM users WHERE id = $1', [userId])
}

/**
 * Deletes accounts with no activity for the given number of days.
 * Returns the ids that were deleted.
 */
export async function deleteInactiveAccounts(
  core: Core,
  days: number,
  now = Date.now(),
): Promise<string[]> {
  if (!days || days <= 0) return []
  const cutoff = now - days * 24 * 60 * 60 * 1000
  const rows = await core.db.query<{ id: string }>(
    `SELECT id FROM users
     WHERE COALESCE(last_seen_at, created_at) < $1
       AND NOT EXISTS (
         SELECT 1 FROM sessions s WHERE s.user_id = users.id
           AND s.revoked_at IS NULL AND s.expires_at > $2
       )
     LIMIT 50`,
    [cutoff, now],
  )
  const deleted: string[] = []
  for (const row of rows) {
    await purgeAccount(core, row.id, now)
    deleted.push(row.id)
  }
  return deleted
}
