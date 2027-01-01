import { createHmac } from 'node:crypto'
import {
  findOrCreateDirectChat,
  getChatRow,
  getMembership,
  isBlockedBetween,
  isContact,
  memberCan,
  type ChatRow,
} from '../chats'
import type { FeatureContext } from '../feature-context'
import {
  cleanOptionalText,
  cleanText,
  isId,
  onlyKeys,
  parseBody,
  randomToken,
  readIdList,
  readTimestamp,
} from '../http'

type CallRow = {
  id: string
  chat_id: string | null
  creator_id: string
  callee_id: string | null
  kind: 'voice' | 'video'
  title: string | null
  scheduled_for: number | null
  started_at: number | null
  ended_at: number | null
  status: string
  link_token: string | null
  e2ee: boolean
  created_at: number
}

type ParticipantRow = {
  call_id: string
  user_id: string
  role: string
  state: string
  muted: boolean
  video: boolean
  screen_share: boolean
  raised_hand: boolean
  joined_at: number | null
  left_at: number | null
  display_name?: string | null
}

const CALL_COLUMNS =
  'id, chat_id, creator_id, callee_id, kind, title, scheduled_for, started_at, ended_at, status, link_token, e2ee, created_at'

export function registerCallFeatures(ctx: FeatureContext): void {
  const { app, core, hub } = ctx
  const { db } = core

  async function viewCall(call: CallRow) {
    const participants = await db.query<ParticipantRow>(
      `SELECT cp.call_id, cp.user_id, cp.role, cp.state, cp.muted, cp.video,
              cp.screen_share, cp.raised_hand, cp.joined_at, cp.left_at,
              COALESCE(u.display_name, b.name) AS display_name
       FROM call_participants cp
       LEFT JOIN users u ON u.id = cp.user_id
       LEFT JOIN bots b ON b.id = cp.user_id
       WHERE cp.call_id = $1 ORDER BY cp.joined_at NULLS LAST, cp.user_id`,
      [call.id],
    )
    return {
      id: call.id,
      chatId: call.chat_id,
      creatorId: call.creator_id,
      calleeId: call.callee_id,
      kind: call.kind,
      title: call.title,
      scheduledFor: call.scheduled_for,
      startedAt: call.started_at,
      endedAt: call.ended_at,
      status: call.status,
      linkToken: call.link_token,
      e2ee: Boolean(call.e2ee),
      createdAt: call.created_at,
      durationMs:
        call.started_at && call.ended_at ? Math.max(0, call.ended_at - call.started_at) : null,
      participants: participants.map((row) => ({
        userId: row.user_id,
        displayName: row.display_name ?? 'User',
        role: row.role,
        state: row.state,
        muted: Boolean(row.muted),
        video: Boolean(row.video),
        screenShare: Boolean(row.screen_share),
        raisedHand: Boolean(row.raised_hand),
        joinedAt: row.joined_at,
        leftAt: row.left_at,
      })),
    }
  }

  async function broadcastCall(callId: string, event: Record<string, unknown>) {
    const call = await getCall(callId)
    if (!call) return
    const participants = await db.query<{ user_id: string }>(
      'SELECT user_id FROM call_participants WHERE call_id = $1',
      [callId],
    )
    const ids = new Set(participants.map((row) => row.user_id))
    if (call.chat_id) {
      const members = await db.query<{ user_id: string }>(
        'SELECT user_id FROM chat_members WHERE chat_id = $1',
        [call.chat_id],
      )
      for (const row of members) ids.add(row.user_id)
    }
    const view = await viewCall(call)
    hub.push([...ids], { ...event, callId, call: view })
  }

  async function getCall(id: string): Promise<CallRow | null> {
    return db.one<CallRow>(`SELECT ${CALL_COLUMNS} FROM calls WHERE id = $1`, [id])
  }

  async function getParticipant(callId: string, userId: string): Promise<ParticipantRow | null> {
    return db.one<ParticipantRow>(
      `SELECT call_id, user_id, role, state, muted, video, screen_share, raised_hand, joined_at, left_at
       FROM call_participants WHERE call_id = $1 AND user_id = $2`,
      [callId, userId],
    )
  }

  async function canUseCall(
    call: CallRow,
    userId: string,
  ): Promise<{ participant: ParticipantRow | null; allowed: boolean; canManage: boolean }> {
    const participant = await getParticipant(call.id, userId)
    if (participant) {
      let canManage = participant.role === 'owner' || call.creator_id === userId
      if (!canManage && call.chat_id) {
        const membership = await getMembership(db, call.chat_id, userId)
        if (membership && (membership.role === 'owner' || memberCan(membership, 'manage_voice')))
          canManage = true
      }
      return { participant, allowed: true, canManage }
    }
    if (call.chat_id) {
      const membership = await getMembership(db, call.chat_id, userId)
      if (membership) {
        const canManage =
          membership.role === 'owner' || memberCan(membership, 'manage_voice')
        return { participant: null, allowed: true, canManage }
      }
    }
    return { participant: null, allowed: false, canManage: false }
  }

  async function canRingUser(targetId: string, callerId: string): Promise<string | null> {
    const target = await db.one<{ id: string; calls_privacy: string }>(
      'SELECT id, calls_privacy FROM users WHERE id = $1',
      [targetId],
    )
    if (!target) return 'User not found.'
    if (target.id === callerId) return 'You cannot call yourself.'
    if (await isBlockedBetween(db, callerId, targetId))
      return 'You cannot call this person.'
    const policy = target.calls_privacy || 'everyone'
    if (policy === 'nobody') return 'This person does not accept calls.'
    if (policy === 'contacts' && !(await isContact(db, target.id, callerId)))
      return 'This person accepts calls from contacts only.'
    return null
  }

  async function endCallInternal(call: CallRow, now: number): Promise<void> {
    await db.run(
      "UPDATE calls SET status = 'ended', ended_at = COALESCE(ended_at, $1) WHERE id = $2",
      [now, call.id],
    )
    await db.run(
      `UPDATE call_participants SET state = 'missed'
       WHERE call_id = $1 AND joined_at IS NULL AND state = 'invited'`,
      [call.id],
    )
    await db.run(
      `UPDATE call_participants SET left_at = COALESCE(left_at, $1)
       WHERE call_id = $2 AND state = 'joined'`,
      [now, call.id],
    )
  }

  /* ------------------------------------------------ Start / schedule */
  app.post('/api/calls', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const blocked = ctx.limited(c, `call:${session.user.id}`, 30, 60_000)
    if (blocked) return blocked
    const rawInput = await c.req.json().catch(() => null)
    const body = parseBody(rawInput)
    if (!body || !onlyKeys(body, ['chatId', 'userId', 'kind', 'title', 'e2ee']))
      return c.json({ error: 'Send call details.' }, 400)
    let e2ee = true
    if (body.e2ee !== undefined) {
      if (typeof body.e2ee !== 'boolean')
        return c.json({ error: 'e2ee must be true or false.' }, 400)
      e2ee = body.e2ee
    }
    const kind = body.kind === undefined ? 'voice' : body.kind
    if (kind !== 'voice' && kind !== 'video')
      return c.json({ error: 'Choose voice or video.' }, 400)
    let title: string | null = null
    if (body.title !== undefined && body.title !== null) {
      const parsed = cleanOptionalText(body.title, 60)
      if (parsed === undefined)
        return c.json({ error: 'Keep the call title under 60 characters.' }, 400)
      title = parsed
    }
    const now = Date.now()
    let callId = crypto.randomUUID()
    let chat: ChatRow | null = null
    let calleeId: string | null = null
    const inviteIds: string[] = []
    if (body.userId !== undefined && body.userId !== null) {
      if (!isId(body.userId)) return c.json({ error: 'Send a valid user.' }, 400)
      const issue = await canRingUser(body.userId, session.user.id)
      if (issue) return c.json({ error: issue }, 403)
      calleeId = body.userId
      const chatId = await findOrCreateDirectChat(db, session.user.id, calleeId, now)
      chat = await getChatRow(db, chatId)
      inviteIds.push(calleeId)
    } else if (body.chatId !== undefined && body.chatId !== null) {
      if (!isId(body.chatId)) return c.json({ error: 'Send a valid chat.' }, 400)
      const membership = await getMembership(db, body.chatId, session.user.id)
      if (!membership) return c.json({ error: 'Chat not found.' }, 404)
      chat = membership.chat
      if (chat.kind === 'fchat' || chat.kind === 'saved')
        return c.json({ error: 'You cannot start calls in this chat.' }, 400)
      if (chat.kind === 'channel' && chat.visibility === 'private' && membership.role !== 'owner')
        return c.json({ error: 'Only the channel owner can start a call.' }, 403)
      const members = await db.query<{ user_id: string; is_bot: boolean }>(
        `SELECT cm.user_id, (b.id IS NOT NULL) AS is_bot FROM chat_members cm
         LEFT JOIN bots b ON b.id = cm.user_id
         WHERE cm.chat_id = $1 AND cm.user_id != $2`,
        [chat.id, session.user.id],
      )
      for (const member of members) {
        if (!member.is_bot) inviteIds.push(member.user_id)
      }
      const other = await db.one<{ user_id: string }>(
        `SELECT cm.user_id FROM chat_members cm JOIN users u ON u.id = cm.user_id
         WHERE cm.chat_id = $1 AND cm.user_id != $2 LIMIT 1`,
        [chat.id, session.user.id],
      )
      if (chat.kind === 'direct' && other) {
        calleeId = other.user_id
        const issue = await canRingUser(calleeId, session.user.id)
        if (issue) return c.json({ error: issue }, 403)
      }
    } else {
      return c.json({ error: 'Send a chatId or a userId.' }, 400)
    }
    await db.run(
      `INSERT INTO calls (id, chat_id, creator_id, callee_id, kind, title, started_at, status, e2ee, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'active', $8, $7)`,
      [callId, chat?.id ?? null, session.user.id, calleeId, kind, title, now, e2ee],
    )
    await db.run(
      `INSERT INTO call_participants (call_id, user_id, role, state, joined_at)
       VALUES ($1, $2, 'owner', 'joined', $3)`,
      [callId, session.user.id, now],
    )
    for (const userId of inviteIds) {
      if (userId === session.user.id) continue
      await db.run(
        `INSERT INTO call_participants (call_id, user_id, role, state)
         VALUES ($1, $2, 'participant', 'invited') ON CONFLICT DO NOTHING`,
        [callId, userId],
      )
    }
    const call = (await getCall(callId))!
    const view = await viewCall(call)
    await broadcastCall(callId, { type: 'call.incoming' })
    return c.json({ call: view }, 201)
  })

  app.post('/api/calls/scheduled', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['chatId', 'kind', 'title', 'scheduledFor']))
      return c.json({ error: 'Send the scheduled call details.' }, 400)
    if (!isId(body.chatId)) return c.json({ error: 'Send a chat.' }, 400)
    const membership = await getMembership(db, body.chatId, session.user.id)
    if (!membership) return c.json({ error: 'Chat not found.' }, 404)
    const chat = membership.chat
    if (chat.kind !== 'group' && chat.kind !== 'channel')
      return c.json({ error: 'Scheduled calls are for groups and channels.' }, 400)
    if (
      chat.kind === 'channel' &&
      membership.role !== 'owner' &&
      !memberCan(membership, 'manage_voice')
    )
      return c.json({ error: 'You cannot schedule calls in this channel.' }, 403)
    const kind = body.kind === undefined ? 'voice' : body.kind
    if (kind !== 'voice' && kind !== 'video')
      return c.json({ error: 'Choose voice or video.' }, 400)
    const scheduledFor = readTimestamp(body.scheduledFor)
    if (scheduledFor === null || scheduledFor < Date.now() + 10_000)
      return c.json({ error: 'Send a future time for the call.' }, 400)
    if (scheduledFor > Date.now() + 365 * 24 * 60 * 60_000)
      return c.json({ error: 'The scheduled time is too far away.' }, 400)
    let title: string | null = null
    if (body.title !== undefined && body.title !== null) {
      const parsed = cleanOptionalText(body.title, 60)
      if (parsed === undefined)
        return c.json({ error: 'Keep the call title under 60 characters.' }, 400)
      title = parsed
    }
    const now = Date.now()
    const id = crypto.randomUUID()
    await db.run(
      `INSERT INTO calls (id, chat_id, creator_id, kind, title, scheduled_for, status, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'scheduled', $7)`,
      [id, chat.id, session.user.id, kind, title, scheduledFor, now],
    )
    await db.run(
      `INSERT INTO call_participants (call_id, user_id, role, state)
       VALUES ($1, $2, 'owner', 'invited')`,
      [id, session.user.id],
    )
    const call = (await getCall(id))!
    const view = await viewCall(call)
    await broadcastCall(id, { type: 'call.scheduled' })
    return c.json({ call: view }, 201)
  })

  app.get('/api/calls/ice-servers', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const { stunUrls, turnUrl, turnUsername, turnCredential, turnSecret } =
      core.config
    const iceServers: {
      urls: string | string[]
      username?: string
      credential?: string
    }[] = []
    if (stunUrls.length > 0) {
      iceServers.push({ urls: stunUrls })
    }
    if (turnUrl) {
      const urls = turnUrl
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
      if (urls.length > 0) {
        if (turnSecret) {
          const ttlSeconds = 24 * 60 * 60
          const expiry = Math.floor(Date.now() / 1000) + ttlSeconds
          const username = `${expiry}:${session.user.id}`
          const credential = createHmac('sha1', turnSecret)
            .update(username)
            .digest('base64')
          iceServers.push({ urls, username, credential })
        } else if (turnUsername && turnCredential) {
          iceServers.push({
            urls,
            username: turnUsername,
            credential: turnCredential,
          })
        }
      }
    }
    return c.json({ iceServers })
  })

  /* ------------------------------------------------ Lists / details */
  app.get('/api/calls/active', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const rows = await db.query<CallRow>(
      `SELECT ${CALL_COLUMNS} FROM calls ca
       WHERE ca.status = 'active' AND (
         EXISTS (SELECT 1 FROM call_participants cp WHERE cp.call_id = ca.id AND cp.user_id = $1)
         OR EXISTS (SELECT 1 FROM chat_members cm WHERE cm.chat_id = ca.chat_id AND cm.user_id = $1)
       ) ORDER BY ca.started_at DESC LIMIT 50`,
      [session.user.id],
    )
    const calls = []
    for (const row of rows) calls.push(await viewCall(row))
    return c.json({ calls })
  })

  app.get('/api/calls/scheduled', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const rows = await db.query<CallRow>(
      `SELECT ${CALL_COLUMNS} FROM calls ca
       WHERE ca.status = 'scheduled' AND ca.scheduled_for > $2 AND (
         EXISTS (SELECT 1 FROM call_participants cp WHERE cp.call_id = ca.id AND cp.user_id = $1)
         OR EXISTS (SELECT 1 FROM chat_members cm WHERE cm.chat_id = ca.chat_id AND cm.user_id = $1)
       ) ORDER BY ca.scheduled_for ASC LIMIT 50`,
      [session.user.id, Date.now()],
    )
    const calls = []
    for (const row of rows) calls.push(await viewCall(row))
    return c.json({ calls })
  })

  app.get('/api/calls/history', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const rows = await db.query<CallRow & { my_state: string; my_role: string }>(
      `SELECT ${CALL_COLUMNS.split(', ').map((col) => `ca.${col}`).join(', ')},
              cp.state AS my_state, cp.role AS my_role
       FROM calls ca JOIN call_participants cp ON cp.call_id = ca.id AND cp.user_id = $1
       WHERE ca.status = 'ended'
       ORDER BY ca.ended_at DESC NULLS LAST, ca.created_at DESC LIMIT 100`,
      [session.user.id],
    )
    const calls = []
    for (const row of rows) {
      const view = await viewCall(row)
      calls.push({
        ...view,
        myState: row.my_state,
        direction:
          row.creator_id === session.user.id
            ? 'outgoing'
            : row.my_state === 'missed'
              ? 'missed'
              : 'incoming',
      })
    }
    return c.json({ calls })
  })

  app.get('/api/calls/:id', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const call = await getCall(c.req.param('id'))
    if (!call) return c.json({ error: 'Call not found.' }, 404)
    const access = await canUseCall(call, session.user.id)
    if (!access.allowed) return c.json({ error: 'Call not found.' }, 404)
    return c.json({ call: await viewCall(call) })
  })

  /* ------------------------------------------------ Join / leave / end */
  app.post('/api/calls/:id/join', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const call = await getCall(c.req.param('id'))
    if (!call) return c.json({ error: 'Call not found.' }, 404)
    if (call.status === 'ended') return c.json({ error: 'This call ended.' }, 410)
    const access = await canUseCall(call, session.user.id)
    if (!access.allowed) return c.json({ error: 'You cannot join this call.' }, 403)
    const now = Date.now()
    if (call.status === 'scheduled') {
      await db.run(
        "UPDATE calls SET status = 'active', started_at = $1 WHERE id = $2",
        [now, call.id],
      )
    }
    await db.run(
      `INSERT INTO call_participants (call_id, user_id, role, state, joined_at)
       VALUES ($1, $2, 'participant', 'joined', $3)
       ON CONFLICT (call_id, user_id) DO UPDATE SET state = 'joined',
         joined_at = COALESCE(call_participants.joined_at, EXCLUDED.joined_at), left_at = NULL`,
      [call.id, session.user.id, now],
    )
    await broadcastCall(call.id, { type: 'call.joined', userId: session.user.id })
    return c.json({ call: await viewCall((await getCall(call.id))!) })
  })

  app.post('/api/calls/:id/leave', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const call = await getCall(c.req.param('id'))
    if (!call) return c.json({ error: 'Call not found.' }, 404)
    const participant = await getParticipant(call.id, session.user.id)
    if (!participant) return c.json({ error: 'You are not in this call.' }, 404)
    const now = Date.now()
    await db.run(
      "UPDATE call_participants SET state = 'left', left_at = $1 WHERE call_id = $2 AND user_id = $3",
      [now, call.id, session.user.id],
    )
    const joined = await db.one<{ count: number }>(
      "SELECT COUNT(*) AS count FROM call_participants WHERE call_id = $1 AND state = 'joined'",
      [call.id],
    )
    if (Number(joined?.count ?? 0) === 0 && call.status === 'active') {
      await endCallInternal(call, now)
      await broadcastCall(call.id, { type: 'call.ended' })
    } else {
      await broadcastCall(call.id, { type: 'call.left', userId: session.user.id })
    }
    return c.json({ ok: true })
  })

  app.post('/api/calls/:id/end', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const call = await getCall(c.req.param('id'))
    if (!call) return c.json({ error: 'Call not found.' }, 404)
    const access = await canUseCall(call, session.user.id)
    if (!access.allowed) return c.json({ error: 'Call not found.' }, 404)
    if (!access.canManage) return c.json({ error: 'You cannot end this call.' }, 403)
    if (call.status === 'active') {
      await endCallInternal(call, Date.now())
      await broadcastCall(call.id, { type: 'call.ended' })
    } else if (call.status === 'scheduled') {
      await db.run("UPDATE calls SET status = 'cancelled' WHERE id = $1", [call.id])
      await broadcastCall(call.id, { type: 'call.cancelled' })
    }
    return c.json({ ok: true })
  })

  app.patch('/api/calls/:id/me', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const call = await getCall(c.req.param('id'))
    if (!call) return c.json({ error: 'Call not found.' }, 404)
    if (call.status !== 'active') return c.json({ error: 'This call is not active.' }, 400)
    const participant = await getParticipant(call.id, session.user.id)
    if (!participant) return c.json({ error: 'You are not in this call.' }, 403)
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['muted', 'video', 'screenShare', 'raisedHand']))
      return c.json({ error: 'Send call state changes.' }, 400)
    let muted = Boolean(participant.muted)
    let video = Boolean(participant.video)
    let screenShare = Boolean(participant.screen_share)
    let raisedHand = Boolean(participant.raised_hand)
    for (const [key, assign] of [
      ['muted', (v: boolean) => (muted = v)],
      ['video', (v: boolean) => (video = v)],
      ['screenShare', (v: boolean) => (screenShare = v)],
      ['raisedHand', (v: boolean) => (raisedHand = v)],
    ] as const) {
      if (body[key] !== undefined) {
        if (typeof body[key] !== 'boolean')
          return c.json({ error: `${key} must be true or false.` }, 400)
        assign(body[key] as boolean)
      }
    }
    await db.run(
      `UPDATE call_participants SET muted = $1, video = $2, screen_share = $3, raised_hand = $4
       WHERE call_id = $5 AND user_id = $6`,
      [muted, video, screenShare, raisedHand, call.id, session.user.id],
    )
    await broadcastCall(call.id, { type: 'call.state', userId: session.user.id })
    return c.json({
      participant: { userId: session.user.id, muted, video, screenShare, raisedHand },
    })
  })

  app.post('/api/calls/:id/invite', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const call = await getCall(c.req.param('id'))
    if (!call) return c.json({ error: 'Call not found.' }, 404)
    if (call.status !== 'active' && call.status !== 'scheduled')
      return c.json({ error: 'This call is over.' }, 400)
    const access = await canUseCall(call, session.user.id)
    if (!access.allowed) return c.json({ error: 'Call not found.' }, 404)
    if (!access.canManage && access.participant?.state !== 'joined')
      return c.json({ error: 'You cannot invite people to this call.' }, 403)
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['userIds']))
      return c.json({ error: 'Send user ids.' }, 400)
    const ids = readIdList(body.userIds, 50)
    if (!ids || ids.length === 0)
      return c.json({ error: 'Choose 1 to 50 users.' }, 400)
    const added: string[] = []
    for (const userId of ids) {
      const issue = await canRingUser(userId, session.user.id)
      if (issue) continue
      await db.run(
        `INSERT INTO call_participants (call_id, user_id, role, state)
         VALUES ($1, $2, 'participant', 'invited') ON CONFLICT DO NOTHING`,
        [call.id, userId],
      )
      added.push(userId)
    }
    await broadcastCall(call.id, { type: 'call.incoming', invitedBy: session.user.id })
    return c.json({ ok: true, invited: added })
  })

  app.post('/api/calls/:id/link', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const call = await getCall(c.req.param('id'))
    if (!call) return c.json({ error: 'Call not found.' }, 404)
    const access = await canUseCall(call, session.user.id)
    if (!access.allowed) return c.json({ error: 'Call not found.' }, 404)
    if (call.status === 'ended' || call.status === 'cancelled')
      return c.json({ error: 'This call is over.' }, 400)
    let token = call.link_token
    if (!token) {
      token = randomToken(18)
      await db.run('UPDATE calls SET link_token = $1 WHERE id = $2', [token, call.id])
    }
    return c.json({ token })
  })

  app.get('/api/call-links/:token', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const call = await db.one<CallRow>(
      `SELECT ${CALL_COLUMNS} FROM calls WHERE link_token = $1`,
      [c.req.param('token')],
    )
    if (!call) return c.json({ error: 'Call link not found.' }, 404)
    return c.json({ call: await viewCall(call) })
  })

  app.post('/api/call-links/:token/join', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const call = await db.one<CallRow>(
      `SELECT ${CALL_COLUMNS} FROM calls WHERE link_token = $1`,
      [c.req.param('token')],
    )
    if (!call) return c.json({ error: 'Call link not found.' }, 404)
    if (call.status === 'ended' || call.status === 'cancelled')
      return c.json({ error: 'This call is over.' }, 410)
    const now = Date.now()
    if (call.status === 'scheduled') {
      await db.run(
        "UPDATE calls SET status = 'active', started_at = $1 WHERE id = $2",
        [now, call.id],
      )
    }
    await db.run(
      `INSERT INTO call_participants (call_id, user_id, role, state, joined_at)
       VALUES ($1, $2, 'participant', 'joined', $3)
       ON CONFLICT (call_id, user_id) DO UPDATE SET state = 'joined',
         joined_at = COALESCE(call_participants.joined_at, EXCLUDED.joined_at), left_at = NULL`,
      [call.id, session.user.id, now],
    )
    await broadcastCall(call.id, { type: 'call.joined', userId: session.user.id })
    return c.json({ call: await viewCall((await getCall(call.id))!) })
  })
}
