import type { FeatureContext } from '../feature-context'
import { cleanOptionalText, isId, onlyKeys, parseBody } from '../http'
import { registerPushToken, sendPushToTokens } from '../push'

export function registerPushFeatures(ctx: FeatureContext): void {
  const { app, core } = ctx
  const { db } = core

  app.post('/api/push/tokens', async (c) => {
    const session = await ctx.account(c)
    if (session instanceof Response) return session
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['token', 'platform', 'deviceId']))
      return c.json({ error: 'Send the push token.' }, 400)
    if (typeof body.token !== 'string' || body.token.length < 10 || body.token.length > 4096)
      return c.json({ error: 'Send a valid push token.' }, 400)
    const platform = body.platform ?? 'android'
    if (!['android', 'ios', 'web'].includes(platform as string))
      return c.json({ error: 'Choose android, ios or web.' }, 400)
    let deviceId: string | null = null
    if (body.deviceId !== undefined && body.deviceId !== null) {
      deviceId = cleanOptionalText(body.deviceId, 120) ?? null
      if (deviceId === undefined)
        return c.json({ error: 'Send a valid device id.' }, 400)
    }
    await registerPushToken(
      db,
      session.user.id,
      body.token,
      platform as string,
      deviceId,
    )
    return c.json({ ok: true }, 201)
  })

  app.get('/api/push/tokens', async (c) => {
    const session = await ctx.account(c)
    if (session instanceof Response) return session
    const rows = await db.query<{
      platform: string
      device_id: string | null
      created_at: number
      last_used_at: number
    }>(
      'SELECT platform, device_id, created_at, last_used_at FROM push_tokens WHERE user_id = $1 ORDER BY last_used_at DESC',
      [session.user.id],
    )
    return c.json({
      devices: rows.map((row) => ({
        platform: row.platform,
        deviceId: row.device_id,
        createdAt: row.created_at,
        lastUsedAt: row.last_used_at,
      })),
    })
  })

  app.delete('/api/push/tokens', async (c) => {
    const session = await ctx.account(c)
    if (session instanceof Response) return session
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['token']) || typeof body.token !== 'string')
      return c.json({ error: 'Send the push token.' }, 400)
    await db.run('DELETE FROM push_tokens WHERE token = $1 AND user_id = $2', [
      body.token,
      session.user.id,
    ])
    return c.json({ ok: true })
  })

  app.post('/api/push/tokens/test', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    if (!core.config.fcmServiceAccount)
      return c.json(
        {
          error: 'Push notifications are not set up yet. Add FCM_SERVICE_ACCOUNT on the server.',
          code: 'push_unavailable',
        },
        503,
      )
    const rows = await db.query<{ token: string }>(
      'SELECT token FROM push_tokens WHERE user_id = $1',
      [session.user.id],
    )
    await sendPushToTokens(
      core,
      rows.map((row) => row.token),
      { title: 'FChat', body: 'Test notification. Push works.' },
      { type: 'test' },
    )
    return c.json({ ok: true, devices: rows.length })
  })

  void isId
}
