import { IntegrationError } from '@terros-inc/sdk'

const ACUITY_API = 'https://acuityscheduling.com/api/v1'

export type Secrets = {
  userId: string
  apiKey: string
}

export type AcuityAppointment = {
  id: number
  /** The appointment start with a UTC offset written without a colon, such as 2026-12-24T14:00:00-0800. */
  datetime?: string
  /** Minutes. */
  duration?: number | string
  calendarID?: number | string
  notes?: string
  canceled?: boolean
  /** Acuity documents this attribute only on canceled appointments. */
  noShow?: boolean
}

class AcuityNotFoundError extends IntegrationError {
  override readonly name: string = 'AcuityNotFoundError'
}

function authorization(secrets: Secrets): string {
  if (!secrets.userId || !secrets.apiKey) throw new IntegrationError('Acuity userId and apiKey are required')
  return `Basic ${Buffer.from(`${secrets.userId}:${secrets.apiKey}`).toString('base64')}`
}

export async function acuityRequest<T>(
  secrets: Secrets,
  method: 'GET' | 'POST' | 'PUT',
  path: string,
  options: { query?: Record<string, string>; body?: Record<string, unknown> } = {}
): Promise<T> {
  const query = options.query && Object.keys(options.query).length ? `?${new URLSearchParams(options.query)}` : ''
  const response = await fetch(`${ACUITY_API}${path}${query}`, {
    method,
    headers: {
      Authorization: authorization(secrets),
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(options.body ? { body: JSON.stringify(options.body) } : {}),
  })
  if (response.ok) return (await response.json()) as T

  // Acuity answers errors as { status_code, message, error }. The request body is never logged: it holds the client's
  // contact details.
  const failure = (await response.json().catch(() => undefined)) as { error?: unknown; message?: unknown } | undefined
  const reason = [failure?.error, failure?.message]
    .filter((part): part is string => typeof part === 'string' && part !== '')
    .join(': ')
  const message = `Acuity ${method} ${path} failed with ${response.status}${reason ? `: ${reason.slice(0, 200)}` : ''}`
  // A rate limit or server error may pass on a later run; anything else needs the install or the data fixed.
  if (response.status === 429 || response.status >= 500) throw new Error(message)
  if (response.status === 404) throw new AcuityNotFoundError(message)
  throw new IntegrationError(message)
}

/** Returns undefined when Acuity has no such appointment. */
export async function getAppointment(secrets: Secrets, id: number): Promise<AcuityAppointment | undefined> {
  try {
    return await acuityRequest<AcuityAppointment>(secrets, 'GET', `/appointments/${id}`)
  } catch (error) {
    if (error instanceof AcuityNotFoundError) return undefined
    throw error
  }
}

// Acuity keeps canceled appointments and documents no flag for them beyond `noShow` appearing on them, so either
// signal counts. An appointment cannot be un-canceled.
export function isCanceled(appointment: AcuityAppointment): boolean {
  return appointment.canceled === true || typeof appointment.noShow === 'boolean'
}

/** Acuity reads `datetime` in the business timezone unless it carries an offset, so always send one. */
export function toAcuityDatetime(epochMs: number): string {
  return new Date(epochMs).toISOString().replace(/\.\d{3}Z$/, '+0000')
}

/** Epoch milliseconds, or undefined when the text is not a date. Node's parser reads Acuity's colon-less offsets. */
export function parseAcuityDatetime(value: string | undefined): number | undefined {
  const time = Date.parse(value ?? '')
  return Number.isFinite(time) ? time : undefined
}

export function toId(value: unknown): number | undefined {
  const id = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : value
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? id : undefined
}

export function isOn(value: boolean | string | undefined): boolean {
  return value === true || value === 'true'
}

export function isTerrosNotFound(error: unknown): boolean {
  return error instanceof Error && error.name === 'TerrosApiError' && (error as { code?: unknown }).code === 'NotFound'
}

// The Terros event ID rides in the appointment's notes, the only free text Acuity lets an admin set at creation, so a
// webhook can find its event: Acuity has no external ID. Creation writes it and the incoming script reads it.
export function toNotes(eventId: string, title: string): string {
  return `Terros event: ${eventId}\n${title}`
}

export function eventIdFromNotes(notes: string | undefined): string | undefined {
  return /Terros event:\s*(Event[.:][\w-]+)/.exec(notes ?? '')?.[1]
}
