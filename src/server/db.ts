import type { User } from '../shared/types'

/**
 * Small database interface. Production uses Postgres (`pg`), tests use PGlite
 * (Postgres in WebAssembly). All SQL uses Postgres `$1` placeholders.
 */
export interface Db {
  query<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<T[]>
  one<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<T | null>
  /** Returns the number of changed rows. */
  run(sql: string, params?: unknown[]): Promise<number>
  transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T>
  close(): Promise<void>
}

export function wrapPool(
  query: (sql: string, params: unknown[]) => Promise<{ rows: unknown[]; rowCount: number | null }>,
  end: () => Promise<void>,
): Db {
  const db: Db = {
    async query<T>(sql: string, params: unknown[] = []) {
      const result = await query(sql, params)
      return result.rows as T[]
    },
    async one<T>(sql: string, params: unknown[] = []) {
      const rows = await db.query<T>(sql, params)
      return rows[0] ?? null
    },
    async run(sql: string, params: unknown[] = []) {
      const result = await query(sql, params)
      return result.rowCount ?? 0
    },
    async transaction<T>(fn: (tx: Db) => Promise<T>) {
      // A wrapper without a pooled client runs the steps in order. Real
      // Postgres overrides this with BEGIN / COMMIT on one client.
      return fn(db)
    },
    close: end,
  }
  return db
}

const schema: string[] = [
  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    email_verified_at DOUBLE PRECISION NOT NULL,
    display_name TEXT,
    username TEXT,
    last_seen_at DOUBLE PRECISION,
    password_hash TEXT,
    password_set_at DOUBLE PRECISION,
    avatar_media_id TEXT,
    discoverable BOOLEAN NOT NULL DEFAULT TRUE,
    dm_policy TEXT NOT NULL DEFAULT 'everyone',
    created_at DOUBLE PRECISION NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS users_username_unique ON users(username) WHERE username IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS verification_codes (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    code_hash TEXT NOT NULL,
    purpose TEXT NOT NULL DEFAULT 'signup',
    delivery TEXT NOT NULL DEFAULT 'email',
    attempts INTEGER NOT NULL DEFAULT 0,
    expires_at DOUBLE PRECISION NOT NULL,
    consumed_at DOUBLE PRECISION,
    created_at DOUBLE PRECISION NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS verification_codes_email_created ON verification_codes(email, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    user_agent TEXT,
    created_at DOUBLE PRECISION NOT NULL,
    expires_at DOUBLE PRECISION NOT NULL,
    last_seen_at DOUBLE PRECISION NOT NULL,
    revoked_at DOUBLE PRECISION
  )`,
  `CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id)`,
  `CREATE TABLE IF NOT EXISTS media (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size_bytes DOUBLE PRECISION NOT NULL,
    file_name TEXT,
    duration_ms DOUBLE PRECISION,
    width INTEGER,
    height INTEGER,
    storage_key TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'pending',
    expires_at DOUBLE PRECISION,
    deleted_at DOUBLE PRECISION,
    created_at DOUBLE PRECISION NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS media_owner ON media(owner_id)`,
  `CREATE INDEX IF NOT EXISTS media_expiry ON media(expires_at) WHERE deleted_at IS NULL`,
  `CREATE TABLE IF NOT EXISTS chats (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    visibility TEXT,
    direct_key TEXT,
    avatar_media_id TEXT,
    created_at DOUBLE PRECISION NOT NULL,
    updated_at DOUBLE PRECISION NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS chats_fchat_per_user ON chats(user_id) WHERE kind = 'fchat'`,
  `CREATE UNIQUE INDEX IF NOT EXISTS chats_saved_per_user ON chats(user_id) WHERE kind = 'saved'`,
  `CREATE UNIQUE INDEX IF NOT EXISTS chats_direct_key ON chats(direct_key) WHERE direct_key IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS chats_visibility ON chats(kind, visibility)`,
  `CREATE TABLE IF NOT EXISTS chat_members (
    chat_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'member',
    joined_at DOUBLE PRECISION NOT NULL,
    last_read_at DOUBLE PRECISION NOT NULL DEFAULT 0,
    muted BOOLEAN NOT NULL DEFAULT FALSE,
    PRIMARY KEY (chat_id, user_id)
  )`,
  `CREATE INDEX IF NOT EXISTS chat_members_user ON chat_members(user_id)`,
  `CREATE TABLE IF NOT EXISTS chat_bans (
    chat_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    created_at DOUBLE PRECISION NOT NULL,
    PRIMARY KEY (chat_id, user_id)
  )`,
  `CREATE TABLE IF NOT EXISTS messages (
    seq BIGSERIAL,
    id TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL,
    sender TEXT NOT NULL,
    sender_id TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'text',
    body TEXT NOT NULL DEFAULT '',
    media_id TEXT,
    reply_to_id TEXT,
    client_id TEXT,
    forwarded_from_id TEXT,
    pinned_at DOUBLE PRECISION,
    pinned_by TEXT,
    edited_at DOUBLE PRECISION,
    deleted_at DOUBLE PRECISION,
    created_at DOUBLE PRECISION NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS messages_chat_seq ON messages(chat_id, seq)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS messages_sender_client ON messages(sender_id, client_id) WHERE client_id IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS reactions (
    message_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    emoji TEXT NOT NULL,
    created_at DOUBLE PRECISION NOT NULL,
    PRIMARY KEY (message_id, user_id, emoji)
  )`,
  `CREATE TABLE IF NOT EXISTS contacts (
    owner_id TEXT NOT NULL,
    contact_id TEXT NOT NULL,
    created_at DOUBLE PRECISION NOT NULL,
    PRIMARY KEY (owner_id, contact_id)
  )`,
  `CREATE TABLE IF NOT EXISTS blocks (
    blocker_id TEXT NOT NULL,
    blocked_id TEXT NOT NULL,
    created_at DOUBLE PRECISION NOT NULL,
    PRIMARY KEY (blocker_id, blocked_id)
  )`,
  `CREATE TABLE IF NOT EXISTS reports (
    id TEXT PRIMARY KEY,
    reporter_id TEXT NOT NULL,
    target_type TEXT NOT NULL,
    target_id TEXT NOT NULL,
    reason TEXT NOT NULL,
    note TEXT,
    created_at DOUBLE PRECISION NOT NULL
  )`,

  /* ---- Extra columns on existing tables (safe to re-run) ---- */
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS bio TEXT`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS emoji_status TEXT`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS last_seen_privacy TEXT NOT NULL DEFAULT 'everyone'`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS profile_photo_privacy TEXT NOT NULL DEFAULT 'everyone'`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS read_receipts BOOLEAN NOT NULL DEFAULT TRUE`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS typing_indicator BOOLEAN NOT NULL DEFAULT TRUE`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS story_privacy TEXT NOT NULL DEFAULT 'contacts'`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS calls_privacy TEXT NOT NULL DEFAULT 'everyone'`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS group_invite_privacy TEXT NOT NULL DEFAULT 'everyone'`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS auto_archive_new BOOLEAN NOT NULL DEFAULT FALSE`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS default_folder_id TEXT`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS preferences TEXT NOT NULL DEFAULT '{}'`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS business_name TEXT`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS business_hours TEXT`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS business_location TEXT`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS business_greeting TEXT`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS business_away TEXT`,

  `ALTER TABLE chats ADD COLUMN IF NOT EXISTS username TEXT`,
  `ALTER TABLE chats ADD COLUMN IF NOT EXISTS description TEXT`,
  `ALTER TABLE chats ADD COLUMN IF NOT EXISTS rules TEXT`,
  `ALTER TABLE chats ADD COLUMN IF NOT EXISTS slow_mode_seconds INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE chats ADD COLUMN IF NOT EXISTS join_approval BOOLEAN NOT NULL DEFAULT FALSE`,
  `ALTER TABLE chats ADD COLUMN IF NOT EXISTS is_forum BOOLEAN NOT NULL DEFAULT FALSE`,
  `ALTER TABLE chats ADD COLUMN IF NOT EXISTS discussion_chat_id TEXT`,
  `ALTER TABLE chats ADD COLUMN IF NOT EXISTS welcome_message TEXT`,
  `ALTER TABLE chats ADD COLUMN IF NOT EXISTS auto_delete_seconds INTEGER NOT NULL DEFAULT 0`,
  `CREATE UNIQUE INDEX IF NOT EXISTS chats_username_unique ON chats(username) WHERE username IS NOT NULL`,

  `ALTER TABLE chat_members ADD COLUMN IF NOT EXISTS archived BOOLEAN NOT NULL DEFAULT FALSE`,
  `ALTER TABLE chat_members ADD COLUMN IF NOT EXISTS pinned BOOLEAN NOT NULL DEFAULT FALSE`,
  `ALTER TABLE chat_members ADD COLUMN IF NOT EXISTS pinned_at DOUBLE PRECISION`,
  `ALTER TABLE chat_members ADD COLUMN IF NOT EXISTS muted_until DOUBLE PRECISION`,
  `ALTER TABLE chat_members ADD COLUMN IF NOT EXISTS notify_level TEXT NOT NULL DEFAULT 'all'`,
  `ALTER TABLE chat_members ADD COLUMN IF NOT EXISTS permissions TEXT`,
  `ALTER TABLE chat_members ADD COLUMN IF NOT EXISTS custom_title TEXT`,
  `ALTER TABLE chat_members ADD COLUMN IF NOT EXISTS restricted_until DOUBLE PRECISION`,
  `ALTER TABLE chat_members ADD COLUMN IF NOT EXISTS last_sent_at DOUBLE PRECISION`,
  `ALTER TABLE chat_bans ADD COLUMN IF NOT EXISTS until DOUBLE PRECISION`,
  `ALTER TABLE chat_bans ADD COLUMN IF NOT EXISTS reason TEXT`,
  `ALTER TABLE chat_bans ADD COLUMN IF NOT EXISTS banned_by TEXT`,
  `ALTER TABLE messages ADD COLUMN IF NOT EXISTS expires_at DOUBLE PRECISION`,
  `ALTER TABLE messages ADD COLUMN IF NOT EXISTS silent BOOLEAN NOT NULL DEFAULT FALSE`,
  `ALTER TABLE messages ADD COLUMN IF NOT EXISTS topic_id TEXT`,
  `ALTER TABLE messages ADD COLUMN IF NOT EXISTS poll_id TEXT`,
  `ALTER TABLE messages ADD COLUMN IF NOT EXISTS preview TEXT`,
  `ALTER TABLE messages ADD COLUMN IF NOT EXISTS reply_markup TEXT`,
  `ALTER TABLE messages ADD COLUMN IF NOT EXISTS discussion_message_id TEXT`,
  `ALTER TABLE messages ADD COLUMN IF NOT EXISTS channel_post_id TEXT`,

  /* ---- New tables ---- */
  `CREATE TABLE IF NOT EXISTS message_edits (
    id TEXT PRIMARY KEY, message_id TEXT NOT NULL, body TEXT NOT NULL, kind TEXT NOT NULL,
    edited_at DOUBLE PRECISION NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS message_edits_msg ON message_edits(message_id, edited_at)`,
  `CREATE TABLE IF NOT EXISTS message_hides (
    message_id TEXT NOT NULL, user_id TEXT NOT NULL, hidden_at DOUBLE PRECISION NOT NULL,
    PRIMARY KEY (message_id, user_id)
  )`,
  `CREATE TABLE IF NOT EXISTS message_mentions (
    message_id TEXT NOT NULL, user_id TEXT NOT NULL, created_at DOUBLE PRECISION NOT NULL,
    PRIMARY KEY (message_id, user_id)
  )`,
  `CREATE TABLE IF NOT EXISTS message_hashtags (
    message_id TEXT NOT NULL, tag TEXT NOT NULL,
    PRIMARY KEY (message_id, tag)
  )`,
  `CREATE INDEX IF NOT EXISTS message_hashtags_tag ON message_hashtags(tag)`,
  `CREATE TABLE IF NOT EXISTS message_reminders (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, message_id TEXT NOT NULL, chat_id TEXT NOT NULL,
    remind_at DOUBLE PRECISION NOT NULL, sent_at DOUBLE PRECISION, created_at DOUBLE PRECISION NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS message_marks (
    user_id TEXT NOT NULL, message_id TEXT NOT NULL, bookmark BOOLEAN NOT NULL DEFAULT FALSE,
    important BOOLEAN NOT NULL DEFAULT FALSE, note TEXT, tags TEXT,
    updated_at DOUBLE PRECISION NOT NULL, PRIMARY KEY (user_id, message_id)
  )`,
  `CREATE TABLE IF NOT EXISTS message_collections (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL,
    created_at DOUBLE PRECISION NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS collection_messages (
    collection_id TEXT NOT NULL, message_id TEXT NOT NULL, added_at DOUBLE PRECISION NOT NULL,
    PRIMARY KEY (collection_id, message_id)
  )`,
  `CREATE TABLE IF NOT EXISTS quick_replies (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
    created_at DOUBLE PRECISION NOT NULL, updated_at DOUBLE PRECISION NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS chat_drafts (
    chat_id TEXT NOT NULL, user_id TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
    reply_to_id TEXT, updated_at DOUBLE PRECISION NOT NULL, PRIMARY KEY (chat_id, user_id)
  )`,
  `CREATE TABLE IF NOT EXISTS scheduled_messages (
    id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, sender_id TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'text',
    body TEXT NOT NULL DEFAULT '', media_id TEXT, reply_to_id TEXT, client_id TEXT,
    silent BOOLEAN NOT NULL DEFAULT FALSE, topic_id TEXT, scheduled_for DOUBLE PRECISION NOT NULL,
    created_at DOUBLE PRECISION NOT NULL, sent_at DOUBLE PRECISION, cancelled_at DOUBLE PRECISION, message_id TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS scheduled_due ON scheduled_messages(scheduled_for) WHERE sent_at IS NULL AND cancelled_at IS NULL`,
  `CREATE TABLE IF NOT EXISTS chat_folders (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, icon TEXT,
    include_rule TEXT, exclude_rule TEXT, position INTEGER NOT NULL DEFAULT 0,
    created_at DOUBLE PRECISION NOT NULL, updated_at DOUBLE PRECISION NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS folder_chats (
    folder_id TEXT NOT NULL, chat_id TEXT NOT NULL, added_at DOUBLE PRECISION NOT NULL,
    PRIMARY KEY (folder_id, chat_id)
  )`,
  `CREATE TABLE IF NOT EXISTS folder_excluded_chats (
    folder_id TEXT NOT NULL, chat_id TEXT NOT NULL, PRIMARY KEY (folder_id, chat_id)
  )`,
  `CREATE TABLE IF NOT EXISTS folder_shares (
    token TEXT PRIMARY KEY, folder_id TEXT NOT NULL, created_by TEXT NOT NULL,
    created_at DOUBLE PRECISION NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS chat_invites (
    code TEXT PRIMARY KEY, chat_id TEXT NOT NULL, creator_id TEXT NOT NULL,
    expires_at DOUBLE PRECISION, max_uses INTEGER, uses INTEGER NOT NULL DEFAULT 0,
    requires_approval BOOLEAN NOT NULL DEFAULT FALSE, created_at DOUBLE PRECISION NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS chat_join_requests (
    id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, user_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
    created_at DOUBLE PRECISION NOT NULL, decided_at DOUBLE PRECISION, decided_by TEXT,
    UNIQUE (chat_id, user_id)
  )`,
  `CREATE TABLE IF NOT EXISTS chat_filters (
    id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, keyword TEXT NOT NULL, action TEXT NOT NULL,
    created_by TEXT NOT NULL, created_at DOUBLE PRECISION NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS moderation_log (
    id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, actor_id TEXT NOT NULL, target_user_id TEXT,
    action TEXT NOT NULL, details TEXT, created_at DOUBLE PRECISION NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS chat_topics (
    id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, name TEXT NOT NULL, icon_color TEXT,
    closed BOOLEAN NOT NULL DEFAULT FALSE, pinned BOOLEAN NOT NULL DEFAULT FALSE,
    created_by TEXT NOT NULL, created_at DOUBLE PRECISION NOT NULL, updated_at DOUBLE PRECISION NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS polls (
    id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, message_id TEXT, creator_id TEXT NOT NULL,
    question TEXT NOT NULL, anonymous BOOLEAN NOT NULL DEFAULT TRUE, quiz BOOLEAN NOT NULL DEFAULT FALSE,
    multiple_choice BOOLEAN NOT NULL DEFAULT FALSE, closed BOOLEAN NOT NULL DEFAULT FALSE,
    closes_at DOUBLE PRECISION, created_at DOUBLE PRECISION NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS poll_options (
    id TEXT PRIMARY KEY, poll_id TEXT NOT NULL, text TEXT NOT NULL, position INTEGER NOT NULL,
    is_correct BOOLEAN NOT NULL DEFAULT FALSE
  )`,
  `CREATE TABLE IF NOT EXISTS poll_votes (
    poll_id TEXT NOT NULL, option_id TEXT NOT NULL, user_id TEXT NOT NULL, created_at DOUBLE PRECISION NOT NULL,
    PRIMARY KEY (poll_id, user_id, option_id)
  )`,
  `CREATE TABLE IF NOT EXISTS stories (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, chat_id TEXT, caption TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'photo', audience TEXT NOT NULL DEFAULT 'contacts',
    expires_at DOUBLE PRECISION NOT NULL, created_at DOUBLE PRECISION NOT NULL,
    repost_of TEXT, deleted_at DOUBLE PRECISION
  )`,
  `CREATE INDEX IF NOT EXISTS stories_user ON stories(user_id, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS story_media (
    story_id TEXT NOT NULL, media_id TEXT NOT NULL, position INTEGER NOT NULL, PRIMARY KEY (story_id, media_id)
  )`,
  `CREATE TABLE IF NOT EXISTS story_views (
    story_id TEXT NOT NULL, user_id TEXT NOT NULL, viewed_at DOUBLE PRECISION NOT NULL,
    PRIMARY KEY (story_id, user_id)
  )`,
  `CREATE TABLE IF NOT EXISTS story_reactions (
    story_id TEXT NOT NULL, user_id TEXT NOT NULL, emoji TEXT NOT NULL,
    PRIMARY KEY (story_id, user_id)
  )`,
  `CREATE TABLE IF NOT EXISTS story_hidden (
    story_id TEXT NOT NULL, user_id TEXT NOT NULL, PRIMARY KEY (story_id, user_id)
  )`,
  `CREATE TABLE IF NOT EXISTS story_allowed (
    story_id TEXT NOT NULL, user_id TEXT NOT NULL, PRIMARY KEY (story_id, user_id)
  )`,
  `CREATE TABLE IF NOT EXISTS story_replies (
    id TEXT PRIMARY KEY, story_id TEXT NOT NULL, user_id TEXT NOT NULL, body TEXT NOT NULL,
    created_at DOUBLE PRECISION NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS story_highlights (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, title TEXT NOT NULL, cover_media_id TEXT,
    created_at DOUBLE PRECISION NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS highlight_stories (
    highlight_id TEXT NOT NULL, story_id TEXT NOT NULL, position INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (highlight_id, story_id)
  )`,
  `CREATE TABLE IF NOT EXISTS close_friends (
    owner_id TEXT NOT NULL, user_id TEXT NOT NULL, created_at DOUBLE PRECISION NOT NULL,
    PRIMARY KEY (owner_id, user_id)
  )`,
  `CREATE TABLE IF NOT EXISTS follows (
    follower_id TEXT NOT NULL, following_id TEXT NOT NULL, created_at DOUBLE PRECISION NOT NULL,
    PRIMARY KEY (follower_id, following_id)
  )`,
  `CREATE TABLE IF NOT EXISTS posts (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', visibility TEXT NOT NULL DEFAULT 'public',
    repost_of TEXT, created_at DOUBLE PRECISION NOT NULL, deleted_at DOUBLE PRECISION
  )`,
  `CREATE TABLE IF NOT EXISTS post_media (
    post_id TEXT NOT NULL, media_id TEXT NOT NULL, position INTEGER NOT NULL, PRIMARY KEY (post_id, media_id)
  )`,
  `CREATE TABLE IF NOT EXISTS post_likes (
    post_id TEXT NOT NULL, user_id TEXT NOT NULL, created_at DOUBLE PRECISION NOT NULL,
    PRIMARY KEY (post_id, user_id)
  )`,
  `CREATE TABLE IF NOT EXISTS post_comments (
    id TEXT PRIMARY KEY, post_id TEXT NOT NULL, user_id TEXT NOT NULL, body TEXT NOT NULL,
    created_at DOUBLE PRECISION NOT NULL, deleted_at DOUBLE PRECISION
  )`,
  `CREATE TABLE IF NOT EXISTS calls (
    id TEXT PRIMARY KEY, chat_id TEXT, creator_id TEXT NOT NULL, callee_id TEXT,
    kind TEXT NOT NULL DEFAULT 'voice', title TEXT, scheduled_for DOUBLE PRECISION,
    started_at DOUBLE PRECISION, ended_at DOUBLE PRECISION, status TEXT NOT NULL DEFAULT 'active',
    link_token TEXT, creator_joined BOOLEAN NOT NULL DEFAULT TRUE, created_at DOUBLE PRECISION NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS call_participants (
    call_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'participant',
    state TEXT NOT NULL DEFAULT 'invited', muted BOOLEAN NOT NULL DEFAULT FALSE,
    video BOOLEAN NOT NULL DEFAULT FALSE, screen_share BOOLEAN NOT NULL DEFAULT FALSE,
    raised_hand BOOLEAN NOT NULL DEFAULT FALSE, joined_at DOUBLE PRECISION, left_at DOUBLE PRECISION,
    PRIMARY KEY (call_id, user_id)
  )`,
  `CREATE TABLE IF NOT EXISTS push_tokens (
    token TEXT PRIMARY KEY, user_id TEXT NOT NULL, platform TEXT NOT NULL DEFAULT 'android',
    device_id TEXT, created_at DOUBLE PRECISION NOT NULL, last_used_at DOUBLE PRECISION NOT NULL,
    failure_count INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS push_tokens_user ON push_tokens(user_id)`,
  `CREATE TABLE IF NOT EXISTS security_log (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, event TEXT NOT NULL, ip TEXT, user_agent TEXT,
    details TEXT, created_at DOUBLE PRECISION NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS notes (
    id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, chat_id TEXT, title TEXT NOT NULL DEFAULT '',
    body TEXT NOT NULL DEFAULT '', pinned BOOLEAN NOT NULL DEFAULT FALSE,
    created_at DOUBLE PRECISION NOT NULL, updated_at DOUBLE PRECISION NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS lists (
    id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, chat_id TEXT, title TEXT NOT NULL DEFAULT '',
    created_at DOUBLE PRECISION NOT NULL, updated_at DOUBLE PRECISION NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS list_items (
    id TEXT PRIMARY KEY, list_id TEXT NOT NULL, text TEXT NOT NULL, done BOOLEAN NOT NULL DEFAULT FALSE,
    assigned_to TEXT, due_at DOUBLE PRECISION, position INTEGER NOT NULL DEFAULT 0,
    created_at DOUBLE PRECISION NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY, chat_id TEXT, creator_id TEXT NOT NULL, title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '', location TEXT, starts_at DOUBLE PRECISION NOT NULL,
    ends_at DOUBLE PRECISION, created_at DOUBLE PRECISION NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS event_rsvps (
    event_id TEXT NOT NULL, user_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'going',
    updated_at DOUBLE PRECISION NOT NULL, PRIMARY KEY (event_id, user_id)
  )`,
  `CREATE TABLE IF NOT EXISTS business_catalog (
    id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT,
    price_text TEXT, media_id TEXT, created_at DOUBLE PRECISION NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS business_auto_replies (
    id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, keyword TEXT NOT NULL, reply TEXT NOT NULL,
    created_at DOUBLE PRECISION NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS bots (
    id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL, username TEXT NOT NULL UNIQUE,
    description TEXT NOT NULL DEFAULT '', about TEXT NOT NULL DEFAULT '', token_hash TEXT NOT NULL UNIQUE,
    webhook_url TEXT, menu_url TEXT, commands TEXT NOT NULL DEFAULT '[]',
    created_at DOUBLE PRECISION NOT NULL, updated_at DOUBLE PRECISION NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS bot_updates (
    seq BIGSERIAL, bot_id TEXT NOT NULL, body TEXT NOT NULL, created_at DOUBLE PRECISION NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS bot_updates_bot ON bot_updates(bot_id, seq)`,
  `CREATE TABLE IF NOT EXISTS sticker_packs (
    id TEXT PRIMARY KEY, owner_id TEXT, name TEXT NOT NULL, title TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'sticker',
    created_at DOUBLE PRECISION NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS stickers (
    id TEXT PRIMARY KEY, pack_id TEXT NOT NULL, media_id TEXT NOT NULL, emoji TEXT,
    position INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS installed_packs (
    user_id TEXT NOT NULL, pack_id TEXT NOT NULL, installed_at DOUBLE PRECISION NOT NULL,
    PRIMARY KEY (user_id, pack_id)
  )`,
  `CREATE TABLE IF NOT EXISTS media_transcripts (
    media_id TEXT PRIMARY KEY, text TEXT NOT NULL, lang TEXT, created_at DOUBLE PRECISION NOT NULL
  )`,
  `ALTER TABLE messages ADD COLUMN IF NOT EXISTS e2ee TEXT`,
  `ALTER TABLE calls ADD COLUMN IF NOT EXISTS e2ee BOOLEAN NOT NULL DEFAULT TRUE`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS e2ee_default BOOLEAN NOT NULL DEFAULT TRUE`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS private_mode BOOLEAN NOT NULL DEFAULT FALSE`,
  `CREATE TABLE IF NOT EXISTS e2ee_keys (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, device_id TEXT NOT NULL, label TEXT,
    public_key TEXT NOT NULL, encrypted_private_key TEXT,
    created_at DOUBLE PRECISION NOT NULL, updated_at DOUBLE PRECISION NOT NULL,
    UNIQUE (user_id, device_id)
  )`,
  `CREATE TABLE IF NOT EXISTS e2ee_backups (
    user_id TEXT PRIMARY KEY, payload TEXT NOT NULL, salt TEXT, iv TEXT,
    version INTEGER NOT NULL DEFAULT 1, updated_at DOUBLE PRECISION NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS business_labels (
    id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL, color TEXT,
    created_at DOUBLE PRECISION NOT NULL, UNIQUE (owner_id, name)
  )`,
  `CREATE TABLE IF NOT EXISTS business_chat_labels (
    label_id TEXT NOT NULL, chat_id TEXT NOT NULL, PRIMARY KEY (label_id, chat_id)
  )`,
  `CREATE TABLE IF NOT EXISTS story_shares (
    id TEXT PRIMARY KEY, story_id TEXT NOT NULL, chat_id TEXT NOT NULL, message_id TEXT NOT NULL,
    user_id TEXT NOT NULL, created_at DOUBLE PRECISION NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS post_shares (
    id TEXT PRIMARY KEY, post_id TEXT NOT NULL, chat_id TEXT NOT NULL, message_id TEXT NOT NULL,
    user_id TEXT NOT NULL, created_at DOUBLE PRECISION NOT NULL
  )`,

  /* ---- Full parity extensions (safe to re-run) ---- */
  `ALTER TABLE media ADD COLUMN IF NOT EXISTS thumbnail_media_id TEXT`,
  `ALTER TABLE chats ADD COLUMN IF NOT EXISTS allowed_reactions TEXT`,
  `ALTER TABLE chats ADD COLUMN IF NOT EXISTS default_permissions TEXT`,
  `ALTER TABLE chat_members ADD COLUMN IF NOT EXISTS last_delivered_at DOUBLE PRECISION NOT NULL DEFAULT 0`,
  `ALTER TABLE messages ADD COLUMN IF NOT EXISTS view_once BOOLEAN NOT NULL DEFAULT FALSE`,
  `ALTER TABLE messages ADD COLUMN IF NOT EXISTS viewed_at DOUBLE PRECISION`,
  `ALTER TABLE messages ADD COLUMN IF NOT EXISTS views_count INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE messages ADD COLUMN IF NOT EXISTS location TEXT`,
  `CREATE TABLE IF NOT EXISTS message_views (
    message_id TEXT NOT NULL, user_id TEXT NOT NULL, viewed_at DOUBLE PRECISION NOT NULL,
    PRIMARY KEY (message_id, user_id)
  )`,
  `CREATE TABLE IF NOT EXISTS qr_login_tokens (
    token_hash TEXT PRIMARY KEY, expires_at DOUBLE PRECISION NOT NULL,
    approved_by TEXT, session_token TEXT, session_expires_at DOUBLE PRECISION,
    consumed_at DOUBLE PRECISION, user_agent TEXT, created_at DOUBLE PRECISION NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS user_events (
    seq BIGSERIAL PRIMARY KEY, user_id TEXT NOT NULL, event TEXT NOT NULL,
    created_at DOUBLE PRECISION NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS user_events_user_seq ON user_events(user_id, seq)`,
]

const ready = new WeakMap<Db, Promise<void>>()

export function ensureSchema(db: Db): Promise<void> {
  let pending = ready.get(db)
  if (!pending) {
    pending = (async () => {
      for (const sql of schema) await db.run(sql)
    })().catch((error) => {
      ready.delete(db)
      throw error
    })
    ready.set(db, pending)
  }
  return pending
}

export type VerificationCodeRow = {
  id: string
  email: string
  code_hash: string
  purpose: 'signup' | 'login' | 'reset'
  delivery: 'email' | 'session'
  attempts: number
  expires_at: number
  consumed_at: number | null
  created_at: number
}

export type UserRow = {
  id: string
  email: string
  email_verified_at: number
  display_name: string | null
  username: string | null
  last_seen_at: number | null
  password_hash: string | null
  password_set_at: number | null
  avatar_media_id: string | null
  discoverable: boolean
  dm_policy: 'everyone' | 'contacts'
  bio: string | null
  emoji_status: string | null
  created_at: number
}

export const USER_COLUMNS =
  'id, email, email_verified_at, display_name, username, last_seen_at, password_hash, password_set_at, avatar_media_id, discoverable, dm_policy, bio, emoji_status, created_at'

export const mapUser = (row: UserRow): User => ({
  id: row.id,
  email: row.email,
  createdAt: row.created_at,
  displayName: row.display_name ?? null,
  username: row.username ?? null,
  hasPassword: Boolean(row.password_hash),
  lastSeenAt: row.last_seen_at ?? null,
  avatarUrl: null,
  discoverable: row.discoverable !== false,
  dmPolicy: row.dm_policy === 'contacts' ? 'contacts' : 'everyone',
  bio: row.bio ?? null,
  emojiStatus: row.emoji_status ?? null,
})
