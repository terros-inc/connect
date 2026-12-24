import type { TerrosClient } from '@terros-inc/sdk'
import { vi } from 'vitest'

export const WEBHOOK_URL = 'https://hooks.slack.com/services/T0EXAMPLE/B0EXAMPLE/exampletoken'

export type SlackRequest = { url: string; method: string; body: { text: string } }

/**
 * Stubs fetch with a Slack incoming webhook that records each post. It answers 200 `ok` as Slack does, or whatever
 * `answer` returns for that post.
 */
export function installSlack(answer?: (request: SlackRequest) => Response) {
  const requests: SlackRequest[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
      const request = { url: String(input), method: String(init.method), body: JSON.parse(String(init.body)) }
      requests.push(request)
      return answer ? answer(request) : new Response('ok', { status: 200 })
    })
  )
  return requests
}

type StoredAccount = Record<string, any> & { accountId: string; customFields?: Record<string, any> }

/**
 * An in-memory Terros account store. `update` applies customFieldsPatch (null clears a field) and, like the API, fails
 * with Conflict when onlyIfCustomField does not match the stored value, an empty condition meaning the field is empty.
 */
export function fakeTerros(account: StoredAccount) {
  const accounts = new Map([[account.accountId, structuredClone(account)]])
  const client = {
    account: {
      get: vi.fn(async ({ accountId }: { accountId: string }) => {
        const found = accounts.get(accountId)
        if (!found) throw Object.assign(new Error('Entity not found'), { code: 'NotFound' })
        return { account: structuredClone(found) }
      }),
      update: vi.fn(
        async (input: {
          account: { accountId: string; customFieldsPatch?: Record<string, any> }
          onlyIfCustomField?: { fieldId: string; value?: unknown }
        }) => {
          // Yields first, as the network does, so parallel deliveries interleave.
          await Promise.resolve()
          const existing = accounts.get(input.account.accountId)
          if (!existing) throw Object.assign(new Error('Entity not found'), { code: 'NotFound' })
          const condition = input.onlyIfCustomField
          if (
            condition &&
            (existing.customFields?.[condition.fieldId] ?? undefined) !== (condition.value ?? undefined)
          ) {
            throw Object.assign(new Error('Conflict'), { code: 'Conflict' })
          }
          const customFields = { ...existing.customFields }
          for (const [id, value] of Object.entries(input.account.customFieldsPatch ?? {})) {
            if (value === null) delete customFields[id]
            else customFields[id] = value
          }
          existing.customFields = customFields
          return { account: structuredClone(existing) }
        }
      ),
    },
  }
  return { client: client as unknown as TerrosClient, accounts }
}
