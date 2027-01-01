import type {
  Chat,
  ChatKind,
  ChatMember,
  ChatPeer,
  ChatPermission,
  ChatRead,
  ChatRole,
  ChatVisibility,
  Contact,
  DefaultMemberPermissions,
  DiscoverItem,
  LinkPreview,
  LocationInfo,
  Message,
  MessageKind,
  MessageReply,
  NotifyLevel,
  ReactionSummary,
  SearchResults,
  UserSearchItem,
} from '../shared/types'
import { loadPolls } from './polls'
import type { Db } from './db'
import {
  getMediaRows,
  isMediaGone,
  mediaInfo,
  mediaUrl,
  releaseMediaIfUnused,
  type Core,
  type MediaRow,
} from './media'

export const FCHAT_KIND = 'fchat'
export const FCHAT_NAME = 'FChat'
export const SAVED_KIND = 'saved'
export const SAVED_NAME = 'Saved Messages'
export const FCHAT_SENDER = 'fchat'
export const MESSAGE_MAX_LENGTH = 2000
export const MESSAGE_PAGE_SIZE = 50
export const MAX_MESSAGE_PAGE = 100
export const REACTION_EMOJIS = [
  '👍',
  '❤️',
  '😂',
  '😮',
  '😢',
  '🔥',
  '👎',
  '🎉',
  '🥰',
  '👏',
  '🤔',
  '🤯',
  '😱',
  '😡',
  '😍',
  '🙏',
  '👌',
  '🤝',
  '💯',
  '⚡',
  '🏆',
  '🤩',
  '😭',
  '😁',
  '🤣',
  '🤮',
  '💔',
  '✍️',
  '🫡',
  '🎯',
  '☕',
  '🍕',
  '🌍',
  '🚀',
]
const LIKE_ESCAPE = (value: string) =>
  value.replace(/[\\%_]/g, (match) => `\\${match}`)

export type ChatOwner = { id: string; email: string }

export type ChatRow = {
  id: string
  user_id: string
  kind: ChatKind
  name: string
  visibility: ChatVisibility | null
  direct_key: string | null
  avatar_media_id: string | null
  username: string | null
  description: string | null
  rules: string | null
  slow_mode_seconds: number
  join_approval: boolean
  is_forum: boolean
  discussion_chat_id: string | null
  welcome_message: string | null
  auto_delete_seconds: number
  allowed_reactions: string | null
  default_permissions: string | null
  created_at: number
  updated_at: number
}

export type MessageRow = {
  seq: number
  id: string
  chat_id: string
  sender: string
  sender_id: string
  kind: MessageKind
  body: string
  media_id: string | null
  reply_to_id: string | null
  client_id: string | null
  forwarded_from_id: string | null
  pinned_at: number | null
  pinned_by: string | null
  edited_at: number | null
  deleted_at: number | null
  expires_at: number | null
  silent: boolean
  topic_id: string | null
  poll_id: string | null
  preview: string | null
  reply_markup: string | null
  discussion_message_id: string | null
  channel_post_id: string | null
  e2ee: string | null
  view_once: boolean
  viewed_at: number | null
  views_count: number
  location: string | null
  created_at: number
  edits_count?: number
}

export type Membership = {
  chat: ChatRow
  role: ChatRole
  lastReadAt: number
  lastDeliveredAt: number
  muted: boolean
  mutedUntil: number | null
  archived: boolean
  pinned: boolean
  pinnedAt: number | null
  notifyLevel: NotifyLevel
  permissions: ChatPermission[]
  customTitle: string | null
  restrictedUntil: number | null
  lastSentAt: number | null
}

export const CHAT_COLUMNS =
  'id, user_id, kind, name, visibility, direct_key, avatar_media_id, username, description, rules, slow_mode_seconds, join_approval, is_forum, discussion_chat_id, welcome_message, auto_delete_seconds, allowed_reactions, default_permissions, created_at, updated_at'
export const MESSAGE_COLUMNS =
  'seq, id, chat_id, sender, sender_id, kind, body, media_id, reply_to_id, client_id, forwarded_from_id, pinned_at, pinned_by, edited_at, deleted_at, expires_at, silent, topic_id, poll_id, preview, reply_markup, discussion_message_id, channel_post_id, e2ee, view_once, viewed_at, views_count, location, created_at'
export const MESSAGE_MEDIA_KINDS: MessageKind[] = [
  'photo',
  'voice',
  'video_note',
  'video',
  'audio',
  'document',
  'sticker',
]

export const DEFAULT_MEMBER_PERMISSIONS: DefaultMemberPermissions = {
  canSendMessages: true,
  canSendMedia: true,
  canSendPolls: true,
  canAddMembers: true,
}

export function parseDefaultPermissions(value: string | null): DefaultMemberPermissions | null {
  if (!value) return null
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object') return null
    return {
      canSendMessages: parsed.canSendMessages !== false,
      canSendMedia: parsed.canSendMedia !== false,
      canSendPolls: parsed.canSendPolls !== false,
      canAddMembers: parsed.canAddMembers !== false,
    }
  } catch {
    return null
  }
}

export function parseAllowedReactions(value: string | null): string[] | null {
  if (!value) return null
  try {
    const parsed = JSON.parse(value)
    if (!Array.isArray(parsed)) return null
    return parsed.filter((item): item is string => typeof item === 'string' && item.length > 0)
  } catch {
    return null
  }
}

export const ADMIN_DEFAULT_PERMISSIONS: ChatPermission[] = [
  'post',
  'edit',
  'delete',
  'pin',
  'add_members',
  'remove_members',
  'ban',
  'manage_topics',
  'manage_settings',
  'manage_invites',
  'manage_voice',
  'delete_stories',
]

export const ALL_PERMISSIONS: ChatPermission[] = [
  ...ADMIN_DEFAULT_PERMISSIONS,
  'promote',
]

/** Owner can do all. Admin can do what the stored permissions allow. */
export function memberCan(membership: Membership, permission: ChatPermission): boolean {
  if (membership.role === 'owner') return true
  if (membership.role !== 'admin') return false
  if (membership.permissions && membership.permissions.length > 0)
    return membership.permissions.includes(permission)
  return ADMIN_DEFAULT_PERMISSIONS.includes(permission)
}

/** True when the member may post messages in this chat. */
export function canPostMessage(membership: Membership): boolean {
  return membership.chat.kind !== 'channel' || memberCan(membership, 'post')
}

type ChatItemRow = {
  id: string
  kind: ChatKind
  name: string
  visibility: ChatVisibility | null
  owner_id: string
  avatar_media_id: string | null
  username: string | null
  description: string | null
  rules: string | null
  slow_mode_seconds: number
  is_forum: boolean
  join_approval: boolean
  auto_delete_seconds: number
  allowed_reactions: string | null
  default_permissions: string | null
  updated_at: number
  role: ChatRole
  muted: boolean
  muted_until: number | null
  notify_level: string
  archived: boolean
  pinned: boolean
  pinned_at: number | null
  permissions: string | null
  custom_title: string | null
  member_count: number
  unread_count: number
  last_message: string | null
  last_message_kind: MessageKind | null
  last_message_deleted_at: number | null
  last_message_at: number | null
}

export function parsePermissions(value: string | null): ChatPermission[] {
  if (!value) return []
  try {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) ? (parsed as ChatPermission[]) : []
  } catch {
    return []
  }
}

export function isMuted(membership: { muted: boolean; mutedUntil: number | null }, now = Date.now()): boolean {
  if (membership.muted) return membership.mutedUntil === null || membership.mutedUntil > now
  return Boolean(membership.mutedUntil && membership.mutedUntil > now)
}

/**
 * Every account has two private chats: FChat (notices) and Saved Messages
 * (a chat with yourself). Both are created on signup and ensured on read.
 */
export async function ensureUserChats(
  db: Db,
  user: ChatOwner,
  now = Date.now(),
): Promise<{ fchatId: string; savedId: string }> {
  const ids: Record<string, string> = {}
  for (const [kind, name] of [
    [FCHAT_KIND, FCHAT_NAME],
    [SAVED_KIND, SAVED_NAME],
  ] as const) {
    await db.run(
      `INSERT INTO chats (id, user_id, kind, name, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING`,
      [crypto.randomUUID(), user.id, kind, name, now, now],
    )
    const chat = await db.one<{ id: string }>(
      'SELECT id FROM chats WHERE user_id = $1 AND kind = $2',
      [user.id, kind],
    )
    const chatId = chat!.id
    ids[kind] = chatId
    await db.run(
      `INSERT INTO chat_members (chat_id, user_id, role, joined_at, last_read_at)
       VALUES ($1, $2, 'owner', $3, $4) ON CONFLICT DO NOTHING`,
      [chatId, user.id, now, now],
    )
  }
  const fchatId = ids[FCHAT_KIND]!
  const count = await db.one<{ count: number }>(
    'SELECT COUNT(*) AS count FROM messages WHERE chat_id = $1',
    [fchatId],
  )
  if (Number(count?.count ?? 0) === 0) {
    for (const body of [
      `Welcome to FChat, ${user.email}! This chat is for messages from FChat.`,
      'Login codes and important notices from FChat arrive here.',
    ]) {
      await db.run(
        `INSERT INTO messages (id, chat_id, sender, sender_id, kind, body, created_at)
         VALUES ($1, $2, $3, $4, 'text', $5, $6)`,
        [crypto.randomUUID(), fchatId, FCHAT_SENDER, FCHAT_SENDER, body, now],
      )
    }
  }
  return { fchatId, savedId: ids[SAVED_KIND]! }
}

/** Returns the account's FChat chat id. The chat exists for every user. */
export async function ensureFchatChat(
  db: Db,
  user: ChatOwner,
  now = Date.now(),
): Promise<string> {
  const { fchatId } = await ensureUserChats(db, user, now)
  return fchatId
}

/** Adds a message from FChat to the user's FChat chat. */
export async function addFchatMessage(
  db: Db,
  user: ChatOwner,
  body: string,
  now = Date.now(),
): Promise<string> {
  const chatId = await ensureFchatChat(db, user, now)
  await db.run(
    `INSERT INTO messages (id, chat_id, sender, sender_id, kind, body, created_at)
     VALUES ($1, $2, $3, $4, 'text', $5, $6)`,
    [crypto.randomUUID(), chatId, FCHAT_SENDER, FCHAT_SENDER, body, now],
  )
  await db.run('UPDATE chats SET updated_at = $1 WHERE id = $2', [now, chatId])
  return chatId
}

async function finishChatItems(
  core: Core,
  viewerId: string,
  rows: ChatItemRow[],
  now: number,
): Promise<Chat[]> {
  const directIds = rows
    .filter((row) => row.kind === 'direct' || row.kind === 'secret')
    .map((r) => r.id)
  const peers = new Map<string, ChatPeer>()
  const avatarCache = new Map<string, string | null>()
  const avatarUrl = async (mediaId: string | null) => {
    if (!mediaId) return null
    if (avatarCache.has(mediaId)) return avatarCache.get(mediaId) ?? null
    const media = (await getMediaRows(core.db, [mediaId])).get(mediaId)
    const url = media ? await mediaUrl(core, media, now) : null
    avatarCache.set(mediaId, url)
    return url
  }
  if (directIds.length) {
    const result = await core.db.query<{
      chat_id: string
      id: string
      display_name: string | null
      username: string | null
      last_seen_at: number | null
      avatar_media_id: string | null
      peer_last_read_at: number
      peer_last_delivered_at: number
    }>(
      `SELECT cm.chat_id, u.id, COALESCE(u.display_name, b.name) AS display_name,
              COALESCE(u.username, b.username) AS username, u.last_seen_at,
              u.avatar_media_id, cm.last_read_at AS peer_last_read_at,
              cm.last_delivered_at AS peer_last_delivered_at
       FROM chat_members cm
       LEFT JOIN users u ON u.id = cm.user_id
       LEFT JOIN bots b ON b.id = cm.user_id
       WHERE cm.chat_id = ANY($1::text[]) AND cm.user_id != $2
         AND (u.id IS NOT NULL OR b.id IS NOT NULL)`,
      [directIds, viewerId],
    )
    const peerIds = [...new Set(result.map((r) => r.id))]
    const storyRingMap = new Map<string, { hasNew: boolean; color: string | null }>()
    if (peerIds.length > 0) {
      const stories = await core.db.query<{
        id: string
        user_id: string
        audience: string
        viewed: boolean
        in_contacts: boolean
        in_close_friends: boolean
        in_selected: boolean
        is_hidden: boolean
      }>(
        `SELECT s.id, s.user_id, s.audience,
           EXISTS(SELECT 1 FROM story_views sv WHERE sv.story_id = s.id AND sv.user_id = $2) AS viewed,
           EXISTS(SELECT 1 FROM contacts c WHERE c.owner_id = s.user_id AND c.contact_id = $2) AS in_contacts,
           EXISTS(SELECT 1 FROM close_friends cf WHERE cf.owner_id = s.user_id AND cf.user_id = $2) AS in_close_friends,
           EXISTS(SELECT 1 FROM story_allowed sa WHERE sa.story_id = s.id AND sa.user_id = $2) AS in_selected,
           EXISTS(SELECT 1 FROM story_hidden sh WHERE sh.story_id = s.id AND sh.user_id = $2) AS is_hidden
         FROM stories s
         WHERE s.user_id = ANY($1::text[])
           AND s.deleted_at IS NULL
           AND s.expires_at > $3`,
        [peerIds, viewerId, now],
      )
      for (const s of stories) {
        if (s.is_hidden) continue
        const canSee =
          s.audience === 'public' ||
          (s.audience === 'contacts' && Boolean(s.in_contacts)) ||
          (s.audience === 'close_friends' && Boolean(s.in_close_friends)) ||
          (s.audience === 'selected' && Boolean(s.in_selected))
        if (!canSee || s.viewed) continue
        const existing = storyRingMap.get(s.user_id)
        const isClose = s.audience === 'close_friends'
        if (!existing) {
          storyRingMap.set(s.user_id, {
            hasNew: true,
            color: isClose ? '#22c55e' : '#3b82f6',
          })
        } else if (isClose) {
          existing.color = '#22c55e'
        }
      }
    }
    for (const row of result) {
      const ring = storyRingMap.get(row.id)
      peers.set(row.chat_id, {
        id: row.id,
        displayName: row.display_name,
        username: row.username,
        lastSeenAt: row.last_seen_at,
        lastReadAt: row.peer_last_read_at,
        lastDeliveredAt: Number(row.peer_last_delivered_at ?? 0),
        avatarUrl: await avatarUrl(row.avatar_media_id),
        hasNewStories: ring?.hasNew ?? false,
        storyRingColor: ring?.color ?? null,
      })
    }
  }
  const chats: Chat[] = []
  for (const row of rows) {
    const peer =
      row.kind === 'direct' || row.kind === 'secret'
        ? (peers.get(row.id) ?? null)
        : null
    const deletedLast =
      row.last_message_at !== null && row.last_message_deleted_at !== null
    const baseName =
      row.kind === 'direct' || row.kind === 'secret'
        ? (peer?.displayName ?? 'User')
        : row.kind === SAVED_KIND
          ? SAVED_NAME
          : row.name || FCHAT_NAME
    chats.push({
      id: row.id,
      kind: row.kind,
      name: baseName,
      visibility: row.visibility ?? null,
      ownerId: row.owner_id,
      isOwner: row.role === 'owner',
      role: row.role,
      memberCount: Number(row.member_count),
      lastMessage: deletedLast ? 'This message was deleted.' : row.last_message,
      lastMessageKind: deletedLast ? null : (row.last_message_kind ?? null),
      lastMessageAt: row.last_message_at,
      updatedAt: row.updated_at,
      unreadCount: Number(row.unread_count),
      muted: isMuted({ muted: Boolean(row.muted), mutedUntil: row.muted_until ?? null }, now),
      mutedUntil: row.muted_until ?? null,
      notifyLevel: (row.notify_level === 'mentions' || row.notify_level === 'none'
        ? row.notify_level
        : 'all') as NotifyLevel,
      archived: Boolean(row.archived),
      pinned: Boolean(row.pinned),
      pinnedAt: row.pinned_at ?? null,
      username: row.username ?? null,
      description: row.description ?? null,
      rules: row.rules ?? null,
      slowModeSeconds: Number(row.slow_mode_seconds ?? 0),
      isForum: Boolean(row.is_forum),
      joinApproval: Boolean(row.join_approval),
      autoDeleteSeconds: Number(row.auto_delete_seconds ?? 0),
      permissions: row.role === 'owner'
        ? []
        : parsePermissions(row.permissions ?? null),
      defaultPermissions: parseDefaultPermissions(row.default_permissions ?? null),
      allowedReactions: parseAllowedReactions(row.allowed_reactions ?? null),
      customTitle: row.custom_title ?? null,
      peer,
      avatarUrl: row.avatar_media_id ? await avatarUrl(row.avatar_media_id) : null,
    })
  }
  return chats
}

const CHAT_ITEM_SELECT = `SELECT c.id, c.kind, c.name, c.visibility, c.user_id AS owner_id,
  c.avatar_media_id, c.username, c.description, c.rules, c.slow_mode_seconds, c.is_forum,
  c.join_approval, c.auto_delete_seconds, c.allowed_reactions, c.default_permissions, c.updated_at,
  cm.role, cm.muted, cm.muted_until,
  cm.notify_level, cm.archived, cm.pinned, cm.pinned_at, cm.permissions, cm.custom_title,
  (SELECT COUNT(*) FROM chat_members x WHERE x.chat_id = c.id) AS member_count,
  (SELECT COUNT(*) FROM messages m WHERE m.chat_id = c.id AND m.created_at > cm.last_read_at AND m.sender_id != $1 AND m.deleted_at IS NULL AND (m.expires_at IS NULL OR m.expires_at > $3)) AS unread_count,
  lm.body AS last_message, lm.kind AS last_message_kind,
  lm.deleted_at AS last_message_deleted_at, lm.created_at AS last_message_at
  FROM chat_members cm JOIN chats c ON c.id = cm.chat_id
  LEFT JOIN LATERAL (
    SELECT m.body, m.kind, m.deleted_at, m.created_at FROM messages m
    WHERE m.chat_id = c.id AND (m.expires_at IS NULL OR m.expires_at > $3)
      AND NOT EXISTS (SELECT 1 FROM message_hides h WHERE h.message_id = m.id AND h.user_id = $1)
    ORDER BY m.seq DESC LIMIT 1
  ) lm ON TRUE`

export async function listChats(
  core: Core,
  user: ChatOwner,
  now = Date.now(),
): Promise<Chat[]> {
  await ensureUserChats(core.db, user, now)
  const rows = await core.db.query<ChatItemRow>(
    `${CHAT_ITEM_SELECT} WHERE cm.user_id = $2 ORDER BY c.updated_at DESC, c.id DESC`,
    [user.id, user.id, now],
  )
  return finishChatItems(core, user.id, rows, now)
}

export async function getChatItem(
  core: Core,
  userId: string,
  chatId: string,
  now = Date.now(),
): Promise<Chat | null> {
  const row = await core.db.one<ChatItemRow>(
    `${CHAT_ITEM_SELECT} WHERE cm.user_id = $2 AND c.id = $4`,
    [userId, userId, now, chatId],
  )
  if (!row) return null
  const items = await finishChatItems(core, userId, [row], now)
  return items[0] ?? null
}

export async function getChatRow(
  db: Db,
  chatId: string,
): Promise<ChatRow | null> {
  return db.one<ChatRow>(
    `SELECT ${CHAT_COLUMNS} FROM chats WHERE id = $1`,
    [chatId],
  )
}

export async function getMembership(
  db: Db,
  chatId: string,
  userId: string,
): Promise<Membership | null> {
  const row = await db.one<
    ChatRow & {
      role: ChatRole
      last_read_at: number
      last_delivered_at: number
      muted: boolean
      muted_until: number | null
      archived: boolean
      pinned: boolean
      pinned_at: number | null
      notify_level: string
      permissions: string | null
      custom_title: string | null
      restricted_until: number | null
      last_sent_at: number | null
    }
  >(
    `SELECT ${CHAT_COLUMNS
      .split(', ')
      .map((column) => `c.${column}`)
      .join(', ')}, cm.role, cm.last_read_at, cm.last_delivered_at, cm.muted, cm.muted_until,
       cm.archived, cm.pinned, cm.pinned_at, cm.notify_level, cm.permissions,
       cm.custom_title, cm.restricted_until, cm.last_sent_at
     FROM chat_members cm JOIN chats c ON c.id = cm.chat_id
     WHERE cm.chat_id = $1 AND cm.user_id = $2`,
    [chatId, userId],
  )
  if (!row) return null
  return {
    chat: {
      id: row.id,
      user_id: row.user_id,
      kind: row.kind,
      name: row.name,
      visibility: row.visibility,
      direct_key: row.direct_key,
      avatar_media_id: row.avatar_media_id,
      username: row.username ?? null,
      description: row.description ?? null,
      rules: row.rules ?? null,
      slow_mode_seconds: Number(row.slow_mode_seconds ?? 0),
      join_approval: Boolean(row.join_approval),
      is_forum: Boolean(row.is_forum),
      discussion_chat_id: row.discussion_chat_id ?? null,
      welcome_message: row.welcome_message ?? null,
      auto_delete_seconds: Number(row.auto_delete_seconds ?? 0),
      allowed_reactions: row.allowed_reactions ?? null,
      default_permissions: row.default_permissions ?? null,
      created_at: row.created_at,
      updated_at: row.updated_at,
    },
    role: row.role,
    lastReadAt: row.last_read_at,
    lastDeliveredAt: Number(row.last_delivered_at ?? 0),
    muted: Boolean(row.muted),
    mutedUntil: row.muted_until ?? null,
    archived: Boolean(row.archived),
    pinned: Boolean(row.pinned),
    pinnedAt: row.pinned_at ?? null,
    notifyLevel: (row.notify_level === 'mentions' || row.notify_level === 'none'
      ? row.notify_level
      : 'all') as NotifyLevel,
    permissions: parsePermissions(row.permissions ?? null),
    customTitle: row.custom_title ?? null,
    restrictedUntil: row.restricted_until ?? null,
    lastSentAt: row.last_sent_at ?? null,
  }
}

export async function listChatMemberIds(
  db: Db,
  chatId: string,
): Promise<string[]> {
  const rows = await db.query<{ user_id: string }>(
    'SELECT user_id FROM chat_members WHERE chat_id = $1',
    [chatId],
  )
  return rows.map((row) => row.user_id)
}

export async function listChatMembers(
  core: Core,
  chatId: string,
  now = Date.now(),
): Promise<ChatMember[]> {
  const rows = await core.db.query<{
    id: string
    display_name: string | null
    username: string | null
    role: ChatRole
    avatar_media_id: string | null
    custom_title: string | null
    permissions: string | null
    restricted_until: number | null
    is_bot: boolean
  }>(
    `SELECT u.id, COALESCE(u.display_name, b.name) AS display_name,
       COALESCE(u.username, b.username) AS username, cm.role,
       u.avatar_media_id, cm.custom_title, cm.permissions, cm.restricted_until,
       (b.id IS NOT NULL) AS is_bot
     FROM chat_members cm
     LEFT JOIN users u ON u.id = cm.user_id
     LEFT JOIN bots b ON b.id = cm.user_id
     WHERE cm.chat_id = $1
     ORDER BY CASE cm.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END,
       LOWER(COALESCE(u.display_name, b.name, u.email, ''))`,
    [chatId],
  )
  const media = await getMediaRows(
    core.db,
    rows
      .map((row) => row.avatar_media_id)
      .filter((value): value is string => Boolean(value)),
  )
  const members: ChatMember[] = []
  for (const row of rows) {
    const avatar = row.avatar_media_id
      ? media.get(row.avatar_media_id)
      : undefined
    members.push({
      id: row.id,
      displayName: row.display_name,
      username: row.username,
      role: row.role,
      avatarUrl: avatar ? await mediaUrl(core, avatar, now) : null,
      customTitle: row.custom_title ?? null,
      permissions: parsePermissions(row.permissions ?? null),
      restrictedUntil: row.restricted_until ?? null,
      isBot: Boolean(row.is_bot),
    })
  }
  return members
}

async function hydrateMessages(
  core: Core,
  viewerId: string,
  list: MessageRow[],
  now: number,
): Promise<Message[]> {
  if (list.length === 0) return []
  const ids = list.map((row) => row.id)
  const senderIds = [...new Set(list.map((row) => row.sender_id))]
  const users = await core.db.query<{ id: string; display_name: string | null }>(
    'SELECT id, display_name FROM users WHERE id = ANY($1::text[])',
    [senderIds],
  )
  const names = new Map<string, string>()
  for (const user of users) names.set(user.id, user.display_name ?? 'User')
  const botNames = await core.db.query<{ id: string; name: string }>(
    'SELECT id, name FROM bots WHERE id = ANY($1::text[])',
    [senderIds],
  )
  for (const bot of botNames) names.set(bot.id, bot.name)

  const reactionRows = await core.db.query<{
    message_id: string
    emoji: string
    user_id: string
  }>(
    'SELECT message_id, emoji, user_id FROM reactions WHERE message_id = ANY($1::text[])',
    [ids],
  )
  const reactionMap = new Map<
    string,
    Map<string, { count: number; mine: boolean }>
  >()
  for (const row of reactionRows) {
    let perMessage = reactionMap.get(row.message_id)
    if (!perMessage) {
      perMessage = new Map()
      reactionMap.set(row.message_id, perMessage)
    }
    const current = perMessage.get(row.emoji) ?? { count: 0, mine: false }
    current.count += 1
    if (row.user_id === viewerId) current.mine = true
    perMessage.set(row.emoji, current)
  }

  const replyIds = [
    ...new Set(
      list
        .map((row) => row.reply_to_id)
        .filter((value): value is string => Boolean(value)),
    ),
  ]
  const replyMap = new Map<string, MessageReply>()
  if (replyIds.length) {
    const replyRows = await core.db.query<{
      id: string
      sender_id: string
      kind: MessageKind
      body: string
      deleted_at: number | null
      display_name: string | null
    }>(
      `SELECT m.id, m.sender_id, m.kind, m.body, m.deleted_at, u.display_name
       FROM messages m LEFT JOIN users u ON u.id = m.sender_id
       WHERE m.id = ANY($1::text[])`,
      [replyIds],
    )
    for (const row of replyRows) {
      const deleted = Boolean(row.deleted_at)
      replyMap.set(row.id, {
        id: row.id,
        senderName: deleted
          ? ''
          : row.sender_id === FCHAT_SENDER
            ? FCHAT_NAME
            : (row.display_name ?? 'User'),
        body: deleted ? 'This message was deleted.' : row.body,
        kind: deleted ? 'text' : row.kind,
        deleted,
      })
    }
  }

  const pollIds = list
    .filter((row) => !row.deleted_at && row.poll_id)
    .map((row) => row.poll_id as string)
  const polls = await loadPolls(core, pollIds, viewerId, now)

  const mediaIds = list
    .filter((row) => !row.deleted_at && row.media_id)
    .map((row) => row.media_id as string)
  const mediaRows = await getMediaRows(core.db, mediaIds)
  const mediaByMessage = new Map<string, MediaRow>()
  for (const row of list) {
    if (!row.media_id) continue
    const media = mediaRows.get(row.media_id)
    if (media) mediaByMessage.set(row.id, media)
  }

  const messages: Message[] = []
  for (const row of list) {
    const deleted = Boolean(row.deleted_at)
    const aggregate = reactionMap.get(row.id)
    const reactions: ReactionSummary[] = deleted
      ? []
      : aggregate
        ? [...aggregate.entries()]
            .map(([emoji, value]) => ({
              emoji,
              count: value.count,
              mine: value.mine,
            }))
            .sort((a, b) => {
              const ai = REACTION_EMOJIS.indexOf(a.emoji)
              const bi = REACTION_EMOJIS.indexOf(b.emoji)
              const sa = ai === -1 ? 9999 : ai
              const sb = bi === -1 ? 9999 : bi
              return sa !== sb ? sa - sb : a.emoji.localeCompare(b.emoji)
            })
        : []
    const mediaRow = deleted ? undefined : mediaByMessage.get(row.id)
    messages.push({
      id: row.id,
      chatId: row.chat_id,
      senderId: row.sender_id,
      senderName:
        names.get(row.sender_id) ??
        (row.sender_id === FCHAT_SENDER ? FCHAT_NAME : 'User'),
      body: deleted ? '' : row.body,
      kind: deleted ? 'text' : row.kind,
      media: mediaRow ? await mediaInfo(core, mediaRow, now) : null,
      createdAt: row.created_at,
      editedAt: row.edited_at ?? null,
      deletedAt: row.deleted_at ?? null,
      replyTo:
        deleted || !row.reply_to_id
          ? null
          : (replyMap.get(row.reply_to_id) ?? null),
      reactions,
      pinnedAt: deleted ? null : (row.pinned_at ?? null),
      clientId: row.client_id ?? null,
      forwardedFromId: row.forwarded_from_id ?? null,
      expiresAt: row.expires_at ?? null,
      silent: Boolean(row.silent),
      topicId: row.topic_id ?? null,
      poll: deleted || !row.poll_id ? null : (polls.get(row.poll_id) ?? null),
      preview: deleted ? null : parsePreview(row.preview),
      replyMarkup: deleted ? null : parseJsonValue(row.reply_markup),
      discussionMessageId: row.discussion_message_id ?? null,
      editsCount: row.edits_count ?? 0,
      e2ee: deleted ? null : parseJsonValue(row.e2ee),
      viewsCount: Number(row.views_count ?? 0),
      viewOnce: Boolean(row.view_once),
      viewedAt: row.viewed_at ?? null,
      location: deleted ? null : (parseJsonValue(row.location) as LocationInfo | null),
    })
  }
  return messages
}

export function parseJsonValue(value: string | null): unknown {
  if (!value) return null
  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}

export function parsePreview(value: string | null): LinkPreview | null {
  if (!value) return null
  const parsed = parseJsonValue(value)
  if (!parsed || typeof parsed !== 'object') return null
  return parsed as LinkPreview
}

export type MessagePageOptions = {
  before?: string
  after?: string
  limit?: number
  topicId?: string
}

export async function getChatMessages(
  core: Core,
  userId: string,
  chatId: string,
  options: MessagePageOptions = {},
  now = Date.now(),
): Promise<{
  chat: Chat
  messages: Message[]
  reads: ChatRead[]
  hasMore: boolean
} | null> {
  const chat = await getChatItem(core, userId, chatId, now)
  if (!chat) return null
  const limit = Math.min(
    MAX_MESSAGE_PAGE,
    Math.max(1, Math.floor(options.limit ?? MESSAGE_PAGE_SIZE)),
  )
  let rows: MessageRow[] = []
  let hasMore = false
  const baseWhere = `chat_id = $1
    AND (expires_at IS NULL OR expires_at > $2)
    AND NOT EXISTS (SELECT 1 FROM message_hides h WHERE h.message_id = messages.id AND h.user_id = $3)
    AND ($4::text IS NULL OR topic_id = $4)`
  const topicId = options.topicId ?? null
  if (options.after) {
    const anchor = await core.db.one<{ seq: number }>(
      'SELECT seq FROM messages WHERE id = $1 AND chat_id = $2',
      [options.after, chatId],
    )
    if (anchor) {
      rows = await core.db.query<MessageRow>(
        `SELECT ${MESSAGE_COLUMNS} FROM messages WHERE ${baseWhere} AND seq > $5 ORDER BY seq ASC LIMIT $6`,
        [chatId, now, userId, topicId, anchor.seq, limit + 1],
      )
      if (rows.length > limit) {
        rows = rows.slice(0, limit)
        hasMore = true
      }
    }
  } else if (options.before) {
    const anchor = await core.db.one<{ seq: number }>(
      'SELECT seq FROM messages WHERE id = $1 AND chat_id = $2',
      [options.before, chatId],
    )
    if (anchor) {
      rows = await core.db.query<MessageRow>(
        `SELECT ${MESSAGE_COLUMNS} FROM messages WHERE ${baseWhere} AND seq < $5 ORDER BY seq DESC LIMIT $6`,
        [chatId, now, userId, topicId, anchor.seq, limit + 1],
      )
      if (rows.length > limit) {
        rows = rows.slice(0, limit)
        hasMore = true
      }
      rows.reverse()
    }
  } else {
    rows = await core.db.query<MessageRow>(
      `SELECT ${MESSAGE_COLUMNS} FROM messages WHERE ${baseWhere} ORDER BY seq DESC LIMIT $5`,
      [chatId, now, userId, topicId, limit + 1],
    )
    if (rows.length > limit) {
      rows = rows.slice(0, limit)
      hasMore = true
    }
    rows.reverse()
  }
  for (const row of rows) {
    const edits = await core.db.one<{ count: number }>(
      'SELECT COUNT(*) AS count FROM message_edits WHERE message_id = $1',
      [row.id],
    )
    row.edits_count = Number(edits?.count ?? 0)
  }
  const readRows = await core.db.query<{
    user_id: string
    last_read_at: number
    last_delivered_at: number
  }>(
    'SELECT user_id, last_read_at, last_delivered_at FROM chat_members WHERE chat_id = $1',
    [chatId],
  )
  return {
    chat,
    messages: await hydrateMessages(core, userId, rows, now),
    reads: readRows.map((row) => ({
      userId: row.user_id,
      lastReadAt: row.last_read_at,
      lastDeliveredAt: Number(row.last_delivered_at ?? 0),
    })),
    hasMore,
  }
}

export async function getMessageRow(
  db: Db,
  messageId: string,
): Promise<MessageRow | null> {
  return db.one<MessageRow>(
    `SELECT ${MESSAGE_COLUMNS} FROM messages WHERE id = $1`,
    [messageId],
  )
}

export async function getHydratedMessage(
  core: Core,
  viewerId: string,
  messageId: string,
  now = Date.now(),
): Promise<Message | null> {
  const row = await getMessageRow(core.db, messageId)
  if (!row) return null
  const messages = await hydrateMessages(core, viewerId, [row], now)
  return messages[0] ?? null
}

export type SendMessageInput = {
  body: string
  kind: MessageKind
  mediaId: string | null
  replyToId: string | null
  clientId: string | null
  forwardedFromId: string | null
  silent?: boolean
  topicId?: string | null
  pollId?: string | null
  preview?: string | null
  replyMarkup?: string | null
  expiresAt?: number | null
  discussionMessageId?: string | null
  channelPostId?: string | null
  e2ee?: string | null
  viewOnce?: boolean
  location?: string | null
}

export async function sendMessage(
  core: Core,
  chat: ChatRow,
  senderId: string,
  input: SendMessageInput,
  now = Date.now(),
): Promise<MessageRow> {
  if (input.clientId) {
    const existing = await core.db.one<MessageRow>(
      `SELECT ${MESSAGE_COLUMNS} FROM messages WHERE sender_id = $1 AND client_id = $2`,
      [senderId, input.clientId],
    )
    if (existing) return existing
  }
  const id = crypto.randomUUID()
  try {
    await core.db.transaction(async (tx) => {
      await tx.run(
        `INSERT INTO messages (id, chat_id, sender, sender_id, kind, body, media_id, reply_to_id, client_id, forwarded_from_id, created_at, expires_at, silent, topic_id, poll_id, preview, reply_markup, discussion_message_id, channel_post_id, e2ee, view_once, location)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22)`,
        [
          id,
          chat.id,
          senderId,
          senderId,
          input.kind,
          input.body,
          input.mediaId,
          input.replyToId,
          input.clientId,
          input.forwardedFromId,
          now,
          input.expiresAt ?? null,
          Boolean(input.silent),
          input.topicId ?? null,
          input.pollId ?? null,
          input.preview ?? null,
          input.replyMarkup ?? null,
          input.discussionMessageId ?? null,
          input.channelPostId ?? null,
          input.e2ee ?? null,
          Boolean(input.viewOnce),
          input.location ?? null,
        ],
      )
      if (input.pollId) {
        await tx.run('UPDATE polls SET message_id = $1 WHERE id = $2', [
          id,
          input.pollId,
        ])
      }
      await tx.run('UPDATE chats SET updated_at = $1 WHERE id = $2', [
        now,
        chat.id,
      ])
    })
  } catch (error) {
    // A retry with the same clientId raced another request: return that row.
    if (input.clientId) {
      const existing = await core.db.one<MessageRow>(
        `SELECT ${MESSAGE_COLUMNS} FROM messages WHERE sender_id = $1 AND client_id = $2`,
        [senderId, input.clientId],
      )
      if (existing) return existing
    }
    throw error
  }
  return (await getMessageRow(core.db, id))!
}

export async function editMessageBody(
  core: Core,
  messageId: string,
  chatId: string,
  body: string,
  kind: MessageKind,
  now = Date.now(),
): Promise<void> {
  const old = await getMessageRow(core.db, messageId)
  await core.db.transaction(async (tx) => {
    if (old) {
      await tx.run(
        'INSERT INTO message_edits (id, message_id, body, kind, edited_at) VALUES ($1, $2, $3, $4, $5)',
        [crypto.randomUUID(), messageId, old.body, old.kind, now],
      )
    }
    await tx.run(
      'UPDATE messages SET body = $1, kind = $2, edited_at = $3 WHERE id = $4',
      [body, kind, now, messageId],
    )
    await tx.run('UPDATE chats SET updated_at = $1 WHERE id = $2', [
      now,
      chatId,
    ])
  })
}

export async function deleteMessageById(
  core: Core,
  messageId: string,
  chatId: string,
  now = Date.now(),
): Promise<void> {
  const row = await getMessageRow(core.db, messageId)
  if (!row || row.deleted_at !== null) return
  await core.db.transaction(async (tx) => {
    await tx.run(
      "UPDATE messages SET body = '', deleted_at = $1, reply_to_id = NULL, pinned_at = NULL, pinned_by = NULL WHERE id = $2",
      [now, messageId],
    )
    await tx.run('DELETE FROM reactions WHERE message_id = $1', [messageId])
    await tx.run('DELETE FROM message_mentions WHERE message_id = $1', [messageId])
    await tx.run('DELETE FROM message_hashtags WHERE message_id = $1', [messageId])
    await tx.run('DELETE FROM message_reminders WHERE message_id = $1', [messageId])
    await tx.run(
      'DELETE FROM collection_messages WHERE message_id = $1',
      [messageId],
    )
    await tx.run('DELETE FROM message_hides WHERE message_id = $1', [messageId])
    await tx.run('DELETE FROM message_edits WHERE message_id = $1', [messageId])
    await tx.run('UPDATE chats SET updated_at = $1 WHERE id = $2', [
      now,
      chatId,
    ])
  })
  if (row.media_id) await releaseMediaIfUnused(core, row.media_id, now)
}

/** Adds or removes the user's reaction. */
export async function toggleReaction(
  core: Core,
  messageId: string,
  userId: string,
  emoji: string,
  now = Date.now(),
): Promise<void> {
  const existing = await core.db.one<{ found: number }>(
    'SELECT 1 AS found FROM reactions WHERE message_id = $1 AND user_id = $2 AND emoji = $3',
    [messageId, userId, emoji],
  )
  if (existing) {
    await core.db.run(
      'DELETE FROM reactions WHERE message_id = $1 AND user_id = $2 AND emoji = $3',
      [messageId, userId, emoji],
    )
  } else {
    await core.db.run(
      `INSERT INTO reactions (message_id, user_id, emoji, created_at)
       VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
      [messageId, userId, emoji, now],
    )
  }
}

export async function markChatRead(
  db: Db,
  chatId: string,
  userId: string,
  now = Date.now(),
): Promise<void> {
  await db.run(
    'UPDATE chat_members SET last_read_at = GREATEST(last_read_at, $1) WHERE chat_id = $2 AND user_id = $3',
    [now, chatId, userId],
  )
}

/** Marks the chat unread again, from one message or from the last message. */
export async function markChatUnread(
  db: Db,
  chatId: string,
  userId: string,
  fromMessageId: string | null,
  now = Date.now(),
): Promise<void> {
  let target: number | null = null
  if (fromMessageId) {
    const row = await db.one<{ created_at: number }>(
      'SELECT created_at FROM messages WHERE id = $1 AND chat_id = $2',
      [fromMessageId, chatId],
    )
    if (!row) return
    target = row.created_at
  } else {
    const row = await db.one<{ created_at: number | null }>(
      'SELECT MAX(created_at) AS created_at FROM messages WHERE chat_id = $1',
      [chatId],
    )
    if (row?.created_at === null || row?.created_at === undefined) return
    target = row.created_at
  }
  await db.run(
    'UPDATE chat_members SET last_read_at = $1 WHERE chat_id = $2 AND user_id = $3',
    [Math.max(0, target - 1), chatId, userId],
  )
  void now
}

export async function setChatMuted(
  db: Db,
  chatId: string,
  userId: string,
  muted: boolean,
): Promise<void> {
  await db.run(
    'UPDATE chat_members SET muted = $1 WHERE chat_id = $2 AND user_id = $3',
    [muted, chatId, userId],
  )
}

/** Pins or unpins a message. Caller checks permissions. */
export async function setMessagePinned(
  db: Db,
  messageId: string,
  pinned: boolean,
  byUserId: string,
  now = Date.now(),
): Promise<void> {
  if (pinned) {
    await db.run(
      'UPDATE messages SET pinned_at = $1, pinned_by = $2 WHERE id = $3',
      [now, byUserId, messageId],
    )
  } else {
    await db.run(
      'UPDATE messages SET pinned_at = NULL, pinned_by = NULL WHERE id = $1',
      [messageId],
    )
  }
}

/** Finds a message by its sender's client id (for safe resend). */
export async function findMessageByClientId(
  db: Db,
  senderId: string,
  clientId: string,
): Promise<MessageRow | null> {
  return db.one<MessageRow>(
    `SELECT ${MESSAGE_COLUMNS} FROM messages WHERE sender_id = $1 AND client_id = $2`,
    [senderId, clientId],
  )
}

export async function listPinnedMessages(
  core: Core,
  userId: string,
  chatId: string,
  now = Date.now(),
): Promise<Message[] | null> {
  const chat = await getChatItem(core, userId, chatId, now)
  if (!chat) return null
  const rows = await core.db.query<MessageRow>(
    `SELECT ${MESSAGE_COLUMNS} FROM messages
     WHERE chat_id = $1 AND pinned_at IS NOT NULL AND deleted_at IS NULL
       AND (expires_at IS NULL OR expires_at > $3)
       AND NOT EXISTS (SELECT 1 FROM message_hides h WHERE h.message_id = messages.id AND h.user_id = $2)
     ORDER BY pinned_at DESC LIMIT 20`,
    [chatId, userId, now],
  )
  return hydrateMessages(core, userId, rows, now)
}

/* ------------------------------------------------------------ Contacts */

export async function listContacts(
  core: Core,
  ownerId: string,
  now = Date.now(),
): Promise<Contact[]> {
  const rows = await core.db.query<{
    id: string
    email: string
    display_name: string | null
    username: string | null
    last_seen_at: number | null
    avatar_media_id: string | null
    last_seen_privacy: string
    profile_photo_privacy: string
  }>(
    `SELECT u.id, u.email, u.display_name, u.username, u.last_seen_at, u.avatar_media_id,
            u.last_seen_privacy, u.profile_photo_privacy
     FROM contacts c JOIN users u ON u.id = c.contact_id
     WHERE c.owner_id = $1
     ORDER BY LOWER(COALESCE(u.display_name, u.email))`,
    [ownerId],
  )
  const media = await getMediaRows(
    core.db,
    rows
      .map((row) => row.avatar_media_id)
      .filter((value): value is string => Boolean(value)),
  )
  const contacts: Contact[] = []
  for (const row of rows) {
    const avatar = row.avatar_media_id
      ? media.get(row.avatar_media_id)
      : undefined
    const showSeen = row.last_seen_privacy !== 'nobody'
    const showAvatar = row.profile_photo_privacy !== 'nobody'
    contacts.push({
      id: row.id,
      email: row.email,
      displayName: row.display_name,
      username: row.username,
      lastSeenAt: showSeen ? row.last_seen_at : null,
      avatarUrl: avatar && showAvatar ? await mediaUrl(core, avatar, now) : null,
    })
  }
  return contacts
}

/** Returns false when the contact already exists. */
export async function addContact(
  db: Db,
  ownerId: string,
  contactId: string,
  now = Date.now(),
): Promise<boolean> {
  const changed = await db.run(
    `INSERT INTO contacts (owner_id, contact_id, created_at)
     VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
    [ownerId, contactId, now],
  )
  return changed > 0
}

export async function removeContact(
  db: Db,
  ownerId: string,
  contactId: string,
): Promise<void> {
  await db.run(
    'DELETE FROM contacts WHERE owner_id = $1 AND contact_id = $2',
    [ownerId, contactId],
  )
}

export async function isContact(
  db: Db,
  ownerId: string,
  contactId: string,
): Promise<boolean> {
  const row = await db.one<{ found: number }>(
    'SELECT 1 AS found FROM contacts WHERE owner_id = $1 AND contact_id = $2',
    [ownerId, contactId],
  )
  return Boolean(row)
}

/* ------------------------------------------------------ Search / people */

export async function searchUsersByUsername(
  core: Core,
  viewerId: string,
  query: string,
  now = Date.now(),
): Promise<UserSearchItem[]> {
  const rows = await core.db.query<{
    id: string
    display_name: string | null
    username: string
    last_seen_at: number | null
    avatar_media_id: string | null
    is_contact: boolean
    last_seen_privacy: string
    profile_photo_privacy: string
  }>(
    `SELECT u.id, u.display_name, u.username, u.last_seen_at, u.avatar_media_id,
        EXISTS(SELECT 1 FROM contacts c WHERE c.owner_id = $1 AND c.contact_id = u.id) AS is_contact,
        u.last_seen_privacy, u.profile_photo_privacy
     FROM users u
     WHERE u.username IS NOT NULL AND u.discoverable = TRUE AND u.id != $1
       AND u.username LIKE $2 ESCAPE '\\'
       AND NOT EXISTS (
         SELECT 1 FROM blocks b
         WHERE (b.blocker_id = $1 AND b.blocked_id = u.id)
            OR (b.blocker_id = u.id AND b.blocked_id = $1)
       )
     ORDER BY u.username LIMIT 20`,
    [viewerId, `${LIKE_ESCAPE(query)}%`],
  )
  const media = await getMediaRows(
    core.db,
    rows
      .map((row) => row.avatar_media_id)
      .filter((value): value is string => Boolean(value)),
  )
  const users: UserSearchItem[] = []
  for (const row of rows) {
    const avatar = row.avatar_media_id
      ? media.get(row.avatar_media_id)
      : undefined
    const isContactRow = Boolean(row.is_contact)
    const showSeen =
      row.last_seen_privacy === 'everyone' ||
      (row.last_seen_privacy === 'contacts' && isContactRow)
    const showAvatar =
      row.profile_photo_privacy === 'everyone' ||
      (row.profile_photo_privacy === 'contacts' && isContactRow)
    users.push({
      id: row.id,
      displayName: row.display_name,
      username: row.username,
      lastSeenAt: showSeen ? row.last_seen_at : null,
      avatarUrl: avatar && showAvatar ? await mediaUrl(core, avatar, now) : null,
      isContact: isContactRow,
    })
  }
  return users
}

/* -------------------------------------------------------------- Blocks */

export async function isBlockedBetween(
  db: Db,
  a: string,
  b: string,
): Promise<boolean> {
  const row = await db.one<{ found: number }>(
    `SELECT 1 AS found FROM blocks
     WHERE (blocker_id = $1 AND blocked_id = $2) OR (blocker_id = $2 AND blocked_id = $1)
     LIMIT 1`,
    [a, b],
  )
  return Boolean(row)
}

export async function addBlock(
  db: Db,
  blockerId: string,
  blockedId: string,
  now = Date.now(),
): Promise<void> {
  await db.run(
    `INSERT INTO blocks (blocker_id, blocked_id, created_at) VALUES ($1, $2, $3)
     ON CONFLICT DO NOTHING`,
    [blockerId, blockedId, now],
  )
}

export async function removeBlock(
  db: Db,
  blockerId: string,
  blockedId: string,
): Promise<void> {
  await db.run(
    'DELETE FROM blocks WHERE blocker_id = $1 AND blocked_id = $2',
    [blockerId, blockedId],
  )
}

/* --------------------------------------------------------------- Chats */

/** Finds the direct chat for two users, or creates it. */
export async function findOrCreateDirectChat(
  db: Db,
  userId: string,
  targetId: string,
  now = Date.now(),
): Promise<string> {
  const key = [userId, targetId].sort().join(':')
  const existing = await db.one<{ id: string }>(
    "SELECT id FROM chats WHERE direct_key = $1 AND kind = 'direct'",
    [key],
  )
  if (existing) {
    await db.run(
      `INSERT INTO chat_members (chat_id, user_id, role, joined_at, last_read_at)
       VALUES ($1, $2, 'member', $3, $4), ($1, $5, 'member', $3, $4)
       ON CONFLICT DO NOTHING`,
      [existing.id, userId, now, now, targetId],
    )
    return existing.id
  }
  const id = crypto.randomUUID()
  const created = await db.run(
    `INSERT INTO chats (id, user_id, kind, name, direct_key, created_at, updated_at)
     VALUES ($1, $2, 'direct', '', $3, $4, $5) ON CONFLICT DO NOTHING`,
    [id, userId, key, now, now],
  )
  const chat = await db.one<{ id: string }>(
    "SELECT id FROM chats WHERE direct_key = $1 AND kind = 'direct'",
    [key],
  )
  const chatId = chat!.id
  if (created > 0) {
    await db.run(
      `INSERT INTO chat_members (chat_id, user_id, role, joined_at, last_read_at)
       VALUES ($1, $2, 'member', $3, $4), ($1, $5, 'member', $3, $4)
       ON CONFLICT DO NOTHING`,
      [chatId, userId, now, now, targetId],
    )
  } else {
    await db.run(
      `INSERT INTO chat_members (chat_id, user_id, role, joined_at, last_read_at)
       VALUES ($1, $2, 'member', $3, $4)
       ON CONFLICT DO NOTHING`,
      [chatId, userId, now, now],
    )
    await db.run(
      `INSERT INTO chat_members (chat_id, user_id, role, joined_at, last_read_at)
       VALUES ($1, $2, 'member', $3, $4)
       ON CONFLICT DO NOTHING`,
      [chatId, targetId, now, now],
    )
  }
  return chatId
}

export async function createGroupOrChannel(
  db: Db,
  ownerId: string,
  kind: 'group' | 'channel',
  name: string,
  visibility: ChatVisibility,
  memberIds: string[],
  now = Date.now(),
): Promise<string> {
  const id = crypto.randomUUID()
  await db.transaction(async (tx) => {
    await tx.run(
      `INSERT INTO chats (id, user_id, kind, name, visibility, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [id, ownerId, kind, name, visibility, now, now],
    )
    await tx.run(
      `INSERT INTO chat_members (chat_id, user_id, role, joined_at, last_read_at)
       VALUES ($1, $2, 'owner', $3, $4)`,
      [id, ownerId, now, now],
    )
    for (const memberId of memberIds) {
      await tx.run(
        `INSERT INTO chat_members (chat_id, user_id, role, joined_at, last_read_at)
         VALUES ($1, $2, 'member', $3, $4) ON CONFLICT DO NOTHING`,
        [id, memberId, now, now],
      )
    }
  })
  return id
}

/** Creates a secret chat between two users (never collides with direct_key). */
export async function createSecretChat(
  db: Db,
  ownerId: string,
  targetId: string,
  autoDeleteSeconds = 0,
  now = Date.now(),
): Promise<string> {
  const id = crypto.randomUUID()
  await db.transaction(async (tx) => {
    await tx.run(
      `INSERT INTO chats (id, user_id, kind, name, auto_delete_seconds, created_at, updated_at)
       VALUES ($1, $2, 'secret', '', $3, $4, $5)`,
      [id, ownerId, autoDeleteSeconds, now, now],
    )
    await tx.run(
      `INSERT INTO chat_members (chat_id, user_id, role, joined_at, last_read_at)
       VALUES ($1, $2, 'member', $4, $4), ($1, $3, 'member', $4, $4)`,
      [id, ownerId, targetId, now],
    )
  })
  return id
}

/** Returns false when the user is already a member. */
export async function addChatMember(
  db: Db,
  chatId: string,
  userId: string,
  now = Date.now(),
): Promise<boolean> {
  await db.run('DELETE FROM chat_bans WHERE chat_id = $1 AND user_id = $2', [
    chatId,
    userId,
  ])
  const changed = await db.run(
    `INSERT INTO chat_members (chat_id, user_id, role, joined_at, last_read_at)
     VALUES ($1, $2, 'member', $3, $4) ON CONFLICT DO NOTHING`,
    [chatId, userId, now, now],
  )
  return changed > 0
}

export async function isChatBanned(
  db: Db,
  chatId: string,
  userId: string,
): Promise<boolean> {
  const row = await db.one<{ found: number }>(
    'SELECT 1 AS found FROM chat_bans WHERE chat_id = $1 AND user_id = $2',
    [chatId, userId],
  )
  return Boolean(row)
}

export async function leaveChat(
  db: Db,
  chatId: string,
  userId: string,
): Promise<void> {
  await db.run(
    'DELETE FROM chat_members WHERE chat_id = $1 AND user_id = $2',
    [chatId, userId],
  )
}

/** Removes a member. Optionally bans them from the public chat. */
export async function removeChatMember(
  db: Db,
  chatId: string,
  userId: string,
  ban: boolean,
  now = Date.now(),
): Promise<void> {
  await db.run(
    'DELETE FROM chat_members WHERE chat_id = $1 AND user_id = $2',
    [chatId, userId],
  )
  if (ban) {
    await db.run(
      `INSERT INTO chat_bans (chat_id, user_id, created_at) VALUES ($1, $2, $3)
       ON CONFLICT DO NOTHING`,
      [chatId, userId, now],
    )
  }
}

export async function setMemberRole(
  db: Db,
  chatId: string,
  userId: string,
  role: 'admin' | 'member',
): Promise<boolean> {
  const changed = await db.run(
    "UPDATE chat_members SET role = $1 WHERE chat_id = $2 AND user_id = $3 AND role != 'owner'",
    [role, chatId, userId],
  )
  return changed > 0
}

export async function updateChatRow(
  db: Db,
  chatId: string,
  fields: {
    name?: string
    visibility?: ChatVisibility
    avatar_media_id?: string | null
    username?: string | null
    description?: string | null
    rules?: string | null
    slow_mode_seconds?: number
    join_approval?: boolean
    is_forum?: boolean
    discussion_chat_id?: string | null
    welcome_message?: string | null
    auto_delete_seconds?: number
    allowed_reactions?: string | null
    default_permissions?: string | null
  },
  now = Date.now(),
): Promise<void> {
  const sets: string[] = []
  const params: unknown[] = [chatId, now]
  const add = (column: string, value: unknown) => {
    params.push(value)
    sets.push(`${column} = $${params.length}`)
  }
  if (fields.name !== undefined) add('name', fields.name)
  if (fields.visibility !== undefined) add('visibility', fields.visibility)
  if (fields.avatar_media_id !== undefined)
    add('avatar_media_id', fields.avatar_media_id)
  if (fields.username !== undefined) add('username', fields.username)
  if (fields.description !== undefined) add('description', fields.description)
  if (fields.rules !== undefined) add('rules', fields.rules)
  if (fields.slow_mode_seconds !== undefined)
    add('slow_mode_seconds', fields.slow_mode_seconds)
  if (fields.join_approval !== undefined)
    add('join_approval', fields.join_approval)
  if (fields.is_forum !== undefined) add('is_forum', fields.is_forum)
  if (fields.discussion_chat_id !== undefined)
    add('discussion_chat_id', fields.discussion_chat_id)
  if (fields.welcome_message !== undefined)
    add('welcome_message', fields.welcome_message)
  if (fields.auto_delete_seconds !== undefined)
    add('auto_delete_seconds', fields.auto_delete_seconds)
  if (fields.allowed_reactions !== undefined)
    add('allowed_reactions', fields.allowed_reactions)
  if (fields.default_permissions !== undefined)
    add('default_permissions', fields.default_permissions)
  if (sets.length === 0) return
  await db.run(
    `UPDATE chats SET ${sets.join(', ')}, updated_at = $2 WHERE id = $1`,
    params,
  )
}

/** Deletes a group or channel with its messages and media references. */
export async function deleteChatData(
  core: Core,
  chatId: string,
  now = Date.now(),
): Promise<void> {
  const mediaRows = await core.db.query<{ media_id: string }>(
    'SELECT DISTINCT media_id FROM messages WHERE chat_id = $1 AND media_id IS NOT NULL',
    [chatId],
  )
  const messageIds = 'SELECT id FROM messages WHERE chat_id = $1'
  await core.db.transaction(async (tx) => {
    await tx.run(
      `DELETE FROM reactions WHERE message_id IN (${messageIds})`,
      [chatId],
    )
    await tx.run(
      `DELETE FROM message_views WHERE message_id IN (${messageIds})`,
      [chatId],
    )
    await tx.run(
      `DELETE FROM message_edits WHERE message_id IN (${messageIds})`,
      [chatId],
    )
    await tx.run(
      `DELETE FROM message_hides WHERE message_id IN (${messageIds})`,
      [chatId],
    )
    await tx.run(
      `DELETE FROM message_mentions WHERE message_id IN (${messageIds})`,
      [chatId],
    )
    await tx.run(
      `DELETE FROM message_hashtags WHERE message_id IN (${messageIds})`,
      [chatId],
    )
    await tx.run(
      `DELETE FROM message_reminders WHERE chat_id = $1`,
      [chatId],
    )
    await tx.run(
      `DELETE FROM message_marks WHERE message_id IN (${messageIds})`,
      [chatId],
    )
    await tx.run(
      `DELETE FROM collection_messages WHERE message_id IN (${messageIds})`,
      [chatId],
    )
    await tx.run(
      `DELETE FROM poll_votes WHERE poll_id IN (SELECT id FROM polls WHERE chat_id = $1)`,
      [chatId],
    )
    await tx.run(
      `DELETE FROM poll_options WHERE poll_id IN (SELECT id FROM polls WHERE chat_id = $1)`,
      [chatId],
    )
    await tx.run('DELETE FROM polls WHERE chat_id = $1', [chatId])
    await tx.run('DELETE FROM messages WHERE chat_id = $1', [chatId])
    await tx.run('DELETE FROM chat_drafts WHERE chat_id = $1', [chatId])
    await tx.run('DELETE FROM scheduled_messages WHERE chat_id = $1', [chatId])
    await tx.run('DELETE FROM chat_invites WHERE chat_id = $1', [chatId])
    await tx.run('DELETE FROM chat_join_requests WHERE chat_id = $1', [chatId])
    await tx.run('DELETE FROM chat_filters WHERE chat_id = $1', [chatId])
    await tx.run('DELETE FROM moderation_log WHERE chat_id = $1', [chatId])
    await tx.run('DELETE FROM chat_topics WHERE chat_id = $1', [chatId])
    await tx.run('DELETE FROM folder_chats WHERE chat_id = $1', [chatId])
    await tx.run('DELETE FROM folder_excluded_chats WHERE chat_id = $1', [chatId])
    await tx.run('DELETE FROM chat_members WHERE chat_id = $1', [chatId])
    await tx.run('DELETE FROM chat_bans WHERE chat_id = $1', [chatId])
    await tx.run('DELETE FROM calls WHERE chat_id = $1', [chatId])
    await tx.run('DELETE FROM chats WHERE id = $1', [chatId])
  })
  for (const row of mediaRows) {
    await releaseMediaIfUnused(core, row.media_id, now)
  }
}

export async function searchChatsAndMessages(
  core: Core,
  user: ChatOwner,
  query: string,
  now = Date.now(),
): Promise<SearchResults> {
  const chats = await listChats(core, user, now)
  const needle = query.toLowerCase()
  const chatNames = new Map(chats.map((chat) => [chat.id, chat]))
  const matchingChats = chats
    .filter(
      (chat) =>
        chat.kind !== FCHAT_KIND &&
        (chat.name.toLowerCase().includes(needle) ||
          (chat.lastMessage ?? '').toLowerCase().includes(needle)),
    )
    .slice(0, 20)
  const rows = await core.db.query<{
    id: string
    chat_id: string
    kind: MessageKind
    body: string
    created_at: number
    sender_id: string
    display_name: string | null
  }>(
    `SELECT m.id, m.chat_id, m.kind, m.body, m.created_at, m.sender_id, u.display_name
     FROM messages m
     JOIN chat_members cm ON cm.chat_id = m.chat_id AND cm.user_id = $1
     JOIN chats c ON c.id = m.chat_id
     LEFT JOIN users u ON u.id = m.sender_id
     WHERE m.deleted_at IS NULL AND m.body != '' AND m.body ILIKE $2 ESCAPE '\\'
       AND (m.expires_at IS NULL OR m.expires_at > $3)
       AND NOT EXISTS (SELECT 1 FROM message_hides h WHERE h.message_id = m.id AND h.user_id = $1)
     ORDER BY m.seq DESC LIMIT 20`,
    [user.id, `%${LIKE_ESCAPE(query)}%`, now],
  )
  const messages = rows
    .filter((row) => chatNames.has(row.chat_id))
    .map((row) => {
      const chat = chatNames.get(row.chat_id)!
      return {
        id: row.id,
        chatId: row.chat_id,
        chatName: chat.name,
        chatKind: chat.kind,
        senderName:
          row.sender_id === FCHAT_SENDER
            ? FCHAT_NAME
            : (row.display_name ?? 'User'),
        body: row.body,
        kind: row.kind,
        createdAt: row.created_at,
      }
    })
  return { chats: matchingChats, messages }
}

export async function discoverPublicChats(
  core: Core,
  userId: string,
  query: string,
  now = Date.now(),
): Promise<DiscoverItem[]> {
  const trimmed = query.trim()
  const pattern = `%${LIKE_ESCAPE(trimmed)}%`
  const rows = await core.db.query<{
    id: string
    kind: 'group' | 'channel'
    name: string
    visibility: ChatVisibility
    avatar_media_id: string | null
    member_count: number
    joined: boolean
  }>(
    `SELECT c.id, c.kind, c.name, c.visibility, c.avatar_media_id,
        (SELECT COUNT(*) FROM chat_members x WHERE x.chat_id = c.id) AS member_count,
        EXISTS(SELECT 1 FROM chat_members y WHERE y.chat_id = c.id AND y.user_id = $1) AS joined
     FROM chats c
     WHERE c.kind IN ('group', 'channel') AND c.visibility = 'public'
       AND ($2 = '' OR c.name ILIKE $3 ESCAPE '\\')
     ORDER BY c.updated_at DESC, c.id DESC LIMIT 30`,
    [userId, trimmed, pattern],
  )
  const media = await getMediaRows(
    core.db,
    rows
      .map((row) => row.avatar_media_id)
      .filter((value): value is string => Boolean(value)),
  )
  const items: DiscoverItem[] = []
  for (const row of rows) {
    const avatar = row.avatar_media_id
      ? media.get(row.avatar_media_id)
      : undefined
    items.push({
      id: row.id,
      kind: row.kind,
      name: row.name,
      visibility: row.visibility,
      memberCount: Number(row.member_count),
      joined: Boolean(row.joined),
      avatarUrl: avatar ? await mediaUrl(core, avatar, now) : null,
    })
  }
  return items
}

/** Users who should hear when this user comes online or goes offline. */
export async function listPresencePeers(
  db: Db,
  userId: string,
): Promise<string[]> {
  const peers = await db.query<{ user_id: string }>(
    `SELECT cm2.user_id
     FROM chat_members cm1
     JOIN chats c ON c.id = cm1.chat_id AND c.kind = 'direct'
     JOIN chat_members cm2 ON cm2.chat_id = cm1.chat_id AND cm2.user_id != $1
     WHERE cm1.user_id = $1
     UNION
     SELECT owner_id AS user_id FROM contacts WHERE contact_id = $1`,
    [userId],
  )
  return peers.map((row) => row.user_id)
}

/** Checks whether a message's media can be forwarded (not expired). */
export function canForwardMedia(row: MediaRow, now: number): boolean {
  return !isMediaGone(row, now)
}

