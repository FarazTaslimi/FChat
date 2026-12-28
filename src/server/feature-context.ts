import type { Hono, Context } from 'hono'
import type { Core } from './media'
import type { Hub } from './realtime'
import type { AccountSession } from './sessions'
import type { User } from '../shared/types'

export type FeatureContext = {
  app: Hono
  core: Core
  hub: Hub
  account: (
    c: Context,
    needPassword?: boolean,
  ) => Promise<AccountSession | Response>
  limited: (
    c: Context,
    key: string,
    limit: number,
    windowMs: number,
  ) => Response | null
  notifyChat: (
    chatId: string,
    event: Record<string, unknown>,
    excludeUserId?: string,
  ) => Promise<void>
  userView: (session: AccountSession) => Promise<User>
  passwordRequired: () => Response
  clientIp: (c: Context) => string
}
