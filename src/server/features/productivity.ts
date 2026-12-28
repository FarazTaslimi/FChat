import { getMembership, memberCan } from '../chats'
import type { FeatureContext } from '../feature-context'
import {
  cleanOptionalText,
  cleanText,
  isId,
  onlyKeys,
  parseBody,
  readBool,
  readInt,
  readTimestamp,
} from '../http'
import { getMediaRow, isMediaGone, verifyMediaUploaded } from '../media'

export function registerProductivityFeatures(ctx: FeatureContext): void {
  const { app, core } = ctx
  const { db } = core

  async function spaceAccess(
    userId: string,
    chatId: string | null,
  ): Promise<{ ok: boolean; canWrite: boolean; memberIds: string[] }> {
    if (!chatId) return { ok: true, canWrite: true, memberIds: [userId] }
    const membership = await getMembership(db, chatId, userId)
    if (!membership) return { ok: false, canWrite: false, memberIds: [] }
    const members = await db.query<{ user_id: string }>(
      'SELECT user_id FROM chat_members WHERE chat_id = $1',
      [chatId],
    )
    let canWrite = true
    if (membership.chat.kind === 'fchat') canWrite = false
    else if (membership.chat.kind === 'channel')
      canWrite = membership.role === 'owner' || memberCan(membership, 'post')
    else if (membership.chat.kind === 'saved') canWrite = true
    return {
      ok: true,
      canWrite,
      memberIds: members.map((row) => row.user_id),
    }
  }

  /* ------------------------------------------------ Notes */
  app.get('/api/notes', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.query('chatId') || null
    if (chatId && !isId(chatId)) return c.json({ error: 'Send a valid chat.' }, 400)
    if (chatId) {
      const access = await spaceAccess(session.user.id, chatId)
      if (!access.ok) return c.json({ error: 'Chat not found.' }, 404)
      const rows = await db.query<{
        id: string
        owner_id: string
        chat_id: string | null
        title: string
        body: string
        pinned: boolean
        created_at: number
        updated_at: number
      }>(
        `SELECT id, owner_id, chat_id, title, body, pinned, created_at, updated_at
         FROM notes WHERE chat_id = $1 ORDER BY pinned DESC, updated_at DESC LIMIT 200`,
        [chatId],
      )
      return c.json({ notes: rows.map(mapNote) })
    }
    const rows = await db.query<{
      id: string
      owner_id: string
      chat_id: string | null
      title: string
      body: string
      pinned: boolean
      created_at: number
      updated_at: number
    }>(
      `SELECT id, owner_id, chat_id, title, body, pinned, created_at, updated_at
       FROM notes WHERE owner_id = $1 AND chat_id IS NULL ORDER BY pinned DESC, updated_at DESC LIMIT 200`,
      [session.user.id],
    )
    return c.json({ notes: rows.map(mapNote) })
  })

  function mapNote(row: {
    id: string
    owner_id: string
    chat_id: string | null
    title: string
    body: string
    pinned: boolean
    created_at: number
    updated_at: number
  }) {
    return {
      id: row.id,
      ownerId: row.owner_id,
      chatId: row.chat_id,
      title: row.title,
      body: row.body,
      pinned: Boolean(row.pinned),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  app.post('/api/notes', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['title', 'body', 'chatId', 'pinned']))
      return c.json({ error: 'Send the note.' }, 400)
    let chatId: string | null = null
    if (body.chatId !== undefined && body.chatId !== null) {
      if (!isId(body.chatId)) return c.json({ error: 'Send a valid chat.' }, 400)
      const access = await spaceAccess(session.user.id, body.chatId)
      if (!access.ok) return c.json({ error: 'Chat not found.' }, 404)
      if (!access.canWrite)
        return c.json({ error: 'You cannot add notes in this chat.' }, 403)
      chatId = body.chatId
    }
    const title = body.title === undefined ? '' : cleanText(body.title, 0, 120)
    if (title === null) return c.json({ error: 'Keep the title under 120 characters.' }, 400)
    const text = body.body === undefined ? '' : cleanText(body.body, 0, 20_000)
    if (text === null) return c.json({ error: 'Keep the note under 20000 characters.' }, 400)
    if (!title && !text) return c.json({ error: 'Send a title or note text.' }, 400)
    let pinned = false
    if (body.pinned !== undefined) {
      const value = readBool(body.pinned)
      if (value === null) return c.json({ error: 'pinned must be true or false.' }, 400)
      pinned = value
    }
    const id = crypto.randomUUID()
    const now = Date.now()
    await db.run(
      `INSERT INTO notes (id, owner_id, chat_id, title, body, pinned, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $7)`,
      [id, session.user.id, chatId, title, text, pinned, now],
    )
    return c.json(
      {
        note: mapNote({
          id,
          owner_id: session.user.id,
          chat_id: chatId,
          title,
          body: text,
          pinned,
          created_at: now,
          updated_at: now,
        }),
      },
      201,
    )
  })

  async function loadNote(id: string) {
    return db.one<{
      id: string
      owner_id: string
      chat_id: string | null
      title: string
      body: string
      pinned: boolean
      created_at: number
      updated_at: number
    }>('SELECT id, owner_id, chat_id, title, body, pinned, created_at, updated_at FROM notes WHERE id = $1', [id])
  }

  app.get('/api/notes/:id', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const note = await loadNote(c.req.param('id'))
    if (!note) return c.json({ error: 'Note not found.' }, 404)
    if (note.chat_id) {
      const access = await spaceAccess(session.user.id, note.chat_id)
      if (!access.ok) return c.json({ error: 'Note not found.' }, 404)
    } else if (note.owner_id !== session.user.id)
      return c.json({ error: 'Note not found.' }, 404)
    return c.json({ note: mapNote(note), canWrite: note.owner_id === session.user.id || Boolean(note.chat_id) })
  })

  app.patch('/api/notes/:id', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const note = await loadNote(c.req.param('id'))
    if (!note) return c.json({ error: 'Note not found.' }, 404)
    if (note.chat_id) {
      const access = await spaceAccess(session.user.id, note.chat_id)
      if (!access.ok) return c.json({ error: 'Note not found.' }, 404)
      if (!access.canWrite && note.owner_id !== session.user.id)
        return c.json({ error: 'You cannot edit this note.' }, 403)
    } else if (note.owner_id !== session.user.id)
      return c.json({ error: 'Note not found.' }, 404)
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['title', 'body', 'pinned']))
      return c.json({ error: 'Send the note changes.' }, 400)
    let title = note.title
    let text = note.body
    let pinned = Boolean(note.pinned)
    if (body.title !== undefined) {
      const parsed = cleanText(body.title, 0, 120)
      if (parsed === null) return c.json({ error: 'Keep the title under 120 characters.' }, 400)
      title = parsed
    }
    if (body.body !== undefined) {
      const parsed = cleanText(body.body, 0, 20_000)
      if (parsed === null) return c.json({ error: 'Keep the note under 20000 characters.' }, 400)
      text = parsed
    }
    if (body.pinned !== undefined) {
      const value = readBool(body.pinned)
      if (value === null) return c.json({ error: 'pinned must be true or false.' }, 400)
      pinned = value
    }
    const now = Date.now()
    await db.run(
      'UPDATE notes SET title = $1, body = $2, pinned = $3, updated_at = $4 WHERE id = $5',
      [title, text, pinned, now, note.id],
    )
    return c.json({
      note: mapNote({ ...note, title, body: text, pinned, updated_at: now }),
    })
  })

  app.delete('/api/notes/:id', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const note = await loadNote(c.req.param('id'))
    if (!note) return c.json({ error: 'Note not found.' }, 404)
    if (note.chat_id) {
      const access = await spaceAccess(session.user.id, note.chat_id)
      if (!access.ok) return c.json({ error: 'Note not found.' }, 404)
      if (!access.canWrite && note.owner_id !== session.user.id)
        return c.json({ error: 'You cannot delete this note.' }, 403)
    } else if (note.owner_id !== session.user.id)
      return c.json({ error: 'Note not found.' }, 404)
    await db.run('DELETE FROM notes WHERE id = $1', [note.id])
    return c.json({ ok: true })
  })

  /* ------------------------------------------------ Lists / tasks */
  type ListRow = {
    id: string
    owner_id: string
    chat_id: string | null
    title: string
    created_at: number
    updated_at: number
  }
  type ItemRow = {
    id: string
    list_id: string
    text: string
    done: boolean
    assigned_to: string | null
    due_at: number | null
    position: number
    created_at: number
  }

  async function listWithItems(list: ListRow) {
    const items = await db.query<ItemRow>(
      `SELECT id, list_id, text, done, assigned_to, due_at, position, created_at
       FROM list_items WHERE list_id = $1 ORDER BY position ASC, created_at ASC`,
      [list.id],
    )
    return {
      id: list.id,
      ownerId: list.owner_id,
      chatId: list.chat_id,
      title: list.title,
      createdAt: list.created_at,
      updatedAt: list.updated_at,
      items: items.map(mapItem),
    }
  }

  function mapItem(row: ItemRow) {
    return {
      id: row.id,
      listId: row.list_id,
      text: row.text,
      done: Boolean(row.done),
      assignedTo: row.assigned_to,
      dueAt: row.due_at,
      position: Number(row.position),
      createdAt: row.created_at,
    }
  }

  async function loadList(id: string) {
    return db.one<ListRow>(
      'SELECT id, owner_id, chat_id, title, created_at, updated_at FROM lists WHERE id = $1',
      [id],
    )
  }

  async function canReadList(userId: string, list: ListRow) {
    if (!list.chat_id) return list.owner_id === userId
    const access = await spaceAccess(userId, list.chat_id)
    return access.ok
  }

  app.get('/api/lists', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.query('chatId') || null
    if (chatId) {
      if (!isId(chatId)) return c.json({ error: 'Send a valid chat.' }, 400)
      const access = await spaceAccess(session.user.id, chatId)
      if (!access.ok) return c.json({ error: 'Chat not found.' }, 404)
      const lists = await db.query<ListRow>(
        'SELECT id, owner_id, chat_id, title, created_at, updated_at FROM lists WHERE chat_id = $1 ORDER BY updated_at DESC',
        [chatId],
      )
      const out = []
      for (const list of lists) out.push(await listWithItems(list))
      return c.json({ lists: out })
    }
    const lists = await db.query<ListRow>(
      'SELECT id, owner_id, chat_id, title, created_at, updated_at FROM lists WHERE owner_id = $1 AND chat_id IS NULL ORDER BY updated_at DESC',
      [session.user.id],
    )
    const out = []
    for (const list of lists) out.push(await listWithItems(list))
    return c.json({ lists: out })
  })

  app.post('/api/lists', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['title', 'chatId']))
      return c.json({ error: 'Send the list title.' }, 400)
    const title = cleanText(body.title, 1, 120)
    if (!title) return c.json({ error: 'Use 1 to 120 characters for the title.' }, 400)
    let chatId: string | null = null
    if (body.chatId !== undefined && body.chatId !== null) {
      if (!isId(body.chatId)) return c.json({ error: 'Send a valid chat.' }, 400)
      const access = await spaceAccess(session.user.id, body.chatId)
      if (!access.ok) return c.json({ error: 'Chat not found.' }, 404)
      if (!access.canWrite)
        return c.json({ error: 'You cannot add lists in this chat.' }, 403)
      chatId = body.chatId
    }
    const id = crypto.randomUUID()
    const now = Date.now()
    await db.run(
      `INSERT INTO lists (id, owner_id, chat_id, title, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $5)`,
      [id, session.user.id, chatId, title, now],
    )
    const list: ListRow = {
      id,
      owner_id: session.user.id,
      chat_id: chatId,
      title,
      created_at: now,
      updated_at: now,
    }
    return c.json({ list: await listWithItems(list) }, 201)
  })

  app.get('/api/lists/:id', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const list = await loadList(c.req.param('id'))
    if (!list || !(await canReadList(session.user.id, list)))
      return c.json({ error: 'List not found.' }, 404)
    return c.json({ list: await listWithItems(list) })
  })

  app.patch('/api/lists/:id', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const list = await loadList(c.req.param('id'))
    if (!list || !(await canReadList(session.user.id, list)))
      return c.json({ error: 'List not found.' }, 404)
    if (list.chat_id) {
      const access = await spaceAccess(session.user.id, list.chat_id)
      if (!access.canWrite && list.owner_id !== session.user.id)
        return c.json({ error: 'You cannot edit this list.' }, 403)
    } else if (list.owner_id !== session.user.id)
      return c.json({ error: 'List not found.' }, 404)
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['title']))
      return c.json({ error: 'Send a new title.' }, 400)
    const title = cleanText(body.title, 1, 120)
    if (!title) return c.json({ error: 'Use 1 to 120 characters for the title.' }, 400)
    const now = Date.now()
    await db.run('UPDATE lists SET title = $1, updated_at = $2 WHERE id = $3', [
      title,
      now,
      list.id,
    ])
    return c.json({ list: await listWithItems({ ...list, title, updated_at: now }) })
  })

  app.delete('/api/lists/:id', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const list = await loadList(c.req.param('id'))
    if (!list || !(await canReadList(session.user.id, list)))
      return c.json({ error: 'List not found.' }, 404)
    if (list.chat_id) {
      const access = await spaceAccess(session.user.id, list.chat_id)
      if (!access.canWrite && list.owner_id !== session.user.id)
        return c.json({ error: 'You cannot delete this list.' }, 403)
    } else if (list.owner_id !== session.user.id)
      return c.json({ error: 'List not found.' }, 404)
    await db.run('DELETE FROM list_items WHERE list_id = $1', [list.id])
    await db.run('DELETE FROM lists WHERE id = $1', [list.id])
    return c.json({ ok: true })
  })

  async function listAccessForWrite(userId: string, list: ListRow) {
    if (list.chat_id) {
      const access = await spaceAccess(userId, list.chat_id)
      if (!access.ok) return { ok: false as const, error: 'List not found.', status: 404 }
      if (!access.canWrite && list.owner_id !== userId)
        return { ok: false as const, error: 'You cannot change this list.', status: 403 }
      return { ok: true as const, memberIds: access.memberIds }
    }
    if (list.owner_id !== userId)
      return { ok: false as const, error: 'List not found.', status: 404 }
    return { ok: true as const, memberIds: [userId] }
  }

  app.post('/api/lists/:id/items', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const list = await loadList(c.req.param('id'))
    if (!list) return c.json({ error: 'List not found.' }, 404)
    const access = await listAccessForWrite(session.user.id, list)
    if (!access.ok) return c.json({ error: access.error }, access.status as 400 | 403 | 404)
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['text', 'assignedTo', 'dueAt']))
      return c.json({ error: 'Send the item.' }, 400)
    const text = cleanText(body.text, 1, 500)
    if (!text) return c.json({ error: 'Use 1 to 500 characters for the item.' }, 400)
    let assignedTo: string | null = null
    if (body.assignedTo !== undefined && body.assignedTo !== null) {
      if (!isId(body.assignedTo) || !access.memberIds.includes(body.assignedTo))
        return c.json({ error: 'Assign the item to a chat member.' }, 400)
      assignedTo = body.assignedTo
    }
    let dueAt: number | null = null
    if (body.dueAt !== undefined && body.dueAt !== null) {
      dueAt = readTimestamp(body.dueAt)
      if (dueAt === null) return c.json({ error: 'Send a valid due date.' }, 400)
    }
    const count = await db.one<{ count: number }>(
      'SELECT COUNT(*) AS count FROM list_items WHERE list_id = $1',
      [list.id],
    )
    if (Number(count?.count ?? 0) >= 500)
      return c.json({ error: 'This list is full.' }, 400)
    const id = crypto.randomUUID()
    const now = Date.now()
    await db.run(
      `INSERT INTO list_items (id, list_id, text, assigned_to, due_at, position, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [id, list.id, text, assignedTo, dueAt, Number(count?.count ?? 0), now],
    )
    await db.run('UPDATE lists SET updated_at = $1 WHERE id = $2', [now, list.id])
    const row = (await db.one<ItemRow>(
      'SELECT id, list_id, text, done, assigned_to, due_at, position, created_at FROM list_items WHERE id = $1',
      [id],
    ))!
    return c.json({ item: mapItem(row) }, 201)
  })

  app.patch('/api/lists/:id/items/:itemId', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const list = await loadList(c.req.param('id'))
    if (!list) return c.json({ error: 'List not found.' }, 404)
    const access = await listAccessForWrite(session.user.id, list)
    if (!access.ok) return c.json({ error: access.error }, access.status as 400 | 403 | 404)
    const item = await db.one<ItemRow>(
      'SELECT id, list_id, text, done, assigned_to, due_at, position, created_at FROM list_items WHERE id = $1 AND list_id = $2',
      [c.req.param('itemId'), list.id],
    )
    if (!item) return c.json({ error: 'Item not found.' }, 404)
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['text', 'done', 'assignedTo', 'dueAt', 'position']))
      return c.json({ error: 'Send the item changes.' }, 400)
    let text = item.text
    let done = Boolean(item.done)
    let assignedTo = item.assigned_to
    let dueAt = item.due_at
    let position = Number(item.position)
    if (body.text !== undefined) {
      const parsed = cleanText(body.text, 1, 500)
      if (!parsed) return c.json({ error: 'Use 1 to 500 characters for the item.' }, 400)
      text = parsed
    }
    if (body.done !== undefined) {
      const value = readBool(body.done)
      if (value === null) return c.json({ error: 'done must be true or false.' }, 400)
      done = value
    }
    if (body.assignedTo !== undefined) {
      if (body.assignedTo === null) assignedTo = null
      else if (!isId(body.assignedTo) || !access.memberIds.includes(body.assignedTo))
        return c.json({ error: 'Assign the item to a chat member.' }, 400)
      else assignedTo = body.assignedTo
    }
    if (body.dueAt !== undefined) {
      if (body.dueAt === null) dueAt = null
      else {
        const parsed = readTimestamp(body.dueAt)
        if (parsed === null) return c.json({ error: 'Send a valid due date.' }, 400)
        dueAt = parsed
      }
    }
    if (body.position !== undefined) {
      const parsed = readInt(body.position, 0, 10_000)
      if (parsed === null) return c.json({ error: 'Send a valid position.' }, 400)
      position = parsed
    }
    await db.run(
      `UPDATE list_items SET text = $1, done = $2, assigned_to = $3, due_at = $4, position = $5
       WHERE id = $6`,
      [text, done, assignedTo, dueAt, position, item.id],
    )
    await db.run('UPDATE lists SET updated_at = $1 WHERE id = $2', [Date.now(), list.id])
    return c.json({
      item: mapItem({
        ...item,
        text,
        done,
        assigned_to: assignedTo,
        due_at: dueAt,
        position,
      }),
    })
  })

  app.delete('/api/lists/:id/items/:itemId', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const list = await loadList(c.req.param('id'))
    if (!list) return c.json({ error: 'List not found.' }, 404)
    const access = await listAccessForWrite(session.user.id, list)
    if (!access.ok) return c.json({ error: access.error }, access.status as 400 | 403 | 404)
    await db.run('DELETE FROM list_items WHERE id = $1 AND list_id = $2', [
      c.req.param('itemId'),
      list.id,
    ])
    return c.json({ ok: true })
  })

  /* ------------------------------------------------ Events */
  type EventRow = {
    id: string
    chat_id: string | null
    creator_id: string
    title: string
    description: string
    location: string | null
    starts_at: number
    ends_at: number | null
    created_at: number
  }

  async function mapEvent(row: EventRow, viewerId: string) {
    const counts = await db.query<{ status: string; count: number }>(
      'SELECT status, COUNT(*) AS count FROM event_rsvps WHERE event_id = $1 GROUP BY status',
      [row.id],
    )
    const mine = await db.one<{ status: string }>(
      'SELECT status FROM event_rsvps WHERE event_id = $1 AND user_id = $2',
      [row.id, viewerId],
    )
    return {
      id: row.id,
      chatId: row.chat_id,
      creatorId: row.creator_id,
      title: row.title,
      description: row.description,
      location: row.location,
      startsAt: row.starts_at,
      endsAt: row.ends_at,
      createdAt: row.created_at,
      myStatus: mine?.status ?? null,
      going: Number(counts.find((item) => item.status === 'going')?.count ?? 0),
      maybe: Number(counts.find((item) => item.status === 'maybe')?.count ?? 0),
      notGoing: Number(counts.find((item) => item.status === 'not_going')?.count ?? 0),
    }
  }

  async function loadEvent(id: string) {
    return db.one<EventRow>(
      'SELECT id, chat_id, creator_id, title, description, location, starts_at, ends_at, created_at FROM events WHERE id = $1',
      [id],
    )
  }

  async function canReadEvent(userId: string, event: EventRow) {
    if (!event.chat_id) return event.creator_id === userId
    const access = await spaceAccess(userId, event.chat_id)
    return access.ok
  }

  function readEventInput(body: Record<string, unknown>) {
    if (!onlyKeys(body, ['title', 'description', 'location', 'startsAt', 'endsAt', 'chatId']))
      return { error: 'Send the event details.' }
    const title = cleanText(body.title, 1, 120)
    if (!title) return { error: 'Use 1 to 120 characters for the title.' }
    const description =
      body.description === undefined ? '' : cleanText(body.description, 0, 5000)
    if (description === null) return { error: 'Keep the description under 5000 characters.' }
    let location: string | null = null
    if (body.location !== undefined && body.location !== null) {
      const parsed = cleanOptionalText(body.location, 200)
      if (parsed === undefined) return { error: 'Keep the location under 200 characters.' }
      location = parsed
    }
    const startsAt = readTimestamp(body.startsAt)
    if (startsAt === null) return { error: 'Send a valid start time.' }
    let endsAt: number | null = null
    if (body.endsAt !== undefined && body.endsAt !== null) {
      endsAt = readTimestamp(body.endsAt)
      if (endsAt === null || endsAt < startsAt)
        return { error: 'Send a valid end time after the start time.' }
    }
    return { title, description, location, startsAt, endsAt }
  }

  app.get('/api/events', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const chatId = c.req.query('chatId') || null
    const upcoming = c.req.query('upcoming') !== 'false'
    const now = Date.now()
    let rows: EventRow[]
    if (chatId) {
      if (!isId(chatId)) return c.json({ error: 'Send a valid chat.' }, 400)
      const access = await spaceAccess(session.user.id, chatId)
      if (!access.ok) return c.json({ error: 'Chat not found.' }, 404)
      rows = await db.query<EventRow>(
        `SELECT id, chat_id, creator_id, title, description, location, starts_at, ends_at, created_at
         FROM events WHERE chat_id = $1 AND ($2 = FALSE OR COALESCE(ends_at, starts_at) >= $3)
         ORDER BY starts_at ASC LIMIT 200`,
        [chatId, upcoming, now],
      )
    } else {
      rows = await db.query<EventRow>(
        `SELECT id, chat_id, creator_id, title, description, location, starts_at, ends_at, created_at
         FROM events WHERE creator_id = $1 AND chat_id IS NULL AND ($2 = FALSE OR COALESCE(ends_at, starts_at) >= $3)
         ORDER BY starts_at ASC LIMIT 200`,
        [session.user.id, upcoming, now],
      )
    }
    const events = []
    for (const row of rows) events.push(await mapEvent(row, session.user.id))
    return c.json({ events })
  })

  app.post('/api/events', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body) return c.json({ error: 'Send the event details.' }, 400)
    const input = readEventInput(body)
    if ('error' in input) return c.json({ error: input.error }, 400)
    let chatId: string | null = null
    if (body.chatId !== undefined && body.chatId !== null) {
      if (!isId(body.chatId)) return c.json({ error: 'Send a valid chat.' }, 400)
      const access = await spaceAccess(session.user.id, body.chatId)
      if (!access.ok) return c.json({ error: 'Chat not found.' }, 404)
      if (!access.canWrite) return c.json({ error: 'You cannot add events in this chat.' }, 403)
      chatId = body.chatId
    }
    const id = crypto.randomUUID()
    const now = Date.now()
    await db.run(
      `INSERT INTO events (id, chat_id, creator_id, title, description, location, starts_at, ends_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [id, chatId, session.user.id, input.title, input.description, input.location, input.startsAt, input.endsAt, now],
    )
    await db.run(
      `INSERT INTO event_rsvps (event_id, user_id, status, updated_at) VALUES ($1, $2, 'going', $3)
       ON CONFLICT (event_id, user_id) DO NOTHING`,
      [id, session.user.id, now],
    )
    const row = (await loadEvent(id))!
    return c.json({ event: await mapEvent(row, session.user.id) }, 201)
  })

  app.get('/api/events/:id', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const event = await loadEvent(c.req.param('id'))
    if (!event || !(await canReadEvent(session.user.id, event)))
      return c.json({ error: 'Event not found.' }, 404)
    return c.json({ event: await mapEvent(event, session.user.id) })
  })

  app.patch('/api/events/:id', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const event = await loadEvent(c.req.param('id'))
    if (!event) return c.json({ error: 'Event not found.' }, 404)
    let allowed = event.creator_id === session.user.id
    if (!allowed && event.chat_id) {
      const access = await spaceAccess(session.user.id, event.chat_id)
      allowed = access.ok && access.canWrite
    }
    if (!allowed) return c.json({ error: 'You cannot edit this event.' }, 403)
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['title', 'description', 'location', 'startsAt', 'endsAt']))
      return c.json({ error: 'Send the event changes.' }, 400)
    const merged = {
      title: body.title ?? event.title,
      description: body.description ?? event.description,
      location: body.location === undefined ? event.location : body.location,
      startsAt: body.startsAt ?? event.starts_at,
      endsAt: body.endsAt === undefined ? event.ends_at : body.endsAt,
    }
    const input = readEventInput(merged)
    if ('error' in input) return c.json({ error: input.error }, 400)
    await db.run(
      `UPDATE events SET title = $1, description = $2, location = $3, starts_at = $4, ends_at = $5 WHERE id = $6`,
      [input.title, input.description, input.location, input.startsAt, input.endsAt, event.id],
    )
    return c.json({ event: await mapEvent((await loadEvent(event.id))!, session.user.id) })
  })

  app.delete('/api/events/:id', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const event = await loadEvent(c.req.param('id'))
    if (!event) return c.json({ error: 'Event not found.' }, 404)
    let allowed = event.creator_id === session.user.id
    if (!allowed && event.chat_id) {
      const access = await spaceAccess(session.user.id, event.chat_id)
      allowed = access.ok && access.canWrite
    }
    if (!allowed) return c.json({ error: 'You cannot delete this event.' }, 403)
    await db.run('DELETE FROM event_rsvps WHERE event_id = $1', [event.id])
    await db.run('DELETE FROM events WHERE id = $1', [event.id])
    return c.json({ ok: true })
  })

  app.post('/api/events/:id/rsvp', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const event = await loadEvent(c.req.param('id'))
    if (!event || !(await canReadEvent(session.user.id, event)))
      return c.json({ error: 'Event not found.' }, 404)
    const body = parseBody(await c.req.json().catch(() => null))
    if (
      !body ||
      !onlyKeys(body, ['status']) ||
      !['going', 'maybe', 'not_going'].includes(body.status as string)
    )
      return c.json({ error: 'Choose going, maybe or not_going.' }, 400)
    await db.run(
      `INSERT INTO event_rsvps (event_id, user_id, status, updated_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (event_id, user_id) DO UPDATE SET status = EXCLUDED.status, updated_at = EXCLUDED.updated_at`,
      [event.id, session.user.id, body.status, Date.now()],
    )
    return c.json({ event: await mapEvent(event, session.user.id) })
  })

  app.get('/api/events/:id/rsvps', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const event = await loadEvent(c.req.param('id'))
    if (!event || !(await canReadEvent(session.user.id, event)))
      return c.json({ error: 'Event not found.' }, 404)
    const rows = await db.query<{
      user_id: string
      status: string
      display_name: string | null
      username: string | null
    }>(
      `SELECT r.user_id, r.status, u.display_name, u.username FROM event_rsvps r
       JOIN users u ON u.id = r.user_id WHERE r.event_id = $1 ORDER BY r.updated_at ASC`,
      [event.id],
    )
    return c.json({
      rsvps: rows.map((row) => ({
        userId: row.user_id,
        displayName: row.display_name,
        username: row.username,
        status: row.status,
      })),
    })
  })

  /* ------------------------------------------------ Business tools */
  app.get('/api/business', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const row = await db.one<{
      business_name: string | null
      business_hours: string | null
      business_location: string | null
      business_greeting: string | null
      business_away: string | null
    }>(
      'SELECT business_name, business_hours, business_location, business_greeting, business_away FROM users WHERE id = $1',
      [session.user.id],
    )
    return c.json({
      business: {
        name: row?.business_name ?? null,
        hours: row?.business_hours ? JSON.parse(row.business_hours) : null,
        location: row?.business_location ?? null,
        greeting: row?.business_greeting ?? null,
        away: row?.business_away ?? null,
      },
    })
  })

  app.patch('/api/business', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const body = parseBody(await c.req.json().catch(() => null))
    if (
      !body ||
      !onlyKeys(body, ['name', 'hours', 'location', 'greeting', 'away'])
    )
      return c.json({ error: 'Send business details.' }, 400)
    const updates: [string, unknown][] = []
    if (body.name !== undefined) {
      const value = cleanOptionalText(body.name, 120)
      if (value === undefined) return c.json({ error: 'Send a valid business name.' }, 400)
      updates.push(['business_name', value])
    }
    if (body.hours !== undefined) {
      if (body.hours === null) updates.push(['business_hours', null])
      else if (typeof body.hours !== 'object' || Array.isArray(body.hours))
        return c.json({ error: 'Send opening hours as a list or object.' }, 400)
      else {
        const text = JSON.stringify(body.hours)
        if (text.length > 2000)
          return c.json({ error: 'The opening hours are too large.' }, 400)
        updates.push(['business_hours', text])
      }
    }
    if (body.location !== undefined) {
      const value = cleanOptionalText(body.location, 200)
      if (value === undefined) return c.json({ error: 'Send a valid location.' }, 400)
      updates.push(['business_location', value])
    }
    for (const [key, column] of [
      ['greeting', 'business_greeting'],
      ['away', 'business_away'],
    ] as const) {
      if (body[key] !== undefined) {
        const value = cleanOptionalText(body[key], 500)
        if (value === undefined)
          return c.json({ error: `Keep the ${key} under 500 characters.` }, 400)
        updates.push([column, value])
      }
    }
    for (const [column, value] of updates) {
      await db.run(`UPDATE users SET ${column} = $1 WHERE id = $2`, [value, session.user.id])
    }
    return c.json({ ok: true })
  })

  app.get('/api/business/catalog', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const ownerId = c.req.query('userId') || session.user.id
    if (!isId(ownerId)) return c.json({ error: 'Send a valid user.' }, 400)
    const rows = await db.query<{
      id: string
      owner_id: string
      name: string
      description: string | null
      price_text: string | null
      media_id: string | null
      created_at: number
    }>(
      'SELECT id, owner_id, name, description, price_text, media_id, created_at FROM business_catalog WHERE owner_id = $1 ORDER BY created_at DESC LIMIT 200',
      [ownerId],
    )
    const { getMediaRows, mediaUrl } = await import('../media')
    const mediaRows = await getMediaRows(
      db,
      rows.map((row) => row.media_id).filter((value): value is string => Boolean(value)),
    )
    const now = Date.now()
    const items = []
    for (const row of rows) {
      const media = row.media_id ? mediaRows.get(row.media_id) : undefined
      items.push({
        id: row.id,
        ownerId: row.owner_id,
        name: row.name,
        description: row.description,
        priceText: row.price_text,
        mediaId: row.media_id,
        imageUrl: media ? await mediaUrl(core, media, now) : null,
        createdAt: row.created_at,
      })
    }
    return c.json({ items })
  })

  app.post('/api/business/catalog', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['name', 'description', 'priceText', 'mediaId']))
      return c.json({ error: 'Send the catalog item.' }, 400)
    const name = cleanText(body.name, 1, 120)
    if (!name) return c.json({ error: 'Use 1 to 120 characters for the item name.' }, 400)
    const description =
      body.description === undefined ? null : cleanOptionalText(body.description, 1000)
    if (description === undefined)
      return c.json({ error: 'Keep the description under 1000 characters.' }, 400)
    const priceText =
      body.priceText === undefined ? null : cleanOptionalText(body.priceText, 60)
    if (priceText === undefined)
      return c.json({ error: 'Keep the price text under 60 characters.' }, 400)
    let mediaId: string | null = null
    if (body.mediaId !== undefined && body.mediaId !== null) {
      if (!isId(body.mediaId)) return c.json({ error: 'Send a valid image.' }, 400)
      const media = await getMediaRow(db, body.mediaId)
      if (!media || media.owner_id !== session.user.id || media.kind !== 'photo')
        return c.json({ error: 'Image not found.' }, 404)
      if (isMediaGone(media, Date.now()) || !(await verifyMediaUploaded(core, media)))
        return c.json({ error: 'Upload the image first.' }, 400)
      mediaId = media.id
    }
    const count = await db.one<{ count: number }>(
      'SELECT COUNT(*) AS count FROM business_catalog WHERE owner_id = $1',
      [session.user.id],
    )
    if (Number(count?.count ?? 0) >= 200)
      return c.json({ error: 'Your catalog is full.' }, 400)
    const id = crypto.randomUUID()
    const now = Date.now()
    await db.run(
      `INSERT INTO business_catalog (id, owner_id, name, description, price_text, media_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [id, session.user.id, name, description, priceText, mediaId, now],
    )
    return c.json(
      {
        item: {
          id,
          ownerId: session.user.id,
          name,
          description,
          priceText,
          mediaId,
          createdAt: now,
        },
      },
      201,
    )
  })

  app.delete('/api/business/catalog/:id', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const row = await db.one<{ id: string; media_id: string | null }>(
      'SELECT id, media_id FROM business_catalog WHERE id = $1 AND owner_id = $2',
      [c.req.param('id'), session.user.id],
    )
    if (!row) return c.json({ error: 'Catalog item not found.' }, 404)
    await db.run('DELETE FROM business_catalog WHERE id = $1', [row.id])
    if (row.media_id) {
      const { releaseMediaIfUnused } = await import('../media')
      await releaseMediaIfUnused(core, row.media_id, Date.now())
    }
    return c.json({ ok: true })
  })

  app.get('/api/business/auto-replies', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const rows = await db.query<{ id: string; keyword: string; reply: string; created_at: number }>(
      'SELECT id, keyword, reply, created_at FROM business_auto_replies WHERE owner_id = $1 ORDER BY created_at ASC',
      [session.user.id],
    )
    return c.json({
      autoReplies: rows.map((row) => ({
        id: row.id,
        keyword: row.keyword,
        reply: row.reply,
        createdAt: row.created_at,
      })),
    })
  })

  app.post('/api/business/auto-replies', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['keyword', 'reply']))
      return c.json({ error: 'Send a keyword and reply.' }, 400)
    const keyword = cleanText(body.keyword, 1, 100)
    const reply = cleanText(body.reply, 1, 1000)
    if (!keyword || !reply)
      return c.json({ error: 'Use a short keyword and reply text.' }, 400)
    const count = await db.one<{ count: number }>(
      'SELECT COUNT(*) AS count FROM business_auto_replies WHERE owner_id = $1',
      [session.user.id],
    )
    if (Number(count?.count ?? 0) >= 100)
      return c.json({ error: 'You can add up to 100 auto replies.' }, 400)
    const id = crypto.randomUUID()
    const now = Date.now()
    await db.run(
      'INSERT INTO business_auto_replies (id, owner_id, keyword, reply, created_at) VALUES ($1, $2, $3, $4, $5)',
      [id, session.user.id, keyword, reply, now],
    )
    return c.json({ autoReply: { id, keyword, reply, createdAt: now } }, 201)
  })

  app.delete('/api/business/auto-replies/:id', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    await db.run('DELETE FROM business_auto_replies WHERE id = $1 AND owner_id = $2', [
      c.req.param('id'),
      session.user.id,
    ])
    return c.json({ ok: true })
  })
}
