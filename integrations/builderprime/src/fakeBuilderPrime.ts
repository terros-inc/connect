import type { TerrosClient } from '@terros-inc/sdk'
import { expect, vi } from 'vitest'

export type BuilderPrimeRequest = { path: string; headers: Record<string, string>; body: Record<string, any> }

/**
 * Stubs fetch with a Builder Prime that records each request. `leadResponse` is the lead-create body, since its shape
 * is undocumented; meetings answer with the documented `{ success, data: { id } }` envelope.
 */
export function installBuilderPrime(leadResponse: () => Response = () => Response.json({ clientOpportunityId: 501 })) {
  const requests: BuilderPrimeRequest[] = []
  let nextMeetingId = 9001
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input))
      expect(url.origin).toBe('https://acme.builderprime.com')
      expect(init.method).toBe('POST')
      const request = {
        path: url.pathname,
        headers: init.headers as Record<string, string>,
        body: JSON.parse(String(init.body)),
      }
      requests.push(request)
      if (url.pathname === '/api/clients/v1') return leadResponse()
      if (url.pathname === '/api/meetings/v1') return Response.json({ success: true, data: { id: nextMeetingId++ } })
      if (url.pathname.startsWith('/api/meetings/v1/')) {
        return Response.json({ success: true, data: { id: Number(url.pathname.split('/').at(-1)) } })
      }
      return Response.json({ success: false, errors: [{ code: 'NOT_FOUND', message: 'No route' }] }, { status: 404 })
    })
  )
  return requests
}

type StoredAccount = Record<string, any> & { accountId: string; externalLeadId?: string }
type StoredEvent = { eventId: string; sourceId?: string }

/**
 * An in-memory Terros: account get/update (onlyIfNoExternalLeadId fails with Conflict like the API) and calendar
 * event get/update.
 */
export function fakeTerros(account: StoredAccount, event?: StoredEvent) {
  const accounts = new Map([[account.accountId, { ...account }]])
  const events = new Map(event ? [[event.eventId, { ...event }]] : [])
  const notFound = () => Object.assign(new Error('Entity not found'), { code: 'NotFound' })
  const client = {
    account: {
      get: vi.fn(async ({ accountId }: { accountId: string }) => {
        const found = accounts.get(accountId)
        if (!found) throw notFound()
        return { account: { ...found } }
      }),
      update: vi.fn(
        async (input: {
          account: StoredAccount
          onlyIfNoExternalLeadId?: boolean
        }): Promise<{ account: StoredAccount }> => {
          const existing = accounts.get(input.account.accountId)
          if (!existing) throw notFound()
          if (input.onlyIfNoExternalLeadId && existing.externalLeadId !== undefined) {
            throw Object.assign(new Error('Conflict'), { code: 'Conflict' })
          }
          const updated = { ...existing, ...input.account }
          accounts.set(updated.accountId, updated)
          return { account: updated }
        }
      ),
    },
    calendar: {
      event: {
        get: vi.fn(async ({ eventId }: { eventId: string }) => {
          const found = events.get(eventId)
          if (!found) throw notFound()
          return { event: { ...found } }
        }),
        update: vi.fn(async ({ event: change }: { event: StoredEvent }) => {
          const existing = events.get(change.eventId)
          if (!existing) throw notFound()
          events.set(change.eventId, { ...existing, ...change })
          return { event: events.get(change.eventId) }
        }),
      },
    },
  }
  return { client: client as unknown as TerrosClient, accounts, events }
}
