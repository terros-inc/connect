import type { TerrosClient } from '@terros-inc/sdk'
import { expect, vi } from 'vitest'

export type HubSpotRequest = { method: string; path: string; headers: Record<string, string>; body?: any }

const owner = {
  id: '41000001',
  email: 'setter@example.test',
  type: 'PERSON',
  firstName: 'Sam',
  lastName: 'Setter',
  userId: 9000001,
  userIdIncludingInactive: 9000001,
  createdAt: '2026-01-05T15:00:00.000Z',
  updatedAt: '2026-01-05T15:00:00.000Z',
  archived: false,
  teams: [],
}

/**
 * Stubs fetch with a HubSpot that records each request. Owners are looked up by email as `GET /crm/v3/owners` does;
 * `createDeal` answers the deal create, by default with HubSpot's 201 body.
 */
export function installHubSpot(createDeal?: (properties: Record<string, string>) => Response) {
  const requests: HubSpotRequest[] = []
  let nextDealId = 18000000001
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input))
      expect(url.origin).toBe('https://api.hubapi.com')
      const body = init.body ? JSON.parse(String(init.body)) : undefined
      requests.push({ method: String(init.method), path: url.pathname, headers: init.headers as any, body })
      if (init.method === 'GET' && url.pathname === '/crm/v3/owners') {
        const results = url.searchParams.get('email') === owner.email ? [owner] : []
        return Response.json({ results })
      }
      if (init.method === 'POST' && url.pathname === '/crm/v3/objects/deals') {
        if (createDeal) return createDeal(body.properties)
        const now = new Date().toISOString()
        return Response.json(
          {
            id: String(nextDealId++),
            properties: { ...body.properties, createdate: now, hs_lastmodifieddate: now },
            createdAt: now,
            updatedAt: now,
            archived: false,
          },
          { status: 201 }
        )
      }
      return Response.json(
        { status: 'error', message: 'Resource not found', category: 'OBJECT_NOT_FOUND' },
        { status: 404 }
      )
    })
  )
  return requests
}

type StoredAccount = Record<string, any> & { accountId: string; externalLeadId?: string | null }

/** An in-memory Terros account store: get and update, with onlyIfNoExternalLeadId failing with Conflict like the API. */
export function fakeTerros(account: StoredAccount) {
  const accounts = new Map([[account.accountId, { ...account }]])
  const client = {
    account: {
      get: vi.fn(async ({ accountId }: { accountId: string }) => {
        const found = accounts.get(accountId)
        if (!found) throw Object.assign(new Error('Entity not found'), { code: 'NotFound' })
        return { account: { ...found } }
      }),
      update: vi.fn(async (input: { account: StoredAccount; onlyIfNoExternalLeadId?: boolean }) => {
        // Yields first, as the network does, so parallel deliveries interleave.
        await Promise.resolve()
        const existing = accounts.get(input.account.accountId)
        if (!existing) throw Object.assign(new Error('Entity not found'), { code: 'NotFound' })
        // attribute_not_exists, so an empty value stored conflicts too.
        if (input.onlyIfNoExternalLeadId && existing.externalLeadId !== undefined) {
          throw Object.assign(new Error('Conflict'), { code: 'Conflict' })
        }
        const updated = { ...existing, ...input.account }
        // null clears the field, as the API removes it.
        if (updated.externalLeadId === null) delete updated.externalLeadId
        accounts.set(updated.accountId, updated)
        return { account: updated }
      }),
    },
  }
  return { client: client as unknown as TerrosClient, accounts }
}
