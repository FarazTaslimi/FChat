import type { Config } from './config'

/**
 * Sends a verification code. Returns 'sent' when an email was accepted for
 * delivery, or 'logged' when no email provider is configured (local development).
 */
export type Mailer = (
  config: Config,
  to: string,
  code: string,
  purpose: 'signup' | 'login' | 'reset',
) => Promise<'sent' | 'logged'>

export const sendVerificationEmail: Mailer = async (
  config,
  to,
  code,
  purpose,
) => {
  if (!config.samvaApiKey || !config.samvaFrom) {
    console.log(`[email] Verification code for ${to}: ${code}`)
    return 'logged'
  }
  const subject =
    purpose === 'reset'
      ? 'Your FChat password reset code'
      : 'Your FChat verification code'
  const text =
    purpose === 'reset'
      ? `Your FChat password reset code is ${code}. It expires in 10 minutes. If you did not ask for a reset, ignore this email.`
      : `Your FChat verification code is ${code}. It expires in 10 minutes.`
  const response = await fetch('https://api.samva.dev/v1/messages', {
    method: 'POST',
    headers: {
      'X-API-Key': config.samvaApiKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      channel: 'email',
      from: { email: config.samvaFrom, name: 'FChat' },
      to: [{ email: to }],
      email: { subject, text },
    }),
  })
  if (!response.ok) {
    console.error(
      `[email] Samva refused the send: ${response.status} ${await response.text().catch(() => '')}`.trim(),
    )
    throw new Error('Email delivery failed')
  }
  return 'sent'
}
