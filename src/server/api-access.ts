import { createHash, timingSafeEqual } from 'node:crypto'
import type { Config } from './config'

export const API_KEY_HEADER = 'x-api-key'
export const API_SOURCE_HEADER = 'x-client-source'

export type ApiAccessError = {
  status: 401 | 403 | 503
  error: string
  code: string
}

// Browsers send these headers. Native app HTTP clients do not.
const BROWSER_HEADERS = [
  'origin',
  'referer',
  'sec-fetch-site',
  'sec-fetch-mode',
  'sec-fetch-dest',
]

function sameValue(left: string, right: string): boolean {
  const a = createHash('sha256').update(left).digest()
  const b = createHash('sha256').update(right).digest()
  return timingSafeEqual(a, b)
}

/**
 * Checks that a request comes from a supported FChat app with the API key.
 * Returns null when access is allowed.
 */
export function checkApiAccess(
  config: Config,
  headers: { get(name: string): string | null | undefined },
): ApiAccessError | null {
  if (!config.apiKey) {
    return {
      status: 503,
      error: 'API access is not configured.',
      code: 'api_not_configured',
    }
  }
  for (const name of BROWSER_HEADERS) {
    if (headers.get(name)) {
      return {
        status: 403,
        error: 'This API is only for the FChat Android and Windows apps.',
        code: 'client_not_allowed',
      }
    }
  }
  const key = headers.get(API_KEY_HEADER)?.trim()
  if (!key || !sameValue(key, config.apiKey)) {
    return {
      status: 401,
      error: 'API key is missing or not correct.',
      code: 'api_key_required',
    }
  }
  const source = headers.get(API_SOURCE_HEADER)?.trim().toLowerCase()
  if (!source || !config.apiSources.some((allowed) => sameValue(source, allowed))) {
    return {
      status: 403,
      error: 'This API is only for the FChat Android and Windows apps.',
      code: 'client_not_allowed',
    }
  }
  return null
}
