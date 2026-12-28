/** Small shared helpers for the feature route modules. */

export const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/

export function parseBody(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

/** True when the object has no keys outside the allowed list. */
export function onlyKeys(body: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(body).every((key) => keys.includes(key))
}

/** Trimmed text without control characters. Empty text is rejected when min is 1. */
export function cleanText(
  value: unknown,
  min = 0,
  max = 2000,
): string | null {
  if (typeof value !== 'string') return null
  const text = value.replace(/\r\n/g, '\n').trim()
  if (text.length < min || text.length > max) return null
  if (CONTROL_CHARS.test(text)) return null
  return text
}

/** Like cleanText but empty strings become null. */
export function cleanOptionalText(
  value: unknown,
  max = 2000,
): string | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  if (text.length > max) return undefined
  if (CONTROL_CHARS.test(text)) return undefined
  return text || null
}

export function isId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 100 &&
    !/\s/.test(value) &&
    !CONTROL_CHARS.test(value)
  )
}

export function readIdList(
  value: unknown,
  max = 200,
): string[] | null {
  if (!Array.isArray(value) || value.length > max) return null
  const ids: string[] = []
  for (const item of value) {
    if (!isId(item)) return null
    if (!ids.includes(item)) ids.push(item)
  }
  return ids
}

export function readInt(value: unknown, min: number, max: number): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  const n = Math.floor(value)
  if (n < min || n > max) return null
  return n
}

export function readBool(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null
}

export function readTimestamp(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  if (value <= 0 || value > 8.64e15) return null
  return Math.floor(value)
}

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

/** Random invite or share code (not a secret token, but hard to guess). */
export function randomCode(length = 10): string {
  const bytes = new Uint8Array(length)
  crypto.getRandomValues(bytes)
  let out = ''
  for (const byte of bytes) out += CODE_ALPHABET[byte % CODE_ALPHABET.length]
  return out
}

export function randomToken(bytes = 24): string {
  const data = new Uint8Array(bytes)
  crypto.getRandomValues(data)
  let binary = ''
  for (const byte of data) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** Simple JSON-safe validation for client supplied structures. */
export function readJsonSize(value: unknown, maxBytes: number): string | null {
  if (value === undefined || value === null) return null
  try {
    const text = JSON.stringify(value)
    if (text === undefined || text.length > maxBytes) return null
    return text
  } catch {
    return null
  }
}
