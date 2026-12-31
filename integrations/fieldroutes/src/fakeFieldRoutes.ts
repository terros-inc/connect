import type { AccountData, AccountId, CalendarEventDataWithDetails, CalendarEventListInput } from '@terros-inc/sdk'
import { FieldRoutesClient, type FieldRoutesSecrets } from './fieldroutes.ts'

export const fakeSecrets: FieldRoutesSecrets = {
  subdomain: 'acme',
  authenticationKey: 'key-example',
  authenticationToken: 'token-example',
}

export type FakeCall = { url: string; headers: Record<string, string>; body: Record<string, unknown> }
// A reply, or an error fetch throws the way a dropped connection does.
type FakeReply = { status: number; body: unknown } | { throws: Error }

type FakeCustomer = { customerID: number; customerLink?: string; [key: string]: unknown }
type FakeAppointment = {
  appointmentID: number
  customerID: number
  type: number
  status: number
  dateUpdated: string
  spotID?: number
  [key: string]: unknown
}
type FakeSpot = { spotID: number; routeID: number; date: string; reserved?: boolean; apiCanSchedule?: boolean }

// A small FieldRoutes: POST-only JSON endpoints that check the key and token headers, customer search by
// customerLink, customer and appointment create, appointment search with the documented filters (dateUpdated is an
// exact day), get, and spot search. Replies follow the documented envelope. `fail` answers a path with the given
// replies, in order, first. A spot holding an appointment, or a reserved one, is refused on create like the API does.
export function fakeFieldRoutes(
  options: {
    customers?: FakeCustomer[]
    appointments?: FakeAppointment[]
    spots?: FakeSpot[]
    fail?: Record<string, FakeReply[]>
    // Added to every reply's ignoredParams, as FieldRoutes does for a parameter it does not know.
    ignoredParams?: string[]
  } = {}
) {
  const customers = [...(options.customers ?? [])]
  const appointments = [...(options.appointments ?? [])]
  const spots = options.spots ?? []
  const calls: FakeCall[] = []
  const sleeps: number[] = []
  const fail = new Map(Object.entries(options.fail ?? {}).map(([path, replies]) => [path, [...replies]]))
  let nextCustomer = 9000
  let nextAppointment = 70000

  const envelope = (action: string, endpoint: string, body: object) => ({
    tokenUsage: { requestsReadToday: '1' },
    tokenLimits: { limitReadRequestsPerMinute: 60, limitReadRequestsPerDay: 3000 },
    requestAction: action,
    endpoint,
    success: true,
    ...(options.ignoredParams ? { ignoredParams: options.ignoredParams } : {}),
    ...body,
  })
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })
  const refuse = (message: string) => json(400, { success: false, errorMessage: message })

  const fakeFetch = (async (url: string, init: RequestInit) => {
    const headers = init.headers as Record<string, string>
    const body = JSON.parse(String(init.body)) as Record<string, unknown>
    calls.push({ url, headers, body })
    const { host, pathname } = new URL(url)
    const [, , endpoint = '', action = ''] = pathname.split('/')

    const failure = fail.get(`${endpoint}/${action}`)?.shift()
    if (failure && 'throws' in failure) throw failure.throws
    if (failure) return json(failure.status, failure.body)

    if (host !== `${fakeSecrets.subdomain}.fieldroutes.com`) return json(404, {})
    if (init.method !== 'POST') return json(405, {})
    if (
      headers.authenticationKey !== fakeSecrets.authenticationKey ||
      headers.authenticationToken !== fakeSecrets.authenticationToken
    ) {
      return json(403, { success: false, errorMessage: 'Invalid authentication token' })
    }

    const ids = (value: unknown) => (Array.isArray(value) ? value.map(Number) : undefined)

    if (endpoint === 'customer' && action === 'search') {
      const found = customers.filter((customer) => !body.customerLink || customer.customerLink === body.customerLink)
      return json(200, envelope(action, endpoint, { count: found.length, customerIDs: found.map((c) => c.customerID) }))
    }
    if (endpoint === 'customer' && action === 'create') {
      const customer = { ...body, customerID: ++nextCustomer } as FakeCustomer
      customers.push(customer)
      return json(200, envelope(action, endpoint, { count: 1, result: customer.customerID, propertyName: 'result' }))
    }
    if (endpoint === 'spot' && action === 'search') {
      const found = spots.filter(
        (spot) =>
          spot.date === body.date &&
          (!body.apiCanSchedule || spot.apiCanSchedule !== false) &&
          (body.reserved === undefined || Boolean(spot.reserved) === Boolean(body.reserved)) &&
          (!ids(body.routeIDs) || ids(body.routeIDs)!.includes(spot.routeID))
      )
      return json(200, envelope(action, endpoint, { count: found.length, spotIDs: found.map((s) => s.spotID) }))
    }
    if (endpoint === 'appointment' && action === 'search') {
      const found = appointments.filter(
        (appointment) =>
          appointment.status === Number(body.status ?? appointment.status) &&
          (!ids(body.customerIDs) || ids(body.customerIDs)!.includes(appointment.customerID)) &&
          (!ids(body.serviceIDs) || ids(body.serviceIDs)!.includes(appointment.type)) &&
          (!body.dateUpdated || appointment.dateUpdated.startsWith(String(body.dateUpdated)))
      )
      return json(
        200,
        envelope(action, endpoint, { count: found.length, appointmentIDs: found.map((a) => a.appointmentID) })
      )
    }
    if (endpoint === 'appointment' && action === 'get') {
      const wanted = ids(body.appointmentIDs) ?? []
      if (wanted.length > 1000) return refuse('A get returns at most 1000 records')
      const found = appointments.filter((appointment) => wanted.includes(appointment.appointmentID))
      // A get returns every ID and number as a string, as the documented example record does.
      const records = found.map((a) => ({
        ...a,
        appointmentID: String(a.appointmentID),
        customerID: String(a.customerID),
        status: String(a.status),
      }))
      return json(200, envelope(action, endpoint, { count: found.length, appointments: records }))
    }
    if (endpoint === 'appointment' && action === 'create') {
      const spot = spots.find((candidate) => candidate.spotID === body.spotID)
      if (!spot) return refuse(`Spot ${body.spotID} is not accessible to the API for inserts.`)
      if (spot.reserved) return refuse(`Spot ${spot.spotID} is reserved and the reservation token was not sent!`)
      if (body.rejectOccupiedSpots && appointments.some((appointment) => appointment.spotID === spot.spotID)) {
        return refuse(`Spot ${spot.spotID} is occupied`)
      }
      const created: FakeAppointment = {
        ...body,
        appointmentID: ++nextAppointment,
        customerID: Number(body.customerID),
        type: Number(body.type),
        status: 0,
        dateUpdated: `${spot.date} 09:00:00`,
      }
      appointments.push(created)
      return json(200, envelope(action, endpoint, { count: 1, result: created.appointmentID, propertyName: 'result' }))
    }
    return json(404, { success: false, errorMessage: `No endpoint ${endpoint}/${action}` })
  }) as unknown as typeof fetch

  const sleep = async (ms: number) => {
    sleeps.push(ms)
  }
  const client = new FieldRoutesClient(fakeSecrets, { fetch: fakeFetch, sleep })
  return { client, fetch: fakeFetch, calls, sleeps, customers, appointments }
}

type FakeAccount = Partial<AccountData> & { accountId: AccountId }

// An in-memory Terros account API: get, update (null clears a field, and onlyIfNoExternalLeadId fails with Conflict
// like the API's conditional save), match (accountId, then externalLeadId) and upsert with a stage ID as
// workflowTarget. Writes are recorded, failed ones included. Calendar events are listed like the API lists them: only
// a list for the install's company (from company/get) holds other users' events.
export function fakeTerros(accounts: FakeAccount[] = [], events: CalendarEventDataWithDetails[] = []) {
  const store = new Map(accounts.map((account) => [account.accountId, { ...account }]))
  const writes: { route: string; input: unknown }[] = []

  const notFound = (accountId: string) => {
    throw new Error(`Request to account/get failed: Account ${accountId} not found`)
  }
  const apply = (account: FakeAccount, changes: Record<string, unknown>) => {
    const { workflowTarget, ...rest } = changes
    Object.assign(account, rest, workflowTarget ? { workflowStageId: workflowTarget } : {})
    for (const [key, value] of Object.entries(rest)) if (value === null) delete account[key as keyof FakeAccount]
  }

  const account = {
    get: async ({ accountId }: { accountId: AccountId }) => ({
      type: 'success',
      account: store.get(accountId) ?? notFound(accountId),
    }),
    update: async (input: { account: FakeAccount; onlyIfNoExternalLeadId?: boolean }) => {
      writes.push({ route: 'account/update', input })
      const existing = store.get(input.account.accountId) ?? notFound(input.account.accountId)
      // attribute_not_exists, so an empty value stored conflicts too.
      if (input.onlyIfNoExternalLeadId && existing.externalLeadId !== undefined) {
        throw Object.assign(new Error('Conflict: The account already has an externalLeadId'), { code: 'Conflict' })
      }
      apply(existing, input.account)
      return { type: 'success', account: existing }
    },
    match: async (input: { accountId?: string; externalLeadId?: string }) => {
      const all = [...store.values()]
      const found =
        (input.accountId && store.get(input.accountId as AccountId)) ||
        (input.externalLeadId && all.find((a) => a.externalLeadId === input.externalLeadId)) ||
        undefined
      return { type: 'success', account: found }
    },
    upsert: async (input: { requestType: string; account: Record<string, unknown> & { accountId?: AccountId } }) => {
      writes.push({ route: 'account/upsert', input })
      const accountId = input.account.accountId
      if (!accountId) throw new Error('Request to account/upsert failed: Account not found')
      const existing = store.get(accountId) ?? notFound(accountId)
      apply(existing, input.account)
      return { type: 'success', account: existing }
    },
  }
  const companyId = 'C.example'
  const company = { get: async () => ({ type: 'success', company: { companyId } }) }
  const calendar = {
    event: {
      list: async (input: CalendarEventListInput) => ({
        type: 'success',
        events: events.filter(
          (event) =>
            input.companyId === companyId &&
            (!input.eventType || event.eventType === input.eventType) &&
            (input.startTime === undefined || event.eventDate >= input.startTime) &&
            (input.endTime === undefined || event.eventDate <= input.endTime)
        ),
      }),
    },
  }
  return { terros: { account, company, calendar } as never, store, writes }
}
