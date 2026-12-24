import type { TerrosClient } from '@terros-inc/sdk'
import { expect, vi } from 'vitest'
import { REAL_GREEN_API } from './lead.ts'

export type RealGreenRequest = { method: string; path: string; headers: Record<string, string>; body?: any }

// An `APIEmployee` as `GET /Employee/Email/{email}` returns it, with synthetic values.
const employee = {
  id: 'SSETTER',
  name: 'Sam Setter',
  email: 'setter@example.test',
  position: 'Sales',
  department: 'Sales',
  dateOfBirth: null,
  dateOfHire: '2026-01-05T00:00:00',
  dateOfTermination: null,
  comments: null,
  active: true,
  applicatorLicenseNumber: null,
  employeeNumber: '1001',
  companyID: 1,
}

const apiError = (status: number, errorCode: string, message: string) =>
  Response.json({ errorCode, summary: message, message }, { status })

/**
 * Stubs fetch with a Real Green Common API that records each request. Employees are looked up by email as
 * `GET /Employee/Email/{email}` does, answering an unknown email with Real Green's 400 `APIError`; `submitLead`
 * answers `POST /LeadForm/Submit`, by default with a `LeadFormResponseObject` for a new customer number.
 */
export function installRealGreen(submitLead?: (lead: Record<string, any>) => Response) {
  const requests: RealGreenRequest[] = []
  let nextCustNo = 500001
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input))
      expect(url.origin).toBe(REAL_GREEN_API)
      const headers = init.headers as Record<string, string>
      const body = init.body ? JSON.parse(String(init.body)) : undefined
      requests.push({ method: String(init.method), path: decodeURIComponent(url.pathname), headers, body })
      if (headers.apiKey !== 'example-api-key') return apiError(401, 'UnauthorizedAccess', 'Invalid API key')
      if (init.method === 'GET' && url.pathname.startsWith('/Employee/Email/')) {
        const email = decodeURIComponent(url.pathname.slice('/Employee/Email/'.length))
        return email === employee.email
          ? Response.json(employee)
          : apiError(400, 'NOT_FOUND', `No employee found with email ${email}`)
      }
      if (init.method === 'POST' && url.pathname === '/LeadForm/Submit') {
        if (submitLead) return submitLead(body)
        return Response.json({
          success: true,
          responseMessage: 'Lead added',
          custNo: nextCustNo++,
          currentCustomerNumbers: [],
        })
      }
      return apiError(404, 'NOT_FOUND', 'Resource not found')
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
