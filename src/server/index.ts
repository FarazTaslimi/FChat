import dotenv from 'dotenv'
import { createServer } from 'node:http'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { getRequestListener } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono } from 'hono'
import { WebSocketServer, type WebSocket } from 'ws'
import { createApp } from './app'
import { checkApiAccess } from './api-access'
import { listChatMemberIds, listPresencePeers } from './chats'
import { loadConfig } from './config'
import { createPgDb } from './db-pg'
import { ensureSchema, type Db } from './db'
import { cleanupMedia } from './media'
import { cleanupInactiveAccounts, runMaintenance } from './maintenance'
import { MemoryHub } from './realtime'
import { getSessionByToken, tokenFromHeaders } from './sessions'
import { createStorage } from './storage'

dotenv.config({ path: '.env.local' })
dotenv.config({ path: '.env' })

async function connectDb(): Promise<Db> {
  const url = process.env.DATABASE_URL?.trim()
  if (url) return createPgDb(url)
  // No DATABASE_URL: local development fallback with Postgres in WebAssembly.
  // On Liara, set DATABASE_URL to the managed Postgres connection string.
  const { createPgliteDb } = await import('./db-pglite')
  console.log('[db] DATABASE_URL is not set. Using local PGlite at ./data/pg')
  return createPgliteDb(process.env.LOCAL_PG_DIR?.trim() || './data/pg')
}

function rejectUpgrade(
  socket: import('node:stream').Duplex,
  status: number,
  message: string,
): void {
  const body = JSON.stringify({ error: message })
  const reason =
    status === 401
      ? 'Unauthorized'
      : status === 403
        ? 'Forbidden'
        : status === 503
          ? 'Service Unavailable'
          : 'Bad Request'
  socket.write(
    `HTTP/1.1 ${status} ${reason}\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  )
  socket.destroy()
}

async function main(): Promise<void> {
  const config = loadConfig()
  const db = await connectDb()
  await ensureSchema(db)
  const storage = createStorage()
  const core = { db, storage, config }
  const hub = new MemoryHub()
  const app = createApp({ core, hub })

  const apiListener = getRequestListener(app.fetch)

  const clientDir = resolve(process.cwd(), 'dist/client')
  const hasClient = existsSync(join(clientDir, 'index.html'))
  const staticApp = new Hono()
  if (hasClient) {
    staticApp.use('/*', serveStatic({ root: './dist/client' }))
    staticApp.get('*', serveStatic({ path: './dist/client/index.html' }))
  } else {
    staticApp.get('*', (c) =>
      c.text(
        'FChat API is running. The web client is served by Vite in development (npm run dev) or from dist/client after a build.',
      ),
    )
  }
  const webListener = getRequestListener(staticApp.fetch)

  const server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0] ?? '/'
    if (path === '/api' || path.startsWith('/api/')) apiListener(req, res)
    else webListener(req, res)
  })

  /* ----------------------------------------------- WebSocket realtime */

  const wss = new WebSocketServer({ noServer: true })

  async function presence(
    userId: string,
    online: boolean,
    now: number,
  ): Promise<void> {
    await db.run('UPDATE users SET last_seen_at = $1 WHERE id = $2', [
      now,
      userId,
    ])
    const peers = await listPresencePeers(db, userId)
    hub.push(peers, { type: 'presence', userId, online, lastSeenAt: now })
  }

  function onConnection(
    ws: WebSocket,
    session: { user: { id: string; displayName: string | null } },
  ): void {
    const userId = session.user.id
    const hadSockets = hub.count(userId) > 0
    hub.add(userId, ws)
    const typingAt = new Map<string, number>()
    let alive = true

    if (!hadSockets) {
      presence(userId, true, Date.now()).catch(() => undefined)
    }

    ws.on('pong', () => {
      alive = true
    })
    const ping = setInterval(() => {
      if (!alive) {
        ws.terminate()
        return
      }
      alive = false
      try {
        ws.ping()
      } catch {
        // The close handler cleans up.
      }
    }, 30_000)
    ping.unref()

    ws.on('message', (data) => {
      void (async () => {
        let parsed: unknown
        try {
          parsed = JSON.parse(String(data))
        } catch {
          return
        }
        if (!parsed || typeof parsed !== 'object') return
        const event = parsed as Record<string, unknown>
        if (event.type === 'call.signal') {
          // WebRTC signaling relay. The media goes directly between apps.
          if (typeof event.callId !== 'string' || !event.callId) return
          if (typeof event.payload !== 'object' || event.payload === null) return
          let size = 0
          try {
            size = JSON.stringify(event.payload).length
          } catch {
            return
          }
          if (size > 40_000) return
          const sender = await db.one<{ id: string }>(
            `SELECT cp.id FROM call_participants cp
             JOIN calls c ON c.id = cp.call_id
             WHERE cp.call_id = $1 AND cp.user_id = $2 AND c.status = 'active'
               AND cp.joined_at IS NOT NULL LIMIT 1`,
            [event.callId, userId],
          )
          if (!sender) return
          const participants = await db.query<{ user_id: string }>(
            `SELECT user_id FROM call_participants
             WHERE call_id = $1 AND joined_at IS NOT NULL AND user_id != $2`,
            [event.callId, userId],
          )
          const allowed = new Set(participants.map((p) => p.user_id))
          let targets: string[]
          if (typeof event.targetUserId === 'string' && event.targetUserId) {
            if (!allowed.has(event.targetUserId)) return
            targets = [event.targetUserId]
          } else {
            targets = [...allowed]
          }
          hub.push(targets, {
            type: 'call.signal',
            callId: event.callId,
            fromUserId: userId,
            payload: event.payload,
          })
          return
        }
        if (event.type === 'delivered' && typeof event.chatId === 'string') {
          const chatId = event.chatId
          const membership = await db.one<{ kind: string }>(
            `SELECT c.kind FROM chat_members cm JOIN chats c ON c.id = cm.chat_id
             WHERE cm.chat_id = $1 AND cm.user_id = $2`,
            [chatId, userId],
          )
          if (!membership || membership.kind === 'fchat') return
          const now = Date.now()
          await db.run(
            'UPDATE chat_members SET last_delivered_at = GREATEST(last_delivered_at, $1) WHERE chat_id = $2 AND user_id = $3',
            [now, chatId, userId],
          )
          const members = await listChatMemberIds(db, chatId)
          hub.push(
            members.filter((id) => id !== userId),
            {
              type: 'chat.delivered',
              chatId,
              userId,
              lastDeliveredAt: now,
            },
          )
          return
        }
        if (event.type !== 'typing' || typeof event.chatId !== 'string') return
        const chatId = event.chatId
        const allowedActions = new Set([
          'typing',
          'record_voice',
          'record_video',
          'upload_photo',
          'upload_document',
        ])
        const action =
          typeof event.action === 'string' && allowedActions.has(event.action)
            ? event.action
            : 'typing'
        const now = Date.now()
        const last = typingAt.get(chatId) ?? 0
        if (now - last < 3_000) return
        typingAt.set(chatId, now)
        const membership = await db.one<{ kind: string }>(
          `SELECT c.kind FROM chat_members cm JOIN chats c ON c.id = cm.chat_id
           WHERE cm.chat_id = $1 AND cm.user_id = $2`,
          [chatId, userId],
        )
        if (!membership || membership.kind === 'fchat') return
        const privacy = await db.one<{ typing_indicator: boolean }>(
          'SELECT typing_indicator FROM users WHERE id = $1',
          [userId],
        )
        if (privacy?.typing_indicator === false) return
        const members = await listChatMemberIds(db, chatId)
        hub.push(
          members.filter((id) => id !== userId),
          {
            type: 'typing',
            chatId,
            userId,
            displayName: session.user.displayName,
            action,
          },
        )
      })().catch(() => undefined)
    })

    ws.on('close', () => {
      clearInterval(ping)
      const remaining = hub.remove(userId, ws)
      if (remaining === 0) {
        presence(userId, false, Date.now()).catch(() => undefined)
      }
    })
    ws.on('error', () => {
      clearInterval(ping)
      hub.remove(userId, ws)
    })
  }

  server.on('upgrade', (req, socket, head) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      if (url.pathname !== '/api/ws') {
        socket.destroy()
        return
      }
      try {
        // The web app opens this socket from the same origin. Its Origin host
        // matches the Host header, so the browser gate is skipped for it.
        const origin = typeof req.headers.origin === 'string' ? req.headers.origin : ''
        const host = typeof req.headers.host === 'string' ? req.headers.host : ''
        let sameOrigin = false
        try {
          sameOrigin = !!origin && !!host && new URL(origin).host === host
        } catch {
          sameOrigin = false
        }
        const denied = checkApiAccess(config, {
          get: (name) => {
            if (name === 'sec-fetch-site' && sameOrigin) return 'same-origin'
            const value = req.headers[name]
            return Array.isArray(value) ? value[0] ?? null : value ?? null
          },
        })
        if (denied) return rejectUpgrade(socket, denied.status, denied.error)
        const token =
          tokenFromHeaders(req.headers) || url.searchParams.get('token') || ''
        if (!token) return rejectUpgrade(socket, 401, 'Sign in to continue.')
        const session = await getSessionByToken(db, token)
        if (!session)
          return rejectUpgrade(socket, 401, 'Sign in to continue.')
        if (!session.user.displayName)
          return rejectUpgrade(
            socket,
            403,
            'Choose a display name first.',
          )
        wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, session))
      } catch {
        rejectUpgrade(socket, 503, 'Realtime is not available.')
      }
    })()
  })

  /* ------------------------------------------------------- Cleanup job */

  const runCleanup = () => {
    cleanupMedia(core, Date.now())
      .then((count) => {
        if (count > 0) console.log(`[media] Removed ${count} expired file(s).`)
      })
      .catch((error) => console.error('[media] Cleanup failed:', error))
  }
  runCleanup()
  const cleanupTimer = setInterval(runCleanup, 10 * 60_000)
  cleanupTimer.unref()

  /* ------------------------------------------------ Feature maintenance */

  const runFeatureJobs = () => {
    runMaintenance(core, hub, Date.now()).catch((error) =>
      console.error('[maintenance] Failed:', error),
    )
  }
  runFeatureJobs()
  const maintenanceTimer = setInterval(runFeatureJobs, 60_000)
  maintenanceTimer.unref()

  const runInactivePurge = () => {
    cleanupInactiveAccounts(core, hub, Date.now())
      .then((count) => {
        if (count > 0) console.log(`[maintenance] Removed ${count} inactive account(s).`)
      })
      .catch((error) => console.error('[maintenance] Inactive purge failed:', error))
  }
  const inactiveTimer = setInterval(runInactivePurge, 60 * 60_000)
  inactiveTimer.unref()

  const isDevFlag = process.argv.includes('--dev')
  const port = Number(
    process.env.APP_PORT ||
      (!isDevFlag && process.env.PORT ? process.env.PORT : '') ||
      3000,
  )
  server.listen(port, '0.0.0.0', () => {
    console.log(
      `[fchat] listening on http://0.0.0.0:${port} (storage: ${storage.driver}, media TTL: ${config.mediaTtlDays} day(s))`,
    )
  })

  const shutdown = () => {
    clearInterval(cleanupTimer)
    clearInterval(maintenanceTimer)
    clearInterval(inactiveTimer)
    wss.clients.forEach((client) => client.close(1001, 'Server restarting'))
    server.close(() => {
      db.close()
        .catch(() => undefined)
        .finally(() => process.exit(0))
    })
    setTimeout(() => process.exit(0), 5000).unref()
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
}

main().catch((error) => {
  console.error('[fchat] Failed to start:', error)
  process.exit(1)
})
