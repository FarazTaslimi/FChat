import { beforeEach, describe, expect, test } from 'bun:test'
import { createSession } from '../src/server/sessions'
import { cleanupMedia } from '../src/server/media'
import { RateLimiter } from '../src/server/ratelimit'
import { createPgDb } from '../src/server/db-pg'
import {
  createTestContext,
  expectStatus,
  ORIGIN,
  TEST_API_KEY,
  TEST_API_SOURCE,
} from './helpers'

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = any
const json = async (response: Response | Promise<Response>): Promise<Json> =>
  (await response).json()

const t = await createTestContext()
beforeEach(async () => {
  await t.reset()
})

describe('auth', () => {
  test('start sends a signup code, wrong code fails, verify creates the account with FChat and Saved Messages', async () => {
    const start = await t.start('  Alice@Example.com ')
    expect(start.status).toBe(200)
    const startBody = await json(start)
    expect(startBody).toMatchObject({
      ok: true,
      expiresIn: 600,
      deliveredTo: 'email',
    })
    expect(startBody.devCode).toBeUndefined()
    expect(t.sent).toHaveLength(1)
    expect(t.sent[0]!.to).toBe('alice@example.com')
    expect(t.sent[0]!.code).toMatch(/^\d{6}$/)
    expect(t.sent[0]!.purpose).toBe('signup')
    expect(
      (await t.db.one<{ count: number }>('SELECT COUNT(*) AS count FROM users'))!
        .count,
    ).toBe(0)

    const wrong = t.sent[0]!.code === '000000' ? '111111' : '000000'
    expect((await t.verify('alice@example.com', wrong)).status).toBe(400)
    expect(
      (await t.db.one<{ count: number }>('SELECT COUNT(*) AS count FROM users'))!
        .count,
    ).toBe(0)

    const ok = await t.verify('alice@example.com', t.sent[0]!.code)
    expect(ok.status).toBe(201)
    const body = await json(ok)
    expect(body.created).toBe(true)
    expect(body.user).toMatchObject({
      email: 'alice@example.com',
      displayName: null,
      username: null,
      hasPassword: false,
      avatarUrl: null,
      discoverable: true,
      dmPolicy: 'everyone',
    })

    const chats = await t.db.query<{ kind: string; name: string; user_id: string }>(
      'SELECT kind, name, user_id FROM chats ORDER BY kind',
    )
    expect(chats.map((c) => c.kind).sort()).toEqual(['fchat', 'saved'])
    const fchatId = await t.chatIdFor(body.user.id, 'fchat')
    const welcome = await t.db.query<{ body: string }>(
      'SELECT body FROM messages WHERE chat_id = $1 ORDER BY seq',
      [fchatId],
    )
    expect(welcome).toHaveLength(2)
    expect(welcome[0]!.body).toContain('Welcome to FChat')
    expect((await t.verify('alice@example.com', t.sent[0]!.code)).status).toBe(400)

    // Display name is required before any chat call.
    const beforeName = await t.api(body.token, '/api/chats')
    expect(beforeName.status).toBe(403)
    expect((await json(beforeName)).code).toBe('display_name_required')
    expect((await t.setDisplayName(body.token, ' Alice ')).status).toBe(200)

    // Without a password only FChat is listed.
    const noPass = await t.chatList(body.token)
    expect(noPass.map((c) => c.kind)).toEqual(['fchat'])
    await t.givePassword(body.token)
    const all = await t.chatList(body.token)
    expect(all.map((c) => c.kind).sort()).toEqual(['fchat', 'saved'])
    expect(all.find((c) => c.kind === 'saved')).toMatchObject({
      name: 'Saved Messages',
      memberCount: 1,
      role: 'owner',
      unreadCount: 0,
    })
  })

  test('expired codes are refused, too many wrong tries lock the code, and resend has a cooldown', async () => {
    await t.start('carol@example.com')
    const code = t.sent[0]!.code
    await t.db.run('UPDATE verification_codes SET expires_at = $1', [
      Date.now() - 1,
    ])
    expect((await t.verify('carol@example.com', code)).status).toBe(400)

    await t.reset()
    await t.start('dave@example.com')
    const daveCode = t.sent[0]!.code
    const wrong = daveCode === '000000' ? '111111' : '000000'
    for (let i = 0; i < 5; i++)
      expect((await t.verify('dave@example.com', wrong)).status).toBe(400)
    const locked = await t.verify('dave@example.com', daveCode)
    expect(locked.status).toBe(400)
    expect((await json(locked)).error).toContain('Too many attempts')

    await t.reset()
    await t.start('erin@example.com')
    const first = t.sent[0]!.code
    const cooldown = await t.resend('erin@example.com')
    expect(cooldown.status).toBe(429)
    expect(cooldown.headers.get('retry-after')).toBeTruthy()
    await t.db.run(
      'UPDATE verification_codes SET created_at = created_at - 120000',
    )
    expect((await t.resend('erin@example.com')).status).toBe(200)
    expect(t.sent).toHaveLength(2)
    expect((await t.verify('erin@example.com', first)).status).toBe(400)
    expect((await t.verify('erin@example.com', t.sent[1]!.code)).status).toBe(201)
    expect((await t.resend('nobody@example.com')).status).toBe(400)
  })

  test('code cooldown is per delivery method', async () => {
    await t.signup('cooldown@example.com', 'Cooldown')
    await t.db.run(
      'UPDATE verification_codes SET created_at = created_at - 120000',
    )
    // An email code starts the cooldown for email delivery only.
    const email = await t.call('/api/auth/start', 'POST', {
      email: 'cooldown@example.com',
      delivery: 'email',
    })
    expect(email.status).toBe(200)
    expect((await json(email)).deliveredTo).toBe('email')

    // Session delivery has its own cooldown and is not blocked by the email one.
    const first = await t.start('cooldown@example.com')
    expect(first.status).toBe(200)
    expect((await json(first)).deliveredTo).toBe('session')

    // The same method again has a 1-minute cooldown with code and wait seconds.
    const again = await t.start('cooldown@example.com')
    expect(again.status).toBe(429)
    const againBody = await json(again)
    expect(againBody.code).toBe('code_cooldown')
    expect(againBody.retryAfter).toBeGreaterThan(0)
    expect(again.headers.get('retry-after')).toBeTruthy()

    // The email cooldown from the first request is still running too.
    const emailAgain = await t.call('/api/auth/start', 'POST', {
      email: 'cooldown@example.com',
      delivery: 'email',
    })
    expect(emailAgain.status).toBe(429)
    expect((await json(emailAgain)).code).toBe('code_cooldown')
  })

  test('rejects bad input, foreign or missing origins, failed mail and oversized bodies', async () => {
    for (const body of [
      {},
      { email: 'not-an-email' },
      { email: 12345 },
      { email: ['a@b.co'] },
      { email: 'a@b.co', password: 12345678 },
      { email: 'a@b.co', delivery: 'sms' },
      { email: 'a@b.co', admin: true },
      [],
      null,
    ]) {
      expect((await t.call('/api/auth/start', 'POST', body)).status).toBe(400)
    }
    expect((await t.verify('a@b.co', 'abcdef')).status).toBe(400)
    expect((await t.verify('a@b.co', '12345')).status).toBe(400)
    expect((await t.verify('not-an-email', '123456')).status).toBe(400)
    expect(
      (
        await t.call('/api/auth/verify', 'POST', {
          email: 'a@b.co',
          code: '123456',
          x: 1,
        })
      ).status,
    ).toBe(400)
    expect(
      (await t.call('/api/auth/start', 'POST', { email: 'x@y.co' }, 'https://foreign.example'))
        .status,
    ).toBe(403)
    // A native app sends no Origin and no Sec-Fetch-Site header.
    expect(
      (await t.call('/api/auth/start', 'POST', { email: 'x@y.co' }, null)).status,
    ).toBe(200)
    // A browser request with no Origin is still checked by Sec-Fetch-Site.
    const crossSiteNoOrigin = await t.request('/api/auth/start', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Sec-Fetch-Site': 'cross-site',
      },
      body: JSON.stringify({ email: 'z@y.co' }),
    })
    expect(crossSiteNoOrigin.status).toBe(403)

    t.setFailMail(true)
    expect((await t.start('fail@example.com')).status).toBe(502)
    t.setFailMail(false)
    expect(
      (
        await t.db.one<{ count: number }>(
          "SELECT COUNT(*) AS count FROM verification_codes WHERE email = 'fail@example.com' AND consumed_at IS NULL",
        )
      )!.count,
    ).toBe(0)

    const malformed = await t.call('/api/auth/start', 'POST', 'not JSON')
    expect(malformed.status).toBe(400)
    expect(
      (await t.call('/api/auth/start', 'POST', { email: 'x'.repeat(20_000) }))
        .status,
    ).toBe(413)
  })

  test('local preview returns the code when no email provider is configured', { timeout: 20_000 }, async () => {
    const local = await createTestContext({ appOrigin: null, devCodes: true })
    local.setMailMode('logged')
    const gateHeaders = {
      'X-API-Key': local.config.apiKey!,
      'X-Client-Source': local.config.apiSource,
      'Content-Type': 'application/json',
    }
    const response = await local.app.request(
      'http://localhost:5173/api/auth/start',
      {
        method: 'POST',
        headers: gateHeaders,
        body: JSON.stringify({ email: 'local@example.com' }),
      },
    )
    expect(response.status).toBe(200)
    expect((await response.json()) as Json).toMatchObject({
      devCode: local.sent[0]!.code,
    })
    const browser = await local.app.request(
      'http://localhost:5173/api/auth/start',
      {
        method: 'POST',
        headers: { ...gateHeaders, Origin: 'http://localhost:5173' },
        body: JSON.stringify({ email: 'evil@example.com' }),
      },
    )
    expect(browser.status).toBe(403)
  })

  test('every API call needs the Android app key, source and no browser headers', async () => {
    const health = await t.app.request(`${ORIGIN}/api/health`)
    expect(health.status).toBe(401)
    expect((await json(health)).code).toBe('api_key_required')

    const wrongKey = await t.app.request(`${ORIGIN}/api/health`, {
      headers: { 'X-API-Key': 'wrong', 'X-Client-Source': TEST_API_SOURCE },
    })
    expect(wrongKey.status).toBe(401)

    const wrongSource = await t.app.request(`${ORIGIN}/api/health`, {
      headers: { 'X-API-Key': TEST_API_KEY, 'X-Client-Source': 'web' },
    })
    expect(wrongSource.status).toBe(403)
    expect((await json(wrongSource)).code).toBe('client_not_allowed')

    const browser = await t.app.request(`${ORIGIN}/api/auth/start`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': TEST_API_KEY,
        'X-Client-Source': TEST_API_SOURCE,
        Origin: ORIGIN,
      },
      body: JSON.stringify({ email: 'web@example.com' }),
    })
    expect(browser.status).toBe(403)

    expect((await t.request('/api/health')).status).toBe(200)
    expect(
      (await t.call('/api/auth/start', 'POST', { email: 'android@example.com' })).status,
    ).toBe(200)
  })

  test('sessions work by cookie and bearer; sessions can be listed, revoked and logged out everywhere', async () => {
    await t.start('sess@example.com')
    const verified = await t.verify('sess@example.com', t.sent[0]!.code)
    expect(verified.status).toBe(201)
    const body = await json(verified)
    expect(body.token.length).toBeGreaterThan(20)
    expect(body.expiresAt).toBeGreaterThan(Date.now())
    const setCookie = verified.headers.get('set-cookie') || ''
    expect(setCookie).toContain(`fchat_session=${body.token}`)
    expect(setCookie).toContain('HttpOnly')
    expect(setCookie).toContain('SameSite=Lax')

    const bearerMe = await t.request('/api/auth/me', {
      headers: { Authorization: `Bearer ${body.token}` },
    })
    expect(bearerMe.status).toBe(200)
    const cookieMe = await t.request('/api/auth/me', {
      headers: { Cookie: `fchat_session=${body.token}` },
    })
    expect(cookieMe.status).toBe(200)
    expect((await t.request('/api/auth/me')).status).toBe(401)
    expect((await t.request('/api/chats')).status).toBe(401)

    expect((await t.setDisplayName(body.token, 'Sess User')).status).toBe(200)
    const fchatThread = await json(
      t.api(body.token, `/api/chats/${await t.chatIdFor(body.user.id)}/messages`),
    )
    expect(fchatThread.messages).toHaveLength(2)
    expect(fchatThread.messages[0]).toMatchObject({
      senderId: 'fchat',
      senderName: 'FChat',
      kind: 'text',
      media: null,
    })

    // Login code goes to the active device as an FChat message.
    await t.db.run(
      'UPDATE verification_codes SET created_at = created_at - 120000',
    )
    const login = await json(t.start('sess@example.com'))
    expect(login.deliveredTo).toBe('session')
    expect(t.sent).toHaveLength(1)
    const codeMessage = (
      await t.db.one<{ body: string }>(
        "SELECT body FROM messages WHERE chat_id = $1 AND body LIKE 'Login code:%'",
        [await t.chatIdFor(body.user.id)],
      )
    )!
    const code = codeMessage.body.match(/(\d{6})/)![1]!
    const second = await t.verify('sess@example.com', code)
    expect(second.status).toBe(200)
    const secondBody = await json(second)
    expect(secondBody.token).not.toBe(body.token)

    const sessions = await json(t.api(secondBody.token, '/api/auth/sessions'))
    expect(sessions.sessions.length).toBeGreaterThanOrEqual(2)
    const otherSession = sessions.sessions.find((s: Json) => !s.current)
    expect(otherSession).toBeTruthy()

    // Revoke the other session from this device.
    expect(
      (
        await t.api(
          secondBody.token,
          `/api/auth/sessions/${otherSession.id}`,
          'DELETE',
        )
      ).status,
    ).toBe(200)
    expect((await t.api(body.token, '/api/auth/me')).status).toBe(401)
    expect((await t.api(secondBody.token, '/api/auth/me')).status).toBe(200)

    // A fresh device without a session gets a new login code (sent to the active device).
    await t.db.run(
      'UPDATE verification_codes SET created_at = created_at - 120000',
    )
    expect(
      (
        await t.call(
          '/api/auth/start',
          'POST',
          { email: 'sess@example.com' },
        )
      ).status,
    ).toBe(200)
    const messagesAfter = await json(
      t.api(secondBody.token, `/api/chats/${await t.chatIdFor(body.user.id)}/messages`),
    )
    const latestCode = messagesAfter.messages
      .filter((m: Json) => m.body.startsWith('Login code:'))
      .at(-1)
    const code2 = latestCode.body.match(/(\d{6})/)![1]!
    const third = await json(t.verify('sess@example.com', code2))
    expect(third.created).toBe(false)

    expect(
      (await t.api(third.token, '/api/auth/start', 'POST', { email: 'sess@example.com' })).status,
    ).toBe(409)

    // Log out everywhere.
    expect((await t.api(third.token, '/api/auth/logout-all', 'POST')).status).toBe(200)
    expect((await t.api(secondBody.token, '/api/auth/me')).status).toBe(401)
    expect((await t.api(third.token, '/api/auth/me')).status).toBe(401)

    // WebSocket route needs a valid session.
    expect((await t.request('/api/ws')).status).toBe(401)
    expect((await t.api('bad-token', '/api/ws')).status).toBe(401)
    const fresh = await t.signup('ws@example.com', 'WS User')
    expect((await t.api(fresh.token, '/api/ws')).status).toBe(426)
  })

  test('email login: no-password accounts can ask for email; password accounts must confirm the password first', async () => {
    const plain = await t.signup('plain@example.com', 'Plain')
    const guarded = await t.member('guarded@example.com', 'Guarded')
    const backdateCodes = () =>
      t.db.run('UPDATE verification_codes SET created_at = created_at - 120000')

    // No-password account with an active device: default goes to the device.
    await backdateCodes()
    expect((await json(t.start('plain@example.com'))).deliveredTo).toBe('session')

    // The same account can ask for an email code without a password.
    await backdateCodes()
    const mailBefore = t.sent.length
    const plainEmail = await t.call('/api/auth/start', 'POST', {
      email: 'plain@example.com',
      delivery: 'email',
    })
    expect(plainEmail.status).toBe(200)
    expect((await json(plainEmail)).deliveredTo).toBe('email')
    expect(t.sent.length).toBe(mailBefore + 1)
    expect(t.sent.at(-1)!.to).toBe('plain@example.com')

    // Password account with an active device: default still goes to the device.
    await backdateCodes()
    expect((await json(t.start('guarded@example.com'))).deliveredTo).toBe('session')

    // Email delivery now needs the password.
    await backdateCodes()
    const noPassword = await t.call('/api/auth/start', 'POST', {
      email: 'guarded@example.com',
      delivery: 'email',
    })
    expect(noPassword.status).toBe(403)
    expect((await json(noPassword)).code).toBe('email_code_password_required')

    const wrongPassword = await t.call('/api/auth/start', 'POST', {
      email: 'guarded@example.com',
      delivery: 'email',
      password: 'wrong-password',
    })
    expect(wrongPassword.status).toBe(403)
    expect((await json(wrongPassword)).code).toBe('password_incorrect')

    await backdateCodes()
    const guardedMailBefore = t.sent.length
    const guardedEmail = await t.call('/api/auth/start', 'POST', {
      email: 'guarded@example.com',
      delivery: 'email',
      password: 'long-enough',
    })
    expect(guardedEmail.status).toBe(200)
    expect((await json(guardedEmail)).deliveredTo).toBe('email')
    expect(t.sent.length).toBe(guardedMailBefore + 1)
    expect(t.sent.at(-1)!.to).toBe('guarded@example.com')

    // Resend to email also needs the password.
    await backdateCodes()
    expect(
      (
        await t.call('/api/auth/resend', 'POST', {
          email: 'guarded@example.com',
          delivery: 'email',
        })
      ).status,
    ).toBe(403)
    await backdateCodes()
    const resent = await t.call('/api/auth/resend', 'POST', {
      email: 'guarded@example.com',
      delivery: 'email',
      password: 'long-enough',
    })
    expect(resent.status).toBe(200)
    expect((await json(resent)).deliveredTo).toBe('email')

    // With no active device, the default email code also needs the password.
    await t.api(guarded.token, '/api/auth/logout-all', 'POST')
    await backdateCodes()
    const locked = await t.call('/api/auth/start', 'POST', {
      email: 'guarded@example.com',
    })
    expect(locked.status).toBe(403)
    expect((await json(locked)).code).toBe('email_code_password_required')
    await backdateCodes()
    const unlocked = await t.call('/api/auth/start', 'POST', {
      email: 'guarded@example.com',
      password: 'long-enough',
    })
    expect(unlocked.status).toBe(200)
    expect((await json(unlocked)).deliveredTo).toBe('email')
    const freshLogin = await t.verify('guarded@example.com', t.sent.at(-1)!.code)
    expect(freshLogin.status).toBe(200)
    expect((await json(freshLogin)).created).toBe(false)
  })

  test('password: set once, gate other chats, change it, and reset it by email code', async () => {
    const gate = await t.signup('gate@example.com', 'Gate User')
    const other = await t.member('other@example.com', 'Other User')
    const carol = await t.member('carol@example.com', 'Carol')

    // Make a direct chat for the user without a password (by the other user).
    const directResp = await t.api(other.token, '/api/chats/direct', 'POST', {
      userId: gate.user.id,
    })
    expectStatus(directResp, 201)
    const directId = (await json(directResp)).chat.id
    expectStatus(
      await t.api(other.token, `/api/chats/${directId}/messages`, 'POST', {
        body: 'psst',
      }),
      201,
    )

    // Without a password: FChat is readable, the direct chat is closed.
    expect((await t.api(gate.token, `/api/chats/${directId}/messages`)).status).toBe(403)
    expect((await t.api(gate.token, `/api/chats/${directId}/messages`, 'POST', { body: 'hi' })).status).toBe(403)
    const blocked = await t.api(gate.token, `/api/chats/${directId}/read`, 'POST')
    expect(blocked.status).toBe(403)
    expect((await json(blocked)).code).toBe('password_required')
    expect(
      (await t.api(gate.token, `/api/chats/${await t.chatIdFor(gate.user.id)}/messages`)).status,
    ).toBe(200)

    // Set password validation.
    for (const body of [
      { password: 'short' },
      { password: '        ' },
      { password: 'long-enough', x: 1 },
      { password: 12345678 },
    ]) {
      expect((await t.api(gate.token, '/api/auth/password', 'POST', body)).status).toBe(400)
    }
    expect((await t.api(gate.token, '/api/auth/password', 'POST', { password: 'long-enough' })).status).toBe(200)
    expect((await t.api(gate.token, '/api/auth/password', 'POST', { password: 'another-pass' })).status).toBe(409)
    expect((await t.api(gate.token, `/api/chats/${directId}/messages`)).status).toBe(200)

    // Change password: wrong current is refused, right current revokes other sessions.
    const extra = await createSession(t.db, gate.user.id)
    expect(
      (await t.api(gate.token, '/api/auth/password/change', 'POST', { currentPassword: 'wrong-password', newPassword: 'new-password-1' })).status,
    ).toBe(403)
    expect(
      (await t.api(gate.token, '/api/auth/password/change', 'POST', { currentPassword: 'long-enough', newPassword: 'new-password-1' })).status,
    ).toBe(200)
    expect((await t.api(extra.token, '/api/auth/me')).status).toBe(401)
    expect((await t.api(gate.token, '/api/auth/me')).status).toBe(200)

    // Reset password by email code.
    await t.db.run(
      'UPDATE verification_codes SET created_at = created_at - 120000',
    )
    expect((await t.call('/api/auth/password/reset/start', 'POST', { email: 'carol@example.com' })).status).toBe(200)
    const resetCode = t.sent.at(-1)!
    expect(resetCode.purpose).toBe('reset')
    expect((await t.call('/api/auth/password/reset/verify', 'POST', { email: 'carol@example.com', code: resetCode.code, password: 'short' })).status).toBe(400)
    expect((await t.call('/api/auth/password/reset/verify', 'POST', { email: 'carol@example.com', code: resetCode.code === '000000' ? '111111' : '000000', password: 'carol-new-pass-1' })).status).toBe(400)
    expect(
      (await t.call('/api/auth/password/reset/verify', 'POST', { email: 'carol@example.com', code: resetCode.code, password: 'carol-new-pass-1' })).status,
    ).toBe(200)
    expect((await t.api(carol.token, '/api/auth/me')).status).toBe(401)

    // Unknown email gives the same generic answer and sends no mail.
    const before = t.sent.length
    expect((await t.call('/api/auth/password/reset/start', 'POST', { email: 'nobody@example.com' })).status).toBe(200)
    expect(t.sent.length).toBe(before)
    // Login after reset uses email because all sessions are gone. The new
    // password must be sent because this account has a password.
    await t.db.run(
      'UPDATE verification_codes SET created_at = created_at - 120000',
    )
    expect((await t.start('carol@example.com')).status).toBe(403)
    const carolLogin = await t.call('/api/auth/start', 'POST', {
      email: 'carol@example.com',
      password: 'carol-new-pass-1',
    })
    expect((await json(carolLogin)).deliveredTo).toBe('email')
    const carolBody = await json(
      await t.verify('carol@example.com', t.sent.at(-1)!.code),
    )
    expect(
      (await t.api(carolBody.token, '/api/auth/password/change', 'POST', { currentPassword: 'carol-new-pass-1', newPassword: 'carol-new-pass-2' })).status,
    ).toBe(200)
  })
})

describe('people, contacts, privacy and safety', () => {
  test('usernames are unique, people are found by username, contacts are added by email, privacy and blocks work', async () => {
    const alice = await t.member('alice@example.com', 'Alice')
    const bob = await t.member('bob@example.com', 'Bob')
    const carol = await t.member('carol@example.com', 'Carol')

    for (const body of [
      {},
      { username: 'b' },
      { username: '1bob' },
      { username: 'bob!' },
      { username: 'x'.repeat(33) },
      { username: 42 },
      { username: 'bob', admin: true },
    ]) {
      expect((await t.api(bob.token, '/api/auth/username', 'POST', body)).status).toBe(400)
    }
    const set = await t.api(bob.token, '/api/auth/username', 'POST', {
      username: '@Bob_X',
    })
    expect((await json(set)).user.username).toBe('bob_x')
    expect((await t.api(carol.token, '/api/auth/username', 'POST', { username: 'BOB_X' })).status).toBe(409)
    expect((await t.api(carol.token, '/api/auth/username', 'POST', { username: 'carol' })).status).toBe(200)

    const search = await t.api(alice.token, '/api/users/search?q=@BO')
    expectStatus(search, 200)
    const found = await json(search)
    expect(found.users).toHaveLength(1)
    expect(found.users[0]).toMatchObject({
      id: bob.user.id,
      username: 'bob_x',
      displayName: 'Bob',
      isContact: false,
      avatarUrl: null,
    })
    expect(JSON.stringify(found)).not.toContain('bob@example.com')
    expect((await json(t.api(alice.token, '/api/users/search?q=%25'))).users).toHaveLength(0)

    // Privacy: hide from username search.
    expect(
      (await t.api(bob.token, '/api/settings', 'PATCH', { discoverable: false })).status,
    ).toBe(200)
    expect((await json(t.api(alice.token, '/api/users/search?q=bob'))).users).toHaveLength(0)
    expect((await json(t.api(alice.token, '/api/users/search?q=carol'))).users).toHaveLength(1)
    expect((await t.api(bob.token, '/api/settings', 'PATCH', { discoverable: true })).status).toBe(200)

    // Contacts by email.
    expect((await t.api(alice.token, '/api/contacts', 'POST', { email: 'nobody@example.com' })).status).toBe(404)
    expect((await t.api(alice.token, '/api/contacts', 'POST', { email: 'alice@example.com' })).status).toBe(400)
    expect((await t.api(alice.token, '/api/contacts', 'POST', { email: 'bad' })).status).toBe(400)
    expect((await t.api(alice.token, '/api/contacts', 'POST', { email: 'bob@example.com', admin: true })).status).toBe(400)
    const added = await t.api(alice.token, '/api/contacts', 'POST', {
      email: ' BOB@example.com ',
    })
    expectStatus(added, 201)
    expect((await json(added)).contact).toMatchObject({
      id: bob.user.id,
      email: 'bob@example.com',
      username: 'bob_x',
      avatarUrl: null,
    })
    expect((await t.api(alice.token, '/api/contacts', 'POST', { email: 'bob@example.com' })).status).toBe(409)
    expect((await json(t.api(alice.token, '/api/contacts'))).contacts.map((c: Json) => c.id)).toEqual([bob.user.id])
    expect((await json(t.api(alice.token, '/api/users/search?q=bob'))).users[0].isContact).toBe(true)

    // dmPolicy: contacts only.
    expect(
      (await t.api(bob.token, '/api/settings', 'PATCH', { dmPolicy: 'contacts' })).status,
    ).toBe(200)
    expect((await t.api(alice.token, '/api/chats/direct', 'POST', { userId: bob.user.id })).status).toBe(403)
    expect((await t.api(bob.token, '/api/contacts', 'POST', { email: 'alice@example.com' })).status).toBe(201)
    const dm = await t.api(alice.token, '/api/chats/direct', 'POST', { userId: bob.user.id })
    expectStatus(dm, 201)
    const dmId = (await json(dm)).chat.id
    expect((await t.api(bob.token, '/api/settings', 'PATCH', { dmPolicy: 'contacts' })).status).toBe(200)
    expect((await t.api(bob.token, '/api/settings', 'PATCH', { dmPolicy: 'nobody' })).status).toBe(400)
    expect((await t.api(bob.token, '/api/settings', 'PATCH', {})).status).toBe(400)

    // Block: no direct chat, no messages, hidden from search.
    expect((await t.api(bob.token, '/api/blocks', 'POST', { userId: bob.user.id })).status).toBe(400)
    expect((await t.api(bob.token, '/api/blocks', 'POST', { userId: 'missing' })).status).toBe(404)
    expect((await t.api(bob.token, '/api/blocks', 'POST', { userId: alice.user.id })).status).toBe(201)
    expect((await t.api(alice.token, '/api/chats/direct', 'POST', { userId: bob.user.id })).status).toBe(403)
    expect((await t.api(alice.token, `/api/chats/${dmId}/messages`, 'POST', { body: 'hello?' })).status).toBe(403)
    expect((await json(t.api(alice.token, '/api/users/search?q=bob'))).users).toHaveLength(0)
    const blocks = await json(t.api(bob.token, '/api/blocks'))
    expect(blocks.blocks).toHaveLength(1)
    expect(blocks.blocks[0]).toMatchObject({ id: alice.user.id, displayName: 'Alice' })
    expect((await t.api(bob.token, `/api/blocks/${alice.user.id}`, 'DELETE')).status).toBe(200)
    expect((await t.api(alice.token, `/api/chats/${dmId}/messages`, 'POST', { body: 'hello!' })).status).toBe(201)

    // Reports.
    const msg = (await json(t.api(alice.token, '/api/chats', 'POST', {
      kind: 'group',
      name: 'Report Here',
      visibility: 'public',
    }))).chat
    const posted = await t.sendText(alice.token, msg.id, 'spam text')
    expect(
      (await t.api(carol.token, '/api/reports', 'POST', {
        targetType: 'message',
        targetId: posted.id,
        reason: 'spam',
      })).status,
    ).toBe(404) // carol is not a member of this group yet
    expect(
      (await t.api(alice.token, '/api/reports', 'POST', {
        targetType: 'message',
        targetId: posted.id,
        reason: 'spam',
        note: 'lots of links',
      })).status,
    ).toBe(201)
    expect(
      (await t.api(carol.token, '/api/reports', 'POST', {
        targetType: 'chat',
        targetId: msg.id,
        reason: 'abuse',
      })).status,
    ).toBe(201)
    expect(
      (await t.api(alice.token, '/api/reports', 'POST', {
        targetType: 'user',
        targetId: bob.user.id,
        reason: 'other',
      })).status,
    ).toBe(201)
    expect(
      (await t.api(carol.token, '/api/reports', 'POST', {
        targetType: 'user',
        targetId: 'missing',
        reason: 'other',
      })).status,
    ).toBe(404)
    expect(
      (await t.api(alice.token, '/api/reports', 'POST', {
        targetType: 'user',
        targetId: bob.user.id,
        reason: 'bad-reason',
      })).status,
    ).toBe(400)

    expect((await t.api(alice.token, `/api/contacts/${bob.user.id}`, 'DELETE')).status).toBe(200)
    expect((await json(t.api(alice.token, '/api/contacts'))).contacts).toHaveLength(0)
  })
})

describe('direct chats', () => {
  test('send, reply, edit, react, delete, unread, read receipts, search, dedupe, pagination, mute and unread mark', async () => {
    const alice = await t.member('alice@example.com', 'Alice')
    const bob = await t.member('bob@example.com', 'Bob')
    const carol = await t.member('carol@example.com', 'Carol')

    for (const body of [
      {},
      { userId: 42 },
      { userId: alice.user.id },
      { userId: 'missing' },
      { userId: bob.user.id, admin: true },
    ]) {
      expect(
        (await t.api(alice.token, '/api/chats/direct', 'POST', body)).status,
      ).toBe(body.userId === 'missing' ? 404 : 400)
    }
    const created = await t.api(alice.token, '/api/chats/direct', 'POST', {
      userId: bob.user.id,
    })
    expectStatus(created, 201)
    const direct = (await json(created)).chat
    expect(direct).toMatchObject({
      kind: 'direct',
      name: 'Bob',
      memberCount: 2,
      peer: { id: bob.user.id },
    })
    expect(t.hub.pushed.some((p) => p.userId === bob.user.id && p.event.type === 'chat.refresh')).toBe(true)
    const repeat = await t.api(bob.token, '/api/chats/direct', 'POST', { userId: alice.user.id })
    expect((await json(repeat)).chat.id).toBe(direct.id)

    // Input checks.
    for (const body of [
      { body: '' },
      { body: '   ' },
      { body: 'x'.repeat(2001) },
      { body: 'hi', extra: 1 },
      { body: 'hi', kind: 'sticker' },
      { body: 'hi', mediaId: 'nope' },
      { body: 'hi', clientId: 'bad id!' },
    ]) {
      expect((await t.api(alice.token, `/api/chats/${direct.id}/messages`, 'POST', body)).status).toBe(400)
    }
    t.clearPushed()
    const message = await t.sendText(alice.token, direct.id, '  Hello Bob  ', {
      clientId: 'client-1',
    })
    expect(message).toMatchObject({
      body: 'Hello Bob',
      senderId: alice.user.id,
      senderName: 'Alice',
      kind: 'text',
      media: null,
      reactions: [],
      pinnedAt: null,
      clientId: 'client-1',
    })
    expect(t.hub.pushed.some((p) => p.userId === bob.user.id && p.event.type === 'message.new')).toBe(true)

    // Safe resend with the same clientId returns the same message, no duplicate.
    const again = await t.sendText(alice.token, direct.id, 'Hello Bob', {
      clientId: 'client-1',
    })
    expect(again.id).toBe(message.id)
    expect(
      (await t.db.one<{ count: number }>('SELECT COUNT(*) AS count FROM messages WHERE chat_id = $1', [direct.id]))!.count,
    ).toBe(1)
    const otherDirect = await json(
      t.api(alice.token, '/api/chats/direct', 'POST', { userId: carol.user.id }),
    )
    expect(
      (await t.api(alice.token, `/api/chats/${otherDirect.chat.id}/messages`, 'POST', {
        body: 'different chat',
        clientId: 'client-1',
      })).status,
    ).toBe(409)

    // Non-members cannot read or write.
    expect((await t.api(carol.token, `/api/chats/${direct.id}/messages`)).status).toBe(404)
    expect((await t.api(carol.token, `/api/chats/${direct.id}/messages`, 'POST', { body: 'sneak' })).status).toBe(404)

    // Unread counts, read receipts, unread mark and mute.
    expect((await t.chatList(bob.token)).find((c) => c.id === direct.id)!.unreadCount).toBe(1)
    expect((await t.chatList(alice.token)).find((c) => c.id === direct.id)!.unreadCount).toBe(0)
    t.clearPushed()
    expect((await t.api(bob.token, `/api/chats/${direct.id}/read`, 'POST')).status).toBe(200)
    expect(t.hub.pushed.some((p) => p.userId === alice.user.id && p.event.type === 'chat.read')).toBe(true)
    expect((await t.chatList(bob.token)).find((c) => c.id === direct.id)!.unreadCount).toBe(0)
    expect(typeof (await t.chatList(alice.token)).find((c) => c.id === direct.id)!.peer!.lastSeenAt).toBe('number')
    expect(typeof (await t.chatList(alice.token)).find((c) => c.id === direct.id)!.peer!.lastReadAt).toBe('number')

    const unread = await t.api(bob.token, `/api/chats/${direct.id}/unread`, 'POST', {})
    expectStatus(unread, 200)
    expect((await json(unread)).chat.unreadCount).toBe(1)
    const mute = await t.api(alice.token, `/api/chats/${direct.id}/mute`, 'POST', { muted: true })
    expectStatus(mute, 200)
    expect((await json(mute)).chat.muted).toBe(true)
    expect((await t.api(alice.token, `/api/chats/${direct.id}/mute`, 'POST', { muted: 'yes' })).status).toBe(400)
    expect((await t.api(bob.token, `/api/chats/${direct.id}/read`, 'POST')).status).toBe(200)

    // Reply, edit, reactions.
    const replyResponse = await t.api(bob.token, `/api/chats/${direct.id}/messages`, 'POST', {
      body: 'Hi Alice',
      replyToId: message.id,
    })
    expectStatus(replyResponse, 201)
    const reply = (await json(replyResponse)).message
    expect(reply.replyTo).toMatchObject({ id: message.id, senderName: 'Alice', body: 'Hello Bob', kind: 'text', deleted: false })
    expect((await t.api(bob.token, `/api/chats/${direct.id}/messages`, 'POST', { body: 'x', replyToId: 'missing' })).status).toBe(400)
    expect((await t.api(bob.token, `/api/messages/${message.id}`, 'PATCH', { body: 'hacked' })).status).toBe(403)
    expect((await t.api(alice.token, `/api/messages/${message.id}`, 'PATCH', { body: '' })).status).toBe(400)
    const editedResponse = await t.api(alice.token, `/api/messages/${message.id}`, 'PATCH', { body: 'Hello Bob!' })
    expectStatus(editedResponse, 200)
    const editedBody = (await json(editedResponse)).message
    expect(editedBody.body).toBe('Hello Bob!')
    expect(typeof editedBody.editedAt).toBe('number')

    const react = await t.api(bob.token, `/api/messages/${message.id}/reactions`, 'POST', { emoji: '👍' })
    expectStatus(react, 200)
    expect((await json(react)).message.reactions).toEqual([{ emoji: '👍', count: 1, mine: true }])
    const aliceView = await json(t.api(alice.token, `/api/chats/${direct.id}/messages`))
    expect(aliceView.messages.find((m: Json) => m.id === message.id).reactions).toEqual([{ emoji: '👍', count: 1, mine: false }])
    expect((await t.api(alice.token, `/api/messages/${message.id}/reactions`, 'POST', { emoji: '💩' })).status).toBe(400)
    expect((await json(t.api(bob.token, `/api/messages/${message.id}/reactions`, 'POST', { emoji: '👍' }))).message.reactions).toEqual([])

    // Search chats and messages.
    expect((await json(t.api(alice.token, '/api/search?q=bob'))).chats.some((c: Json) => c.id === direct.id)).toBe(true)
    const results = await json(t.api(alice.token, '/api/search?q=hello'))
    expect(results.messages.some((m: Json) => m.id === message.id && m.chatId === direct.id && m.chatName === 'Bob' && m.senderName === 'Alice' && m.kind === 'text')).toBe(true)
    expect((await json(t.api(carol.token, '/api/search?q=hello'))).messages).toHaveLength(0)

    // Pagination.
    const pageIds: string[] = []
    for (let i = 1; i <= 5; i++) {
      pageIds.push((await t.sendText(alice.token, direct.id, `page ${i}`)).id)
    }
    const latestPage = await json(t.api(alice.token, `/api/chats/${direct.id}/messages?limit=2`))
    expect(latestPage.messages.map((m: Json) => m.id)).toEqual(pageIds.slice(3))
    expect(latestPage.hasMore).toBe(true)
    expect(latestPage.reads).toHaveLength(2)
    const beforePage = await json(t.api(alice.token, `/api/chats/${direct.id}/messages?limit=2&before=${pageIds[3]}`))
    expect(beforePage.messages.map((m: Json) => m.id)).toEqual(pageIds.slice(1, 3))
    expect(beforePage.hasMore).toBe(true)
    const firstPage = await json(t.api(alice.token, `/api/chats/${direct.id}/messages?limit=2&before=${pageIds[0]}`))
    expect(firstPage.messages.map((m: Json) => m.id)).toEqual([message.id, reply.id])
    expect(firstPage.hasMore).toBe(false)
    const afterPage = await json(t.api(alice.token, `/api/chats/${direct.id}/messages?limit=2&after=${reply.id}`))
    expect(afterPage.messages.map((m: Json) => m.id)).toEqual(pageIds.slice(0, 2))
    expect(afterPage.hasMore).toBe(true)
    expect((await t.api(alice.token, `/api/chats/${direct.id}/messages?limit=abc`)).status).toBe(400)
    expect((await t.api(alice.token, `/api/chats/${direct.id}/messages?limit=999`)).status).toBe(200)

    // Delete.
    expect((await t.api(bob.token, `/api/messages/${message.id}`, 'DELETE')).status).toBe(403)
    expect((await t.api(alice.token, `/api/messages/${message.id}`, 'DELETE')).status).toBe(200)
    const afterDelete = await json(t.api(bob.token, `/api/chats/${direct.id}/messages?limit=100`))
    const deleted = afterDelete.messages.find((m: Json) => m.id === message.id)
    expect(deleted.deletedAt).toBeGreaterThan(0)
    expect(deleted.body).toBe('')
    expect(deleted.reactions).toEqual([])
    expect(afterDelete.messages.find((m: Json) => m.id === reply.id).replyTo).toMatchObject({
      id: message.id,
      senderName: '',
      body: 'This message was deleted.',
      deleted: true,
    })
    expect((await t.api(alice.token, `/api/messages/${message.id}`, 'PATCH', { body: 'x' })).status).toBe(400)
    expect((await t.api(alice.token, `/api/messages/${message.id}/reactions`, 'POST', { emoji: '👍' })).status).toBe(400)
  })
})

describe('groups, channels and saved messages', () => {
  test('groups and channels: roles, permissions, ban, edit, delete, discover and join', async () => {
    const alice = await t.member('owner@example.com', 'Owner')
    const bob = await t.member('bob@example.com', 'Bob')
    const carol = await t.member('carol@example.com', 'Carol')

    for (const body of [
      {},
      { kind: 'direct', name: 'X', visibility: 'public' },
      { kind: 'group', name: '', visibility: 'public' },
      { kind: 'group', name: 'x'.repeat(61), visibility: 'public' },
      { kind: 'group', name: 'X', visibility: 'secret' },
      { kind: 'group', name: 'X', visibility: 'public', memberIds: 'bob' },
      { kind: 'group', name: 'X', visibility: 'public', memberIds: [123] },
      { kind: 'group', name: 'X', visibility: 'public', memberIds: ['missing'] },
      { kind: 'group', name: 'X', visibility: 'public', extra: true },
    ]) {
      expect((await t.api(alice.token, '/api/chats', 'POST', body)).status).toBe(400)
    }

    const groupResponse = await t.api(alice.token, '/api/chats', 'POST', {
      kind: 'group',
      name: '  Study   Group ',
      visibility: 'private',
      memberIds: [bob.user.id, bob.user.id, alice.user.id],
    })
    expectStatus(groupResponse, 201)
    const group = (await json(groupResponse)).chat
    expect(group).toMatchObject({ kind: 'group', name: 'Study Group', visibility: 'private', memberCount: 2, isOwner: true, role: 'owner' })
    expect((await t.api(bob.token, `/api/chats/${group.id}/messages`, 'POST', { body: 'Hi group' })).status).toBe(201)
    expect((await t.api(carol.token, `/api/chats/${group.id}/messages`)).status).toBe(404)
    expect((await t.api(carol.token, `/api/chats/${group.id}/join`, 'POST')).status).toBe(403)
    expect((await json(t.api(carol.token, '/api/discover?q=study'))).items).toHaveLength(0)

    // Only owner/admin add members.
    expect((await t.api(bob.token, `/api/chats/${group.id}/members`, 'POST', { userId: carol.user.id })).status).toBe(403)
    expect((await t.api(alice.token, `/api/chats/${group.id}/members`, 'POST', { userId: 'missing' })).status).toBe(404)
    expect((await t.api(alice.token, `/api/chats/${group.id}/members`, 'POST', { userId: carol.user.id })).status).toBe(201)
    expect((await t.api(alice.token, `/api/chats/${group.id}/members`, 'POST', { userId: carol.user.id })).status).toBe(409)
    expect((await t.api(alice.token, `/api/chats/${group.id}/members`, 'POST', { userId: bob.user.id })).status).toBe(409)
    const members = (await json(t.api(carol.token, `/api/chats/${group.id}/members`))).members
    expect(members.find((m: Json) => m.id === alice.user.id).role).toBe('owner')
    expect(members.find((m: Json) => m.id === bob.user.id)).toMatchObject({ displayName: 'Bob', role: 'member', avatarUrl: null })

    // Members post; the owner moderates; promote to admin gives moderation powers.
    const carolMessage = await t.sendText(carol.token, group.id, 'Thanks')
    const aliceMessage = await t.sendText(alice.token, group.id, 'Owner note')
    expect((await t.api(carol.token, `/api/messages/${aliceMessage.id}`, 'DELETE')).status).toBe(403)
    expect((await t.api(bob.token, `/api/messages/${carolMessage.id}`, 'DELETE')).status).toBe(403)
    expect((await t.api(bob.token, `/api/chats/${group.id}/members/${carol.user.id}`, 'PATCH', { role: 'admin' })).status).toBe(403)
    expect((await t.api(alice.token, `/api/chats/${group.id}/members/${bob.user.id}`, 'PATCH', { role: 'admin' })).status).toBe(200)
    expect((await t.api(bob.token, `/api/messages/${carolMessage.id}`, 'DELETE')).status).toBe(200)
    expect((await t.api(bob.token, `/api/messages/${aliceMessage.id}/pin`, 'POST')).status).toBe(200)
    expect((await json(t.api(alice.token, `/api/chats/${group.id}/pinned`))).messages.map((m: Json) => m.id)).toEqual([aliceMessage.id])
    expect((await t.api(alice.token, `/api/messages/${aliceMessage.id}/pin`, 'DELETE')).status).toBe(200)
    expect((await t.api(bob.token, `/api/chats/${group.id}/members/${alice.user.id}`, 'DELETE')).status).toBe(400)
    expect((await t.api(alice.token, `/api/chats/${group.id}/members/${bob.user.id}`, 'PATCH', { role: 'member' })).status).toBe(200)
    expect((await t.api(bob.token, `/api/messages/${aliceMessage.id}`, 'DELETE')).status).toBe(403)
    expect((await t.api(alice.token, `/api/chats/${group.id}/members`, 'POST', { userId: bob.user.id })).status).toBe(409)

    // Leave.
    expect((await t.api(alice.token, `/api/chats/${group.id}/leave`, 'POST')).status).toBe(400)
    expect((await t.api(carol.token, `/api/chats/${group.id}/leave`, 'POST')).status).toBe(200)
    expect((await t.api(carol.token, `/api/chats/${group.id}/messages`)).status).toBe(404)

    // Edit chat: owner only; avatar upload works.
    expect((await t.api(bob.token, `/api/chats/${group.id}`, 'PATCH', { name: 'Hacked' })).status).toBe(403)
    const avatarId = await t.upload(alice.token, 'avatar')
    const edited = await t.api(alice.token, `/api/chats/${group.id}`, 'PATCH', {
      name: 'Study Club',
      visibility: 'public',
      avatarMediaId: avatarId,
    })
    expectStatus(edited, 200)
    const editedChat = (await json(edited)).chat
    expect(editedChat).toMatchObject({ name: 'Study Club', visibility: 'public' })
    expect(typeof editedChat.avatarUrl).toBe('string')

    // Public group: discover, join, ban.
    const pub = await json(t.api(alice.token, '/api/chats', 'POST', {
      kind: 'group',
      name: 'Open Chat',
      visibility: 'public',
    }))
    const publicGroup = pub.chat
    expect((await json(t.api(carol.token, `/api/discover?q=open`))).items).toHaveLength(1)
    expect((await t.api(carol.token, `/api/chats/${publicGroup.id}/join`, 'POST')).status).toBe(200)
    expect((await t.sendText(carol.token, publicGroup.id, 'Hello open chat')).body).toBe('Hello open chat')
    expect((await t.api(alice.token, `/api/chats/${publicGroup.id}/members/${carol.user.id}`, 'DELETE', { ban: true })).status).toBe(200)
    expect((await t.api(carol.token, `/api/chats/${publicGroup.id}/messages`)).status).toBe(404)
    expect((await t.api(carol.token, `/api/chats/${publicGroup.id}/join`, 'POST')).status).toBe(403)

    // Channel: anyone joins, only the owner posts, admins do not exist.
    const channel = (await json(t.api(alice.token, '/api/chats', 'POST', {
      kind: 'channel',
      name: 'FChat News',
      visibility: 'public',
    }))).chat
    const announced = await t.sendText(alice.token, channel.id, 'Welcome to the channel')
    expect((await t.api(bob.token, `/api/chats/${channel.id}/messages`)).status).toBe(404)
    const found = await json(t.api(bob.token, '/api/discover?q=fchat'))
    expect(found.items[0]).toMatchObject({ id: channel.id, kind: 'channel', memberCount: 1, joined: false, avatarUrl: null })
    expect((await t.api(bob.token, `/api/chats/${channel.id}/join`, 'POST')).status).toBe(200)
    expect((await t.api(bob.token, `/api/chats/${channel.id}/messages`, 'POST', { body: 'Let me post' })).status).toBe(403)
    expect((await t.api(bob.token, `/api/messages/${announced.id}/reactions`, 'POST', { emoji: '🔥' })).status).toBe(200)
    expect((await t.api(alice.token, `/api/chats/${channel.id}/members/${bob.user.id}`, 'PATCH', { role: 'admin' })).status).toBe(400)
    expect((await t.api(bob.token, `/api/chats/${channel.id}/leave`, 'POST')).status).toBe(200)

    // Delete chat: owner only; removed users do not see the chat.
    expect((await t.api(bob.token, `/api/chats/${group.id}`, 'DELETE')).status).toBe(403)
    expect((await t.api(carol.token, `/api/chats/${group.id}`, 'DELETE')).status).toBe(404)
    expect((await t.api(alice.token, `/api/chats/${group.id}`, 'DELETE')).status).toBe(200)
    expect((await t.api(alice.token, `/api/chats/${group.id}/messages`)).status).toBe(404)
    expect((await json(t.api(alice.token, '/api/discover?q=study club'))).items).toHaveLength(0)
  })

  test('Saved Messages is a private chat with yourself for text and media', async () => {
    const alice = await t.member('alice@example.com', 'Alice')
    const bob = await t.member('bob@example.com', 'Bob')
    const savedId = await t.chatIdFor(alice.user.id, 'saved')
    const saved = (await t.chatList(alice.token)).find((c) => c.id === savedId)!
    expect(saved).toMatchObject({ kind: 'saved', name: 'Saved Messages', memberCount: 1, unreadCount: 0 })
    expect(saved.peer).toBeNull()

    const note = await t.sendText(alice.token, savedId, 'Remember this')
    expect(note.senderId).toBe(alice.user.id)
    expect((await t.chatList(alice.token)).find((c) => c.id === savedId)!.lastMessage).toBe('Remember this')
    expect((await t.chatList(alice.token)).find((c) => c.id === savedId)!.unreadCount).toBe(0)
    const voice = await t.sendMedia(alice.token, savedId, 'voice', { body: 'my note' })
    expect(voice.message).toMatchObject({ kind: 'voice', body: 'my note' })

    expect((await t.api(bob.token, `/api/chats/${savedId}/messages`)).status).toBe(404)
    expect((await t.api(bob.token, `/api/chats/${savedId}/messages`, 'POST', { body: 'intrude' })).status).toBe(404)
    expect((await json(t.api(bob.token, '/api/discover?q=saved'))).items).toHaveLength(0)
    expect((await t.api(alice.token, `/api/messages/${note.id}/pin`, 'POST')).status).toBe(200)
    expect((await t.api(alice.token, `/api/chats/${savedId}/leave`, 'POST')).status).toBe(400)
    // Forwarding into Saved Messages keeps a copy.
    const group = (await json(t.api(alice.token, '/api/chats', 'POST', {
      kind: 'group', name: 'Source', visibility: 'private',
    }))).chat
    const source = await t.sendMedia(alice.token, group.id, 'photo')
    const forwarded = await t.api(alice.token, `/api/messages/${source.message.id}/forward`, 'POST', {
      toChatIds: [savedId],
    })
    expectStatus(forwarded, 201)
    expect((await json(forwarded)).messages[0]).toMatchObject({ kind: 'photo', forwardedFromId: source.message.id })
    const media = (await json(t.api(alice.token, `/api/chats/${savedId}/messages?limit=5`))).messages.at(-1).media
    expect(media.kind).toBe('photo')
    expect(media.url).toContain('/api/media/file')
  })
})

describe('media messages', () => {
  test('all media kinds upload, send, download, expire, delete, and forward', async () => {
    const alice = await t.member('alice@example.com', 'Alice')
    const bob = await t.member('bob@example.com', 'Bob')
    const carol = await t.member('carol@example.com', 'Carol')
    const directId = (await json(t.api(alice.token, '/api/chats/direct', 'POST', { userId: bob.user.id }))).chat.id

    // Every kind: live-recorded voice/video note, and uploaded files (video, audio, document).
    const kinds = ['photo', 'voice', 'video_note', 'video', 'audio', 'document'] as const
    for (const kind of kinds) {
      const sent = await t.sendMedia(alice.token, directId, kind, {
        body: kind === 'document' ? 'invoice.pdf' : '',
        upload: { fileName: kind === 'document' ? 'invoice.pdf' : undefined },
      })
      const message = sent.message as Json
      expect(message.kind).toBe(kind)
      expect(message.media).toMatchObject({ kind, expired: false })
      expect(typeof message.media.url).toBe('string')
      expect(message.media.expiresAt).toBeGreaterThan(Date.now())
      expect(message.body).toBe(kind === 'document' ? 'invoice.pdf' : '')
      // The signed download link returns the same bytes.
      const download = await t.request(message.media.url)
      expect(download.status).toBe(200)
      expect(new Uint8Array(await download.arrayBuffer())).toEqual(
        new Uint8Array([1, 2, 3, 4, ...new Array(12).fill(7)]),
      )
    }

    // A document can also be an audio or video file, but it stays a document.
    const videoAsDocument = await t.sendMedia(alice.token, directId, 'document', {
      upload: { mimeType: 'video/mp4', fileName: 'clip.mp4' },
    })
    expect((videoAsDocument.message as Json).kind).toBe('document')
    expect((videoAsDocument.message as Json).media.mimeType).toBe('video/mp4')

    // Broken upload links and wrong sizes are refused.
    const tampered = await t.uploadRaw(alice.token, 'photo', { tamperUrl: true })
    expect(tampered.put!.status).toBe(403)
    const wrongSize = await t.uploadRaw(alice.token, 'photo', {
      bytes: new Uint8Array([1, 2, 3, 4]),
      sizeBytes: 100,
    })
    expect(wrongSize.put!.status).toBe(400)

    // Upload validation by kind.
    const badInits: [string, Json][] = [
      ['photo', { kind: 'photo', mimeType: 'application/pdf', sizeBytes: 10 }],
      ['photo-too-big', { kind: 'photo', mimeType: 'image/jpeg', sizeBytes: 11 * 1024 * 1024 }],
      ['voice-bad-mime', { kind: 'voice', mimeType: 'image/png', sizeBytes: 10, durationMs: 1000 }],
      ['voice-too-long', { kind: 'voice', mimeType: 'audio/ogg', sizeBytes: 10, durationMs: 6 * 60_000 }],
      ['voice-no-duration', { kind: 'voice', mimeType: 'audio/ogg', sizeBytes: 10 }],
      ['video-note-long', { kind: 'video_note', mimeType: 'video/mp4', sizeBytes: 10, durationMs: 61_000 }],
      ['video-long', { kind: 'video', mimeType: 'video/mp4', sizeBytes: 10, durationMs: 4 * 60_000 }],
      ['document-too-big', { kind: 'document', mimeType: 'application/pdf', sizeBytes: 26 * 1024 * 1024 }],
      ['avatar-bad', { kind: 'avatar', mimeType: 'video/mp4', sizeBytes: 10 }],
      ['bad-kind', { kind: 'gif', mimeType: 'image/gif', sizeBytes: 10 }],
      ['bad-mime', { kind: 'photo', mimeType: 'not a mime', sizeBytes: 10 }],
      ['bad-size', { kind: 'photo', mimeType: 'image/jpeg', sizeBytes: -1 }],
      ['extra-key', { kind: 'photo', mimeType: 'image/jpeg', sizeBytes: 10, admin: true }],
    ]
    for (const [, payload] of badInits) {
      expect((await t.api(alice.token, '/api/media', 'POST', payload)).status).toBe(400)
    }
    // MediaRecorder mime types carry codecs; they are accepted.
    const withCodecs = await t.uploadRaw(alice.token, 'voice', {
      mimeType: 'audio/ogg;codecs=opus',
    })
    expect(withCodecs.initResponse.status).toBe(201)
    expect(withCodecs.mediaId).toBeTruthy()

    t.clearPushed()
    // Text with media is refused; a media message needs an uploaded file of the right kind.
    expect((await t.send(alice.token, directId, { body: 'hi', kind: 'text', mediaId: withCodecs.mediaId })).status).toBe(400)
    expect((await t.send(alice.token, directId, { kind: 'photo' })).status).toBe(400)
    expect((await t.send(alice.token, directId, { kind: 'photo', mediaId: 'missing' })).status).toBe(404)
    expect((await t.send(alice.token, directId, { kind: 'document', mediaId: withCodecs.mediaId })).status).toBe(400)
    const notUploaded = await t.uploadRaw(alice.token, 'photo')
    expect((await t.send(alice.token, directId, { kind: 'photo', mediaId: notUploaded.mediaId })).status).toBe(201)

    // Someone else's upload cannot be attached.
    const bobUpload = await t.upload(bob.token, 'photo')
    expect((await t.send(alice.token, directId, { kind: 'photo', mediaId: bobUpload })).status).toBe(404)

    // A pending upload never attached is refused after upload is missing.
    const pending = await t.uploadRaw(alice.token, 'photo')
    const pendingRaw = await t.db.one<{ storage_key: string }>(
      'SELECT storage_key FROM media WHERE id = $1',
      [pending.mediaId],
    )
    await t.storage.delete(pendingRaw!.storage_key)
    expect((await t.send(alice.token, directId, { kind: 'photo', mediaId: pending.mediaId })).status).toBe(400)

    // Media access: members get a link, strangers get 404.
    const photo = await t.sendMedia(alice.token, directId, 'photo')
    const photoId = photo.mediaId
    expect((await t.api(bob.token, `/api/media/${photoId}/url`)).status).toBe(200)
    const stranger = await t.api(carol.token, `/api/media/${photoId}/url`)
    expect(stranger.status).toBe(404)
    expect((await t.request(`/api/media/file?key=x&expires=1&sig=bad`)).status).toBe(403)

    // Forward: both copies share the media. Deleting one keeps the file; deleting both removes it.
    const group = (await json(t.api(alice.token, '/api/chats', 'POST', {
      kind: 'group', name: 'Keep', visibility: 'private',
    }))).chat
    const original = await t.sendMedia(alice.token, directId, 'voice')
    const forwarded = await json(t.api(alice.token, `/api/messages/${original.message.id}/forward`, 'POST', {
      toChatIds: [group.id],
    }))
    expect(forwarded.messages[0]).toMatchObject({
      kind: 'voice',
      forwardedFromId: original.message.id,
      media: { id: original.mediaId, expired: false },
    })
    await t.db.run('UPDATE messages SET deleted_at = NULL WHERE id = $1', [original.message.id])
    expect((await t.api(alice.token, `/api/messages/${original.message.id}`, 'DELETE')).status).toBe(200)
    // Original is deleted, but the forwarded copy still has a working file.
    expect((await t.storage.head(`u/${alice.user.id}/${original.mediaId}.ogg`))).not.toBeNull()
    const viaCopy = await json(t.api(alice.token, `/api/chats/${group.id}/messages?limit=5`))
    const copied = viaCopy.messages.find((m: Json) => m.kind === 'voice' && m.media.id === original.mediaId)
    expect((await t.request(copied.media.url)).status).toBe(200)
    // Deleting the last copy deletes the stored object.
    expect((await t.api(alice.token, `/api/messages/${forwarded.messages[0].id}`, 'DELETE')).status).toBe(200)
    expect(await t.storage.head(`u/${alice.user.id}/${original.mediaId}.ogg`)).toBeNull()
    expect((await t.api(alice.token, `/api/media/${original.mediaId}/url`)).status).toBe(410)

    // Deleting a message deletes its file at once.
    const toDelete = await t.sendMedia(bob.token, directId, 'photo')
    const key = (await t.db.one<{ storage_key: string }>(
      'SELECT storage_key FROM media WHERE id = $1',
      [toDelete.mediaId],
    ))!.storage_key
    expect(await t.storage.head(key)).not.toBeNull()
    expect((await t.api(bob.token, `/api/messages/${toDelete.message.id}`, 'DELETE')).status).toBe(200)
    expect(await t.storage.head(key)).toBeNull()

    // Expiry: the cleanup job deletes the file and the message shows it as expired.
    const expiring = await t.sendMedia(alice.token, directId, 'video', { body: 'old video' })
    const soon = Date.now() - 1000
    await t.db.run('UPDATE media SET expires_at = $1 WHERE id = $2', [soon, expiring.mediaId])
    expect(await cleanupMedia(t.core, Date.now())).toBeGreaterThanOrEqual(1)
    expect(
      (await t.db.one<{ status: string }>('SELECT status FROM media WHERE id = $1', [expiring.mediaId]))!.status,
    ).toBe('deleted')
    const afterExpiry = await json(t.api(alice.token, `/api/chats/${directId}/messages?limit=100`))
    const expiredMessage = afterExpiry.messages.find((m: Json) => m.id === expiring.message.id)
    expect(expiredMessage.media).toMatchObject({ id: expiring.mediaId, url: null, expired: true })
    expect(expiredMessage.body).toBe('old video')
    expect((await t.api(alice.token, `/api/media/${expiring.mediaId}/url`)).status).toBe(410)
    expect((await t.send(alice.token, directId, { kind: 'video', mediaId: expiring.mediaId })).status).toBe(400)
    expect((await t.api(alice.token, `/api/messages/${expiring.message.id}/forward`, 'POST', { toChatIds: [group.id] })).status).toBe(400)
    // Expired media can still be deleted, and the expired placeholder stays in history.
    expect((await t.api(alice.token, `/api/messages/${expiring.message.id}`, 'DELETE')).status).toBe(200)

    // Forwarding checks.
    expect((await t.api(carol.token, `/api/messages/${photo.message.id}/forward`, 'POST', { toChatIds: [group.id] })).status).toBe(404)
    expect((await t.api(alice.token, `/api/messages/${photo.message.id}/forward`, 'POST', { toChatIds: [] })).status).toBe(400)
    const fchatId = await t.chatIdFor(alice.user.id)
    expect((await t.api(alice.token, `/api/messages/${photo.message.id}/forward`, 'POST', { toChatIds: [fchatId] })).status).toBe(403)

    // Abandoned pending uploads are cleaned up after one hour.
    const abandoned = await t.uploadRaw(alice.token, 'photo')
    await t.db.run('UPDATE media SET created_at = created_at - 7200000 WHERE id = $1', [abandoned.mediaId])
    await cleanupMedia(t.core, Date.now())
    expect((await t.db.one<{ status: string }>('SELECT status FROM media WHERE id = $1', [abandoned.mediaId]))!.status).toBe('deleted')

    // Avatars: no expiry, replace and remove clean up old files.
    const avatarId = await t.upload(alice.token, 'avatar')
    const avatarSet = await t.api(alice.token, '/api/auth/avatar', 'POST', { mediaId: avatarId })
    expectStatus(avatarSet, 200)
    expect((await json(avatarSet)).user.avatarUrl).toContain('/api/media/file')
    expect((await json(t.api(alice.token, '/api/auth/me'))).user.avatarUrl).toContain('/api/media/file')
    const avatarRow = await t.db.one<{ expires_at: number | null; storage_key: string }>(
      'SELECT expires_at, storage_key FROM media WHERE id = $1',
      [avatarId],
    )
    expect(avatarRow!.expires_at).toBeNull()
    const secondAvatar = await t.upload(alice.token, 'avatar')
    expect((await t.api(alice.token, '/api/auth/avatar', 'POST', { mediaId: secondAvatar })).status).toBe(200)
    expect(await t.storage.head(avatarRow!.storage_key)).toBeNull()
    expect((await t.api(alice.token, '/api/auth/avatar', 'DELETE')).status).toBe(200)
    expect((await json(t.api(alice.token, '/api/auth/me'))).user.avatarUrl).toBeNull()
    expect((await t.db.one<{ status: string }>('SELECT status FROM media WHERE id = $1', [secondAvatar]))!.status).toBe('deleted')
    // A chat avatar is only allowed for the chat's owner.
    expect((await t.api(bob.token, `/api/chats/${group.id}`, 'PATCH', { avatarMediaId: avatarId })).status).toBe(404)
  })
})

describe('storage rules and account deletion', () => {
  test('quota and daily upload limit protect storage', { timeout: 30_000 }, async () => {
    const quotaCtx = await createTestContext({
      userMediaQuotaBytes: 20,
      userDailyUploadBytes: 10_000,
    })
    const q = await quotaCtx.member('q@example.com', 'Quota')
    expectStatus((await quotaCtx.uploadRaw(q.token, 'photo', { sizeBytes: 16, bytes: new Uint8Array([1, 2, 3, 4]) })).initResponse, 201)
    const over = await quotaCtx.api(q.token, '/api/media', 'POST', {
      kind: 'photo', mimeType: 'image/jpeg', sizeBytes: 16,
    })
    expect(over.status).toBe(403)
    expect((await over.json()) as Json).toMatchObject({ code: 'quota_exceeded' })

    const dailyCtx = await createTestContext({
      userMediaQuotaBytes: 10_000,
      userDailyUploadBytes: 20,
    })
    const d = await dailyCtx.member('d@example.com', 'Daily')
    expectStatus((await dailyCtx.uploadRaw(d.token, 'photo', { sizeBytes: 16, bytes: new Uint8Array([1, 2, 3, 4]) })).initResponse, 201)
    const tooMuch = await dailyCtx.api(d.token, '/api/media', 'POST', {
      kind: 'photo', mimeType: 'image/jpeg', sizeBytes: 16,
    })
    expect(tooMuch.status).toBe(429)
    expect((await tooMuch.json()) as Json).toMatchObject({ code: 'upload_limit' })
  })

  test('deleting an account removes the user, sessions, chats, messages and media files', async () => {
    const alice = await t.member('alice@example.com', 'Alice')
    const bob = await t.member('bob@example.com', 'Bob')
    const direct = (await json(t.api(alice.token, '/api/chats/direct', 'POST', { userId: bob.user.id }))).chat
    const photo = await t.sendMedia(alice.token, direct.id, 'photo')
    const bobMsg = await t.sendText(bob.token, direct.id, 'I stay?')
    const avatarId = await t.upload(alice.token, 'avatar')
    expect((await t.api(alice.token, '/api/auth/avatar', 'POST', { mediaId: avatarId })).status).toBe(200)
    const photoKey = (await t.db.one<{ storage_key: string }>('SELECT storage_key FROM media WHERE id = $1', [photo.mediaId]))!.storage_key

    expect((await t.api(alice.token, '/api/auth/account', 'DELETE', {})).status).toBe(403)
    expect((await t.api(alice.token, '/api/auth/account', 'DELETE', { password: 'wrong-password' })).status).toBe(403)
    expect((await t.api(alice.token, '/api/auth/account', 'DELETE', { password: 'long-enough' })).status).toBe(200)

    expect((await t.api(alice.token, '/api/auth/me')).status).toBe(401)
    expect(await t.db.one('SELECT id FROM users WHERE id = $1', [alice.user.id])).toBeNull()
    expect(await t.db.one('SELECT id FROM chats WHERE id = $1', [direct.id])).toBeNull()
    expect(await t.db.one('SELECT id FROM messages WHERE id = $1', [bobMsg.id])).toBeNull()
    expect(await t.storage.head(photoKey)).toBeNull()
    const mediaRows = await t.db.query<{ id: string }>('SELECT id FROM media WHERE owner_id = $1', [alice.user.id])
    expect(mediaRows).toHaveLength(0)
    // Bob still has his account.
    expect((await t.api(bob.token, '/api/auth/me')).status).toBe(200)
    // Without a password the account can be deleted without a body.
    const lonely = await t.signup('lonely@example.com', 'Lonely')
    expect((await t.api(lonely.token, '/api/auth/account', 'DELETE')).status).toBe(200)
  })

  test('rate limiter blocks after the limit and resets after the window', () => {
    const limiter = new RateLimiter()
    expect(limiter.hit('k', 2, 1000, 1000)).toBeNull()
    expect(limiter.hit('k', 2, 1000, 1100)).toBeNull()
    expect(limiter.hit('k', 2, 1000, 1200)).toBeGreaterThan(0)
    expect(limiter.hit('k', 2, 1000, 2100)).toBeNull()
  })

  test('Postgres adapter is exported for production', () => {
    expect(typeof createPgDb).toBe('function')
  })
})
