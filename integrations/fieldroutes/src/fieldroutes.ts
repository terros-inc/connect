import { IntegrationError, PermanentError } from '@terros-inc/sdk'
import { DateTime } from 'luxon'

export type FieldRoutesSecrets = {
  subdomain: string
  authenticationKey: string
  authenticationToken: string
}

type Options = { fetch?: typeof fetch; sleep?: (ms: number) => Promise<void> }
type Params = Record<string, string | number | number[] | undefined>

// FieldRoutes stores and reads every date and time in Pacific time, whatever the company's own zone.
export const FIELDROUTES_ZONE = 'America/Los_Angeles'

// A get returns at most 1,000 records.
export const GET_BATCH = 1000

// The documented appointment status codes.
export const APPOINTMENT_STATUS: Record<number, string> = {
  [-2]: 'Rescheduled',
  [-1]: 'Cancelled',
  0: 'Pending',
  1: 'Completed',
  2: 'No Show',
}

export type FieldRoutesCustomer = { customerID: string | number; customerLink?: string }

export type FieldRoutesAppointment = {
  appointmentID: string | number
  customerID: string | number
  status: string | number
  // Pacific "YYYY-MM-DD HH:MM:SS"
  dateUpdated?: string
}

type Reply = {
  success?: boolean
  errorMessage?: string
  ignoredParams?: unknown
  [key: string]: unknown
}

// The install's subdomain is typed by hand and becomes part of the host name, so a pasted address or a value that
// could point the request at another host is refused instead of sent.
export function readSecrets(secrets: Record<string, string> | undefined): FieldRoutesSecrets {
  const subdomain = secrets?.subdomain
    ?.trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\.fieldroutes\.com\/?$/, '')
  const authenticationKey = secrets?.authenticationKey?.trim()
  const authenticationToken = secrets?.authenticationToken?.trim()
  if (!subdomain || !authenticationKey || !authenticationToken) {
    throw new IntegrationError('Set the subdomain, authenticationKey and authenticationToken install secrets')
  }
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(subdomain)) {
    throw new IntegrationError('The subdomain secret must be the first part of your FieldRoutes address, such as acme')
  }
  return { subdomain, authenticationKey, authenticationToken }
}

// Every FieldRoutes call is a POST with the key and token in headers. A key has per-minute limits and answers 429 over
// them, with nothing processed, so a 429 is the one failure retried here, after a doubling wait; the script's own
// queue retries anything else.
const MAX_ATTEMPTS = 4
const FIRST_WAIT_MS = 2000

export class FieldRoutesClient {
  private readonly baseUrl: string
  private readonly fetch: typeof fetch
  private readonly sleep: (ms: number) => Promise<void>

  constructor(
    private readonly secrets: FieldRoutesSecrets,
    options: Options = {}
  ) {
    this.baseUrl = `https://${secrets.subdomain}.fieldroutes.com/api`
    this.fetch = options.fetch ?? fetch
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  }

  async searchCustomerByLink(customerLink: string): Promise<string | undefined> {
    const reply = await this.call('customer', 'search', { customerLink })
    return ids(reply, 'customerIDs')[0]
  }

  async createCustomer(customer: Params): Promise<string> {
    const reply = await this.call('customer', 'create', customer)
    const id = reply.result
    if (typeof id !== 'number' && typeof id !== 'string') throw new Error('FieldRoutes customer/create returned no ID')
    return String(id)
  }

  // Pending and completed appointments of one service type for one customer, to tell whether the visit is already
  // booked. A cancelled, rescheduled or no-show one is not: the account may need a new visit.
  async searchBookedAppointments(customerId: string, serviceTypeId: number): Promise<string[]> {
    const booked: string[] = []
    for (const status of [0, 1]) {
      const reply = await this.call('appointment', 'search', {
        customerIDs: [Number(customerId)],
        serviceIDs: [serviceTypeId],
        status,
      })
      booked.push(...ids(reply, 'appointmentIDs'))
    }
    return booked
  }

  async searchSpots(date: string, routeIds: number[]): Promise<string[]> {
    const reply = await this.call('spot', 'search', {
      date,
      apiCanSchedule: 1,
      reserved: 0,
      skipBuild: 1,
      routeIDs: routeIds.length ? routeIds : undefined,
    })
    return ids(reply, 'spotIDs')
  }

  async createAppointment(appointment: Params): Promise<string> {
    const reply = await this.call('appointment', 'create', appointment)
    const id = reply.result
    if (typeof id !== 'number' && typeof id !== 'string')
      throw new Error('FieldRoutes appointment/create returned no ID')
    return String(id)
  }

  // dateUpdated filters by day, not time, so a poll names each Pacific day it covers.
  async searchAppointmentIds(params: {
    status: number
    serviceTypeId: number
    dateUpdated: string
  }): Promise<string[]> {
    const reply = await this.call('appointment', 'search', {
      status: params.status,
      serviceIDs: [params.serviceTypeId],
      dateUpdated: params.dateUpdated,
    })
    return ids(reply, 'appointmentIDs')
  }

  async getAppointments(appointmentIds: string[]): Promise<FieldRoutesAppointment[]> {
    const appointments: FieldRoutesAppointment[] = []
    for (let start = 0; start < appointmentIds.length; start += GET_BATCH) {
      const batch = appointmentIds.slice(start, start + GET_BATCH).map(Number)
      const reply = await this.call('appointment', 'get', { appointmentIDs: batch })
      appointments.push(...((reply.appointments as FieldRoutesAppointment[] | undefined) ?? []))
    }
    return appointments
  }

  private async call(endpoint: string, action: string, params: Params): Promise<Reply> {
    const body = JSON.stringify(Object.fromEntries(Object.entries(params).filter(([, value]) => value !== undefined)))
    const label = `FieldRoutes ${endpoint}/${action}`
    for (let attempt = 1; ; attempt++) {
      const response = await this.fetch(`${this.baseUrl}/${endpoint}/${action}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authenticationKey: this.secrets.authenticationKey,
          authenticationToken: this.secrets.authenticationToken,
        },
        body,
      })
      if (response.status === 429 && attempt < MAX_ATTEMPTS) {
        await this.sleep(FIRST_WAIT_MS * 2 ** (attempt - 1))
        continue
      }
      const text = await response.text()
      const message = readMessage(text)
      if (response.status === 401 || response.status === 403) {
        throw new IntegrationError(
          `${label} was refused (${response.status}: ${message}). Check the authenticationKey and authenticationToken ` +
            'secrets, and that FieldRoutes allows the key to call this endpoint and action.'
        )
      }
      if (response.status === 429 || response.status >= 500) {
        throw new Error(`${label} returned ${response.status}: ${message}`)
      }
      if (response.status !== 200) throw new RequestRefused(`${label} returned ${response.status}: ${message}`)
      const reply = JSON.parse(text) as Reply
      if (reply.success === false) throw new RequestRefused(`${label} failed: ${message}`)
      rejectIgnoredParams(label, reply)
      return reply
    }
  }
}

// FieldRoutes answers 400 with the reason, such as a spot it cannot schedule on.
export class RequestRefused extends PermanentError {}

// A misspelled or unsupported filter is ignored instead of rejected, and a search that lost its filter would read
// every appointment of the company, so a reply that ignored a parameter stops the run.
function rejectIgnoredParams(label: string, reply: Reply): void {
  const ignored = reply.ignoredParams
  const names = Array.isArray(ignored) ? ignored : ignored && typeof ignored === 'object' ? Object.keys(ignored) : []
  if (names.length > 0) {
    throw new IntegrationError(
      `${label} ignored the parameters ${names.join(', ')}, so its result is not what was asked`
    )
  }
}

function ids(reply: Reply, key: string): string[] {
  const found = reply[key]
  return Array.isArray(found) ? found.map(String) : []
}

function readMessage(text: string): string {
  try {
    const body = JSON.parse(text) as { errorMessage?: string; message?: string }
    return body.errorMessage ?? body.message ?? text
  } catch {
    return text.slice(0, 200)
  }
}

export function toPacificDate(millis: number): string {
  return DateTime.fromMillis(millis, { zone: FIELDROUTES_ZONE }).toFormat('yyyy-MM-dd')
}

export function fromPacificDateTime(value: string | undefined): number | undefined {
  if (!value?.trim()) return undefined
  const date = DateTime.fromSQL(value.trim(), { zone: FIELDROUTES_ZONE })
  return date.isValid ? date.toMillis() : undefined
}

// Mapping keys are typed by hand, so they match without case or surrounding space.
export function lookup(mapping: Record<string, string> | undefined, value: string | undefined): string | undefined {
  if (!mapping || !value) return undefined
  const key = value.trim().toLowerCase()
  const found = Object.entries(mapping).find(([name]) => name.trim().toLowerCase() === key)
  return found?.[1]?.trim() || undefined
}
