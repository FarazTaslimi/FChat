import { getChatMessages, getMembership, getMessageRow, searchChatsAndMessages } from '../chats'
import type { FeatureContext } from '../feature-context'
import type { Core } from '../media'
import { getMediaRow, isMediaGone } from '../media'
import {
  cleanText,
  isId,
  onlyKeys,
  parseBody,
  readInt,
} from '../http'

class AiError extends Error {
  constructor(
    message: string,
    public status: number,
    public code?: string,
  ) {
    super(message)
  }
}

async function aiChat(
  core: Core,
  messages: { role: 'system' | 'user' | 'assistant'; content: string }[],
  options: { temperature?: number; maxTokens?: number } = {},
): Promise<string> {
  const { aiBaseUrl, aiApiKey, aiModel } = core.config
  if (!aiBaseUrl || !aiApiKey || !aiModel)
    throw new AiError(
      'AI features are not set up yet. Add AI_API_BASE, AI_API_KEY and AI_MODEL on the server.',
      503,
      'ai_unavailable',
    )
  let response: Response
  try {
    response = await fetch(`${aiBaseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${aiApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: aiModel,
        messages,
        temperature: options.temperature ?? 0.3,
        max_tokens: options.maxTokens ?? 800,
      }),
      signal: AbortSignal.timeout(45_000),
    })
  } catch {
    throw new AiError('The AI service is not reachable. Try again.', 502, 'ai_failed')
  }
  if (!response.ok)
    throw new AiError('The AI service refused the request.', 502, 'ai_failed')
  const data = (await response.json().catch(() => null)) as {
    choices?: { message?: { content?: string } }[]
  } | null
  const text = data?.choices?.[0]?.message?.content?.trim()
  if (!text) throw new AiError('The AI service sent an empty answer.', 502, 'ai_failed')
  return text
}

function aiErrorResponse(c: { json: (body: unknown, status: number) => Response }, error: unknown): Response {
  if (error instanceof AiError)
    return c.json({ error: error.message, ...(error.code ? { code: error.code } : {}) }, error.status)
  throw error
}

function transcriptLines(
  messages: {
    senderName: string
    body: string
    kind: string
  }[],
): string {
  return messages
    .filter((message) => message.body)
    .map((message) => `${message.senderName}: ${message.body}`)
    .join('\n')
}

export function registerAiFeatures(ctx: FeatureContext): void {
  const { app, core } = ctx
  const { db } = core

  function aiLimited(c: Parameters<typeof ctx.limited>[0], key: string): Response | null {
    return ctx.limited(c, `ai:${key}`, 30, 60_000)
  }

  /* ------------------------------------------------ Summaries */
  app.post('/api/ai/summarize', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const blocked = aiLimited(c, session.user.id)
    if (blocked) return blocked
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['chatId', 'limit', 'topicId']))
      return c.json({ error: 'Send a chat.' }, 400)
    if (!isId(body.chatId)) return c.json({ error: 'Send a chat.' }, 400)
    const limit = body.limit === undefined ? 100 : readInt(body.limit, 1, 500)
    if (limit === null) return c.json({ error: 'Send a limit between 1 and 500.' }, 400)
    let topicId: string | undefined
    if (body.topicId !== undefined && body.topicId !== null) {
      if (!isId(body.topicId)) return c.json({ error: 'Send a valid topic.' }, 400)
      topicId = body.topicId
    }
    const page = await getChatMessages(core, session.user.id, body.chatId, { limit, topicId })
    if (!page) return c.json({ error: 'Chat not found.' }, 404)
    const lines = transcriptLines(page.messages)
    if (!lines) return c.json({ error: 'There are no messages to summarize.' }, 400)
    try {
      const summary = await aiChat(core, [
        {
          role: 'system',
          content:
            'You summarize chat conversations. Write a short, clear summary in the language of the chat. Use bullet points for the main topics and decisions. Do not add facts that are not in the messages.',
        },
        { role: 'user', content: `Chat name: ${page.chat.name}\n\nMessages:\n${lines.slice(0, 60_000)}` },
      ])
      return c.json({ summary, messageCount: page.messages.length, chatId: body.chatId })
    } catch (error) {
      return aiErrorResponse(c, error)
    }
  })

  /* ------------------------------------------------ Translation */
  app.post('/api/ai/translate', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const blocked = aiLimited(c, session.user.id)
    if (blocked) return blocked
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['targetLang', 'text', 'messageId', 'chatId', 'limit']))
      return c.json({ error: 'Send a target language and text.' }, 400)
    if (typeof body.targetLang !== 'string')
      return c.json({ error: 'Send a target language.' }, 400)
    const targetLang = cleanText(body.targetLang, 2, 20)
    if (!targetLang || !/^[A-Za-z-]+$/.test(targetLang))
      return c.json({ error: 'Send a valid target language code.' }, 400)
    const translate = async (text: string) =>
      aiChat(core, [
        {
          role: 'system',
          content: `Translate the user text to ${targetLang}. Answer with the translation only. Keep names, links and formatting.`,
        },
        { role: 'user', content: text },
      ])
    try {
      if (typeof body.text === 'string') {
        const text = cleanText(body.text, 1, 5000)
        if (!text) return c.json({ error: 'Send text to translate.' }, 400)
        return c.json({ translation: await translate(text), targetLang })
      }
      if (isId(body.messageId)) {
        const row = await getMessageRow(db, body.messageId)
        if (!row || row.deleted_at !== null || !row.body)
          return c.json({ error: 'Message not found.' }, 404)
        const membership = await getMembership(db, row.chat_id, session.user.id)
        if (!membership) return c.json({ error: 'Message not found.' }, 404)
        return c.json({
          messageId: row.id,
          translation: await translate(row.body),
          targetLang,
        })
      }
      if (isId(body.chatId)) {
        const limit = body.limit === undefined ? 10 : readInt(body.limit, 1, 20)
        if (limit === null) return c.json({ error: 'Send a limit between 1 and 20.' }, 400)
        const page = await getChatMessages(core, session.user.id, body.chatId, { limit })
        if (!page) return c.json({ error: 'Chat not found.' }, 404)
        const items = []
        for (const message of page.messages) {
          if (!message.body) continue
          items.push({
            messageId: message.id,
            text: await translate(message.body),
          })
        }
        return c.json({ chatId: body.chatId, targetLang, items })
      }
      return c.json({ error: 'Send text, messageId or chatId.' }, 400)
    } catch (error) {
      return aiErrorResponse(c, error)
    }
  })

  /* ------------------------------------------------ Transcription */
  app.post('/api/ai/transcribe', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const blocked = aiLimited(c, session.user.id)
    if (blocked) return blocked
    const { aiBaseUrl, aiApiKey, aiModel } = core.config
    if (!aiBaseUrl || !aiApiKey || !aiModel)
      return c.json(
        {
          error: 'AI features are not set up yet. Add AI_API_BASE, AI_API_KEY and AI_MODEL on the server.',
          code: 'ai_unavailable',
        },
        503,
      )
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['mediaId', 'lang']) || !isId(body.mediaId))
      return c.json({ error: 'Send a media id.' }, 400)
    const media = await getMediaRow(db, body.mediaId)
    if (!media || isMediaGone(media, Date.now()))
      return c.json({ error: 'File not found.' }, 404)
    if (media.owner_id !== session.user.id) {
      const access = await db.one<{ found: number }>(
        `SELECT 1 AS found FROM messages m
         JOIN chat_members cm ON cm.chat_id = m.chat_id AND cm.user_id = $2
         WHERE m.media_id = $1 AND m.deleted_at IS NULL LIMIT 1`,
        [media.id, session.user.id],
      )
      if (!access) return c.json({ error: 'File not found.' }, 404)
    }
    if (!['voice', 'video_note', 'audio', 'video'].includes(media.kind))
      return c.json({ error: 'This file cannot be transcribed.' }, 400)
    const cached = await db.one<{ text: string; lang: string | null }>(
      'SELECT text, lang FROM media_transcripts WHERE media_id = $1',
      [media.id],
    )
    if (cached) return c.json({ mediaId: media.id, text: cached.text, lang: cached.lang })
    const bytes = await core.storage.download?.(media.storage_key)
    if (!bytes)
      return c.json({ error: 'The file is not available on the server.' }, 502)
    const form = new FormData()
    form.append('file', new Blob([new Uint8Array(bytes)], { type: media.mime_type }), media.file_name || 'audio')
    form.append('model', aiModel)
    if (typeof body.lang === 'string' && /^[A-Za-z-]{2,10}$/.test(body.lang))
      form.append('language', body.lang)
    let response: Response
    try {
      response = await fetch(`${aiBaseUrl}/audio/transcriptions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${aiApiKey}` },
        body: form,
        signal: AbortSignal.timeout(60_000),
      })
    } catch {
      return c.json({ error: 'The AI service is not reachable. Try again.', code: 'ai_failed' }, 502)
    }
    if (!response.ok)
      return c.json({ error: 'The AI service refused the transcription.', code: 'ai_failed' }, 502)
    const data = (await response.json().catch(() => null)) as { text?: string } | null
    const text = data?.text?.trim()
    if (!text) return c.json({ error: 'The transcription is empty.', code: 'ai_failed' }, 502)
    const lang = typeof body.lang === 'string' ? body.lang : null
    await db.run(
      `INSERT INTO media_transcripts (media_id, text, lang, created_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (media_id) DO UPDATE SET text = EXCLUDED.text, lang = EXCLUDED.lang`,
      [media.id, text, lang, Date.now()],
    )
    return c.json({ mediaId: media.id, text, lang })
  })

  app.get('/api/media/:id/transcript', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const media = await getMediaRow(db, c.req.param('id'))
    if (!media) return c.json({ error: 'File not found.' }, 404)
    if (media.owner_id !== session.user.id) {
      const access = await db.one<{ found: number }>(
        `SELECT 1 AS found FROM messages m
         JOIN chat_members cm ON cm.chat_id = m.chat_id AND cm.user_id = $2
         WHERE m.media_id = $1 AND m.deleted_at IS NULL LIMIT 1`,
        [media.id, session.user.id],
      )
      if (!access) return c.json({ error: 'File not found.' }, 404)
    }
    const row = await db.one<{ text: string; lang: string | null; created_at: number }>(
      'SELECT text, lang, created_at FROM media_transcripts WHERE media_id = $1',
      [media.id],
    )
    if (!row) return c.json({ error: 'No transcript yet.' }, 404)
    return c.json({ mediaId: media.id, text: row.text, lang: row.lang, createdAt: row.created_at })
  })

  /* ------------------------------------------------ Smart replies / writing */
  app.post('/api/ai/smart-replies', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const blocked = aiLimited(c, session.user.id)
    if (blocked) return blocked
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['chatId', 'count']))
      return c.json({ error: 'Send a chat.' }, 400)
    if (!isId(body.chatId)) return c.json({ error: 'Send a chat.' }, 400)
    const count = body.count === undefined ? 3 : readInt(body.count, 1, 5)
    if (count === null) return c.json({ error: 'Send a count between 1 and 5.' }, 400)
    const page = await getChatMessages(core, session.user.id, body.chatId, { limit: 20 })
    if (!page) return c.json({ error: 'Chat not found.' }, 404)
    const lines = transcriptLines(page.messages)
    if (!lines) return c.json({ error: 'There are no messages to answer.' }, 400)
    try {
      const raw = await aiChat(core, [
        {
          role: 'system',
          content: `Write ${count} short, natural replies to the last message in this chat. Use the language of the chat. Answer as a JSON array of strings only.`,
        },
        { role: 'user', content: lines.slice(0, 20_000) },
      ])
      let replies: string[] = []
      try {
        const parsed = JSON.parse(raw.replace(/^```(?:json)?\s*|\s*```$/g, ''))
        if (Array.isArray(parsed))
          replies = parsed.filter((item): item is string => typeof item === 'string').slice(0, count)
      } catch {
        replies = raw
          .split('\n')
          .map((line) => line.replace(/^\s*(?:\d+[.)]|[-*])\s*/, '').replace(/^"|"$/g, '').trim())
          .filter(Boolean)
          .slice(0, count)
      }
      return c.json({ replies })
    } catch (error) {
      return aiErrorResponse(c, error)
    }
  })

  app.post('/api/ai/rewrite', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const blocked = aiLimited(c, session.user.id)
    if (blocked) return blocked
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['text', 'tone']))
      return c.json({ error: 'Send text.' }, 400)
    const text = cleanText(body.text, 1, 5000)
    if (!text) return c.json({ error: 'Send text to rewrite.' }, 400)
    const tone =
      typeof body.tone === 'string' && /^[a-zA-Z ]{1,30}$/.test(body.tone)
        ? body.tone
        : 'clear and natural'
    try {
      const result = await aiChat(core, [
        {
          role: 'system',
          content: `Rewrite the user text in a ${tone} tone. Keep the meaning. Answer with the rewritten text only.`,
        },
        { role: 'user', content: text },
      ])
      return c.json({ text: result })
    } catch (error) {
      return aiErrorResponse(c, error)
    }
  })

  app.post('/api/ai/correct', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const blocked = aiLimited(c, session.user.id)
    if (blocked) return blocked
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['text']))
      return c.json({ error: 'Send text.' }, 400)
    const text = cleanText(body.text, 1, 5000)
    if (!text) return c.json({ error: 'Send text to correct.' }, 400)
    try {
      const result = await aiChat(core, [
        {
          role: 'system',
          content:
            'Fix spelling, grammar and punctuation in the user text. Keep the language, meaning and tone. Answer with the corrected text only.',
        },
        { role: 'user', content: text },
      ])
      return c.json({ text: result })
    } catch (error) {
      return aiErrorResponse(c, error)
    }
  })

  /* ------------------------------------------------ Natural language search */
  app.post('/api/ai/search', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const blocked = aiLimited(c, session.user.id)
    if (blocked) return blocked
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['q']))
      return c.json({ error: 'Send a search question.' }, 400)
    const q = cleanText(body.q, 1, 300)
    if (!q) return c.json({ error: 'Send a search question.' }, 400)
    let keywords = q
    try {
      keywords = await aiChat(core, [
        {
          role: 'system',
          content:
            'Turn the user question into short search keywords for a chat search. Answer with keywords only, separated by spaces.',
        },
        { role: 'user', content: q },
      ])
    } catch {
      // Without AI, search with the question text as typed.
    }
    keywords = keywords.replace(/["\n]/g, ' ').trim().slice(0, 100) || q
    const results = await searchChatsAndMessages(core, session.user, keywords)
    return c.json({ query: q, keywords, ...results })
  })

  /* ------------------------------------------------ Chat assistant */
  app.post('/api/ai/assistant', async (c) => {
    const session = await ctx.account(c, true)
    if (session instanceof Response) return session
    const blocked = aiLimited(c, session.user.id)
    if (blocked) return blocked
    const body = parseBody(await c.req.json().catch(() => null))
    if (!body || !onlyKeys(body, ['chatId', 'prompt', 'limit']))
      return c.json({ error: 'Send a question.' }, 400)
    const prompt = cleanText(body.prompt, 1, 2000)
    if (!prompt) return c.json({ error: 'Send a question.' }, 400)
    let context = ''
    if (body.chatId !== undefined && body.chatId !== null) {
      if (!isId(body.chatId)) return c.json({ error: 'Send a valid chat.' }, 400)
      const limit = body.limit === undefined ? 50 : readInt(body.limit, 1, 200)
      if (limit === null) return c.json({ error: 'Send a limit between 1 and 200.' }, 400)
      const page = await getChatMessages(core, session.user.id, body.chatId, { limit })
      if (!page) return c.json({ error: 'Chat not found.' }, 404)
      context = transcriptLines(page.messages).slice(0, 40_000)
    }
    try {
      const answer = await aiChat(core, [
        {
          role: 'system',
          content:
            'You are an optional assistant inside a chat app. Answer the user question. If chat messages are given, use them as the only source about the chat. If the answer is not in the messages, say so.',
        },
        {
          role: 'user',
          content: context ? `Chat messages:\n${context}\n\nQuestion: ${prompt}` : prompt,
        },
      ])
      return c.json({ answer })
    } catch (error) {
      return aiErrorResponse(c, error)
    }
  })
}
