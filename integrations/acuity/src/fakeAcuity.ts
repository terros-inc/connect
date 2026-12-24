import type { TerrosClient } from '@terros-inc/sdk'
import { expect, vi } from 'vitest'
import type { AcuityAppointment } from './acuity.ts'

export const secrets = { userId: '1234567', apiKey: 'example-api-key' }

export type AcuityRequest = { method: string; path: string; query: Record<string, string>; body?: any }

/**
 * Stubs fetch with an Acuity holding `appointments`. Creating assigns the next ID; reschedule and cancel change the
 * stored appointment as Acuity does, and an unknown ID answers 404 in Acuity's error shape. `fail` answers a request
 * with an error before the store is touched.
 */
export function installAcuity(
  appointments: AcuityAppointment[] = [],
  fail?: (request: AcuityRequest) => Response | undefined
) {
  const store = new Map(appointments.map((appointment) => [appointment.id, { ...appointment }]))
  const requests: AcuityRequest[] = []
  let nextId = 9001
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input))
      expect(url.href.startsWith('https://acuityscheduling.com/api/v1/appointments')).toBe(true)
      expect((init.headers as Record<string, string>).Authorization).toBe(
        `Basic ${Buffer.from(`${secrets.userId}:${secrets.apiKey}`).toString('base64')}`
      )
      const request: AcuityRequest = {
        method: init.method ?? 'GET',
        path: url.pathname.replace('/api/v1', ''),
        query: Object.fromEntries(url.searchParams),
        ...(init.body ? { body: JSON.parse(String(init.body)) } : {}),
      }
      requests.push(request)
      const failure = fail?.(request)
      if (failure) return failure

      const [, , id, action] = request.path.split('/')
      if (request.method === 'POST' && request.path === '/appointments') {
        const { calendarID, datetime, notes } = request.body
        const created = { id: nextId++, calendarID, datetime, notes }
        store.set(created.id, created)
        return Response.json(created)
      }
      const found = store.get(Number(id))
      if (!found) return Response.json({ status_code: 404, message: 'Not found', error: 'not_found' }, { status: 404 })
      if (request.method === 'PUT' && action === 'reschedule') found.datetime = request.body.datetime
      if (request.method === 'PUT' && action === 'cancel') found.noShow = false
      return Response.json(found)
    })
  )
  return { requests, store, writes: () => requests.filter(({ method }) => method !== 'GET') }
}

type StoredEvent = Record<string, any> & { eventId: string }

/** An in-memory Terros: calendar event get, update and remove, and account get and upsert. */
export function fakeTerros(events: StoredEvent[], resident?: Record<string, unknown>) {
  const store = new Map(events.map((event) => [event.eventId, { ...event }]))
  const notFound = () => Object.assign(new Error('Entity not found'), { name: 'TerrosApiError', code: 'NotFound' })
  const client = {
    account: {
      get: vi.fn(async ({ accountId }: { accountId: string }) => ({ account: { accountId, resident } })),
      upsert: vi.fn(async () => ({})),
    },
    calendar: {
      event: {
        get: vi.fn(async ({ eventId }: { eventId: string }) => {
          const found = store.get(eventId)
          if (!found) throw notFound()
          return { event: { ...found } }
        }),
        update: vi.fn(async ({ event }: { event: StoredEvent }) => {
          const found = store.get(event.eventId)
          if (!found) throw notFound()
          store.set(event.eventId, { ...found, ...event })
          return { event: store.get(event.eventId) }
        }),
        remove: vi.fn(async ({ eventId }: { eventId: string }) => {
          store.delete(eventId)
          return {}
        }),
      },
    },
  }
  return { client: client as unknown as Pick<TerrosClient, 'account' | 'calendar'>, calls: client, events: store }
}
