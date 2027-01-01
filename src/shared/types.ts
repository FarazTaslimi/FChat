export type DmPolicy = 'everyone' | 'contacts'

export type User = {
  id: string
  email: string
  createdAt: number
  displayName: string | null
  username: string | null
  hasPassword: boolean
  lastSeenAt: number | null
  avatarUrl: string | null
  discoverable: boolean
  dmPolicy: DmPolicy
  bio: string | null
  emojiStatus: string | null
}
export type CodeDelivery = 'email' | 'session'
export type StartResult = {
  ok: true
  expiresIn: number
  deliveredTo: CodeDelivery
  devCode?: string
}
export type VerifyResult = {
  user: User
  token: string
  expiresAt: number
  created: boolean
}
export type MeResult = {
  user: User
}
export type PasswordSetResult = {
  user: User
}
export type DisplayNameResult = {
  user: User
}
export type UsernameResult = {
  user: User
}
export type SettingsResult = {
  user: User
}

export type AuthSessionInfo = {
  id: string
  createdAt: number
  expiresAt: number
  current: boolean
  userAgent: string | null
}
export type SessionsResult = {
  sessions: AuthSessionInfo[]
}

export type Contact = {
  id: string
  email: string
  displayName: string | null
  username: string | null
  lastSeenAt: number | null
  avatarUrl: string | null
}
export type ContactResult = {
  contact: Contact
}
export type ContactsResult = {
  contacts: Contact[]
}
export type UserSearchItem = {
  id: string
  displayName: string | null
  username: string
  lastSeenAt: number | null
  avatarUrl: string | null
  isContact: boolean
}
export type UserSearchResult = {
  users: UserSearchItem[]
}

export type ChatKind = 'fchat' | 'direct' | 'group' | 'channel' | 'saved' | 'secret'
export type NotifyLevel = 'all' | 'mentions' | 'none'
export type ChatPermission =
  | 'post'
  | 'edit'
  | 'delete'
  | 'pin'
  | 'add_members'
  | 'remove_members'
  | 'ban'
  | 'manage_topics'
  | 'manage_settings'
  | 'delete_stories'
  | 'manage_voice'
  | 'promote'
  | 'manage_invites'
export type FolderRule = {
  kind?: 'direct' | 'group' | 'channel' | 'saved'
  unread?: boolean
  muted?: boolean
  contacts?: boolean
}
export type ChatVisibility = 'private' | 'public'
export type ChatRole = 'owner' | 'admin' | 'member'
export type DefaultMemberPermissions = {
  canSendMessages: boolean
  canSendMedia: boolean
  canSendPolls: boolean
  canAddMembers: boolean
}
export type ChatPeer = {
  id: string
  displayName: string | null
  username: string | null
  lastSeenAt: number | null
  /** The peer's read pointer in this direct chat (read receipt). */
  lastReadAt: number | null
  /** The peer's delivered pointer in this direct chat (delivery receipt). */
  lastDeliveredAt: number | null
  avatarUrl: string | null
  hasNewStories?: boolean
  storyRingColor?: string | null
}
export type Chat = {
  id: string
  kind: ChatKind
  name: string
  visibility: ChatVisibility | null
  ownerId: string
  isOwner: boolean
  role: ChatRole
  memberCount: number
  lastMessage: string | null
  lastMessageKind: MessageKind | null
  lastMessageAt: number | null
  updatedAt: number
  unreadCount: number
  muted: boolean
  mutedUntil: number | null
  notifyLevel: NotifyLevel
  archived: boolean
  pinned: boolean
  pinnedAt: number | null
  username: string | null
  description: string | null
  rules: string | null
  slowModeSeconds: number
  isForum: boolean
  joinApproval: boolean
  autoDeleteSeconds: number
  permissions: ChatPermission[]
  defaultPermissions: DefaultMemberPermissions | null
  allowedReactions: string[] | null
  customTitle: string | null
  peer: ChatPeer | null
  avatarUrl: string | null
}
export type ChatResult = {
  chat: Chat
}
export type ChatListResult = {
  chats: Chat[]
}
export type ChatMember = {
  id: string
  displayName: string | null
  username: string | null
  role: ChatRole
  avatarUrl: string | null
  customTitle: string | null
  permissions: ChatPermission[]
  restrictedUntil: number | null
  isBot?: boolean
}
export type ChatMembersResult = {
  members: ChatMember[]
}
export type ChatRead = {
  userId: string
  lastReadAt: number
  lastDeliveredAt?: number
}
export type SearchMessage = {
  id: string
  chatId: string
  chatName: string
  chatKind: ChatKind
  senderName: string
  body: string
  kind: MessageKind
  createdAt: number
}
export type SearchResults = {
  chats: Chat[]
  messages: SearchMessage[]
}

export type StoryItem = {
  media: MediaInfo | null
  kind: 'photo' | 'video'
  caption: string
}
export type Story = {
  id: string
  userId: string
  displayName: string | null
  avatarUrl: string | null
  chatId: string | null
  caption: string
  kind: 'photo' | 'video'
  items: StoryItem[]
  audience: 'public' | 'contacts' | 'close_friends' | 'selected'
  createdAt: number
  expiresAt: number
  viewed: boolean
  viewsCount: number
  mine: boolean
  repostOf: string | null
  reactions: { emoji: string; count: number; mine: boolean }[]
}
export type DiscoverItem = {
  id: string
  kind: 'group' | 'channel'
  name: string
  visibility: ChatVisibility
  memberCount: number
  joined: boolean
  avatarUrl: string | null
}
export type DiscoverResult = {
  items: DiscoverItem[]
}

export type MessageKind =
  | 'text'
  | 'photo'
  | 'voice'
  | 'video_note'
  | 'video'
  | 'audio'
  | 'document'
  | 'sticker'
  | 'poll'
  | 'location'
export type LocationInfo = {
  lat: number
  lng: number
  title: string | null
  liveUntil: number | null
}
export type MediaKind =
  | 'photo'
  | 'voice'
  | 'video_note'
  | 'video'
  | 'audio'
  | 'document'
  | 'avatar'
  | 'sticker'

export type LinkPreview = {
  url: string
  title: string | null
  description: string | null
  imageUrl: string | null
  siteName: string | null
}
export type PollOption = {
  id: string
  text: string
  votes: number
  voted: boolean
}
export type PollInfo = {
  id: string
  question: string
  anonymous: boolean
  quiz: boolean
  multipleChoice: boolean
  closed: boolean
  closesAt: number | null
  totalVotes: number
  options: PollOption[]
  /** Only present for quiz polls after you voted (or when closed). */
  correctOptionId: string | null
}

export type MediaInfo = {
  id: string
  kind: MediaKind
  mimeType: string
  sizeBytes: number
  fileName: string | null
  durationMs: number | null
  width: number | null
  height: number | null
  /** Short-lived download link. null when the file expired or is not ready. */
  url: string | null
  /** Tiny preview thumbnail URL when available. */
  thumbnailUrl: string | null
  /** true when the media was deleted or passed its expiry time. */
  expired: boolean
  expiresAt: number | null
}

export type MessageReply = {
  id: string
  senderName: string
  body: string
  kind: MessageKind
  deleted: boolean
}
export type ReactionSummary = {
  emoji: string
  count: number
  mine: boolean
}
export type Message = {
  id: string
  chatId: string
  senderId: string
  senderName: string
  body: string
  kind: MessageKind
  media: MediaInfo | null
  createdAt: number
  editedAt: number | null
  deletedAt: number | null
  replyTo: MessageReply | null
  reactions: ReactionSummary[]
  pinnedAt: number | null
  clientId: string | null
  forwardedFromId: string | null
  expiresAt: number | null
  silent: boolean
  topicId: string | null
  poll: PollInfo | null
  preview: LinkPreview | null
  replyMarkup: unknown
  discussionMessageId: string | null
  editsCount: number
  /** Unique view count for channel posts. */
  viewsCount: number
  /** True for disappearing view-once media messages. */
  viewOnce: boolean
  /** Timestamp when a view-once message was opened by a peer. */
  viewedAt: number | null
  /** Location payload for kind = "location". */
  location: LocationInfo | null
  /** End-to-end encryption envelope. The server stores it and cannot read it. */
  e2ee?: unknown
}
export type MessageResult = {
  message: Message
}
export type MessagesResult = {
  chat: Chat
  messages: Message[]
  reads: ChatRead[]
  hasMore: boolean
}
export type ForwardResult = {
  messages: Message[]
}
export type PinnedResult = {
  messages: Message[]
}

export type ScheduledMessage = {
  id: string
  chatId: string
  kind: MessageKind
  body: string
  mediaId: string | null
  replyToId: string | null
  silent: boolean
  scheduledFor: number
  createdAt: number
  sentAt: number | null
  messageId: string | null
}

/* ---- Media upload ---- */

export type MediaUpload = {
  id: string
  kind: MediaKind
  /** Presigned URL. Relative on the local driver, absolute on S3. */
  uploadUrl: string
  uploadMethod: 'PUT'
  uploadHeaders: Record<string, string>
  /** null for avatars (they do not expire). */
  expiresAt: number | null
}
export type MediaUploadResult = {
  media: MediaUpload
}
export type MediaUrlResult = {
  url: string
  expiresAt: number | null
}

/* ---- Settings, safety ---- */

export type BlockItem = {
  id: string
  displayName: string | null
  username: string | null
  blockedAt: number
}
export type BlocksResult = {
  blocks: BlockItem[]
}
export type ReportTarget = 'message' | 'chat' | 'user'
export type ReportResult = {
  ok: true
  id: string
}

export type InviteInfo = {
  code: string
  chatId: string
  chatName: string
  chatKind: ChatKind
  memberCount: number
  requiresApproval: boolean
  expiresAt: number | null
  maxUses: number | null
  uses: number
}
