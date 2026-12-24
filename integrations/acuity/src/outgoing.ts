import {
  type CalendarEventId,
  IntegrationError,
  PermanentError,
  type TerrosClient,
  wrapConnectHandler,
} from '@terros-inc/sdk'
import {
  acuityRequest,
  type AcuityAppointment,
  getAppointment,
  isCanceled,
  isOn,
  parseAcuityDatetime,
  type Secrets,
  toAcuityDatetime,
  toId,
  toNotes,
} from './acuity.ts'

type ScriptConfig = {
  calendarId: string
  appointmentTypeId?: string
  sendEmails?: boolean | string
  dryRun?: boolean | string
}

// Only the event's ID: the stored event supplies everything else, because the payload can be older than it.
export type EventData = {
  id: CalendarEventId
}

export type CalendarEventWebhook =
  | { entity: 'Event'; action: 'add' | 'update'; data: EventData }
  // The backend deletes the event and sends only its id and sourceId.
  | { entity: 'Event'; action: 'remove'; data: { id: CalendarEventId; sourceId?: string } }

type Terros = Pick<TerrosClient, 'account' | 'calendar'>

type Client = { firstName: string; lastName: string; phone?: string; email?: string }

// A Terros event's sourceId holds the Acuity appointment ID. While an appointment is being created it holds this
// marker instead, so a run triggered by that write, or racing it, does not book a second appointment.
const MARKER_PREFIX = 'pending:'
const MARKER_TTL_MS = 60_000

function value(record: Record<string, unknown>, key: string): string | undefined {
  const found = record[key]
  return typeof found === 'string' && found.trim() ? found.trim() : undefined
}

export function toClient(resident: Record<string, unknown> | undefined): Client | undefined {
  if (!resident) return undefined
  let firstName = value(resident, 'firstName')
  let lastName = value(resident, 'lastName')
  if (!firstName || !lastName) {
    const [first, ...rest] = (value(resident, 'name') ?? '').split(/\s+/)
    firstName = firstName ?? first
    lastName = lastName ?? (rest.join(' ') || undefined)
  }
  if (!firstName || !lastName) return undefined
  const phone = value(resident, 'phone')
  const email = value(resident, 'email')
  return { firstName, lastName, ...(phone ? { phone } : {}), ...(email ? { email } : {}) }
}

export async function syncAppointment(
  payload: CalendarEventWebhook,
  terros: Terros,
  config: ScriptConfig,
  secrets: Secrets
): Promise<void> {
  const calendarId = toId(config.calendarId)
  if (calendarId === undefined) throw new IntegrationError('Acuity calendarId is required and must be a number')
  const dryRun = isOn(config.dryRun)
  // admin=true lets a rep book a slot Acuity's own availability rules would refuse, because the Terros calendar is the
  // authority here. Acuity emails the client on each change unless told not to.
  const query = { admin: 'true', ...(isOn(config.sendEmails) ? {} : { noEmail: 'true' }) }

  if (payload.action === 'remove') {
    const appointmentId = toId(payload.data.sourceId)
    if (appointmentId === undefined) {
      console.log(`Skipping removed Terros event ${payload.data.id}: it has no Acuity appointment`)
      return
    }
    await cancelAppointment(appointmentId, payload.data.id, calendarId, query, dryRun, secrets)
    return
  }

  const event = payload.data
  // The payload can be older than the event, and is stale on a retry: the stored event decides its link, time, title
  // and account, so a retried run cannot move the appointment back to an earlier time.
  const { event: stored } = await terros.calendar.event.get({ eventId: event.id })
  const start = stored.eventDate
  if (!Number.isFinite(start)) throw new Error(`Terros event ${event.id} has an invalid date`)

  const appointmentId = toId(stored.sourceId)
  if (appointmentId !== undefined) {
    await rescheduleAppointment(appointmentId, event.id, start, calendarId, query, dryRun, secrets)
    return
  }
  if (isFreshMarker(stored.sourceId, Date.now())) {
    // Usually the echo of this script's own marker write, which carries no change of its own.
    console.log(`Skipping Terros event ${event.id}: its Acuity appointment is being created`)
    return
  }
  // Not a creation marker nor an Acuity ID: another app's link, which booking would overwrite. An expired marker is a
  // failed creation, so it falls through to a new attempt.
  if (stored.sourceId && !stored.sourceId.startsWith(MARKER_PREFIX)) {
    console.log(`Skipping Terros event ${event.id}: its sourceId is not an Acuity appointment ID`)
    return
  }
  if (!stored.accountId) {
    console.log(`Skipping Terros event ${event.id}: no linked account`)
    return
  }
  const appointmentTypeId = toId(config.appointmentTypeId)
  if (appointmentTypeId === undefined) {
    throw new IntegrationError('Acuity appointmentTypeId is required to create appointments and must be a number')
  }
  const { account } = await terros.account.get({ accountId: stored.accountId })
  const client = toClient(account.resident)
  if (!client) {
    console.log(`Skipping Terros event ${event.id}: its linked account has no resident first and last name`)
    return
  }
  const body = {
    datetime: toAcuityDatetime(start),
    appointmentTypeID: appointmentTypeId,
    calendarID: calendarId,
    ...client,
    notes: toNotes(event.id, stored.title),
  }
  if (dryRun) {
    console.log(
      `DRY RUN: would create an Acuity appointment on calendar ${calendarId} for Terros event ${event.id} at ${body.datetime}`
    )
    return
  }

  // Claim the event before the POST and read it back so a run that lost a race backs off. The event API has no
  // compare-and-set, so this narrows the window rather than closing it.
  const marker = `${MARKER_PREFIX}${Date.now()}:${crypto.randomUUID().slice(0, 8)}`
  await terros.calendar.event.update({ event: { eventId: event.id, sourceId: marker } })
  const { event: claimed } = await terros.calendar.event.get({ eventId: event.id })
  if (claimed.sourceId !== marker) {
    console.log(`Skipping Terros event ${event.id}: another run is creating its Acuity appointment`)
    return
  }

  let created: AcuityAppointment
  try {
    created = await acuityRequest<AcuityAppointment>(secrets, 'POST', '/appointments', { query, body })
  } catch (error) {
    // A retryable failure clears the marker so the retry can book the appointment. A refusal keeps it: clearing is an
    // event change that would trigger this script again and repeat the refusal without end. It expires on its own.
    if (!(error instanceof IntegrationError)) {
      await terros.calendar.event.update({ event: { eventId: event.id, sourceId: '' } })
    }
    throw error
  }
  const createdId = toId(created.id)
  if (createdId === undefined) {
    throw new PermanentError(
      `Acuity accepted the appointment for Terros event ${event.id} but returned no appointment ID; set the event ` +
        'sourceId to the appointment ID from Acuity so later changes update it.'
    )
  }
  await terros.calendar.event.update({ event: { eventId: event.id, sourceId: String(createdId) } })
  console.log(`Created Acuity appointment ${createdId} for Terros event ${event.id}`)
}

async function rescheduleAppointment(
  appointmentId: number,
  eventId: CalendarEventId,
  start: number,
  calendarId: number,
  query: Record<string, string>,
  dryRun: boolean,
  secrets: Secrets
): Promise<void> {
  const appointment = await getAppointment(secrets, appointmentId)
  if (!appointment) {
    // Not recreated: the event was linked once, and Acuity staff may have deleted the appointment on purpose.
    console.log(`Skipping Terros event ${eventId}: Acuity no longer has appointment ${appointmentId}`)
    return
  }
  if (isCanceled(appointment)) {
    console.log(
      `Skipping Terros event ${eventId}: Acuity appointment ${appointmentId} is canceled and cannot be undone`
    )
    return
  }
  if (String(appointment.calendarID) !== String(calendarId)) {
    console.log(
      `Skipping Terros event ${eventId}: Acuity appointment ${appointmentId} is on calendar ${appointment.calendarID}, not configured calendar ${calendarId}`
    )
    return
  }
  // Also stops the echo of this script's own writes and of Acuity Appointment Webhook's, which report the time Acuity
  // already has.
  if (parseAcuityDatetime(appointment.datetime) === start) {
    console.log(`Acuity appointment ${appointmentId} already matches Terros event ${eventId}'s time, skipping`)
    return
  }
  if (dryRun) {
    console.log(`DRY RUN: would move Acuity appointment ${appointmentId} to ${toAcuityDatetime(start)}`)
    return
  }
  // calendarID is left out so the appointment stays on its calendar; the appointment type fixes its duration, which
  // a reschedule cannot change.
  await acuityRequest(secrets, 'PUT', `/appointments/${appointmentId}/reschedule`, {
    query,
    body: { datetime: toAcuityDatetime(start) },
  })
  console.log(`Moved Acuity appointment ${appointmentId} to ${toAcuityDatetime(start)} for Terros event ${eventId}`)
}

async function cancelAppointment(
  appointmentId: number,
  eventId: CalendarEventId,
  calendarId: number,
  query: Record<string, string>,
  dryRun: boolean,
  secrets: Secrets
): Promise<void> {
  const appointment = await getAppointment(secrets, appointmentId)
  if (!appointment || isCanceled(appointment)) {
    console.log(`Acuity appointment ${appointmentId} for removed Terros event ${eventId} is already gone, skipping`)
    return
  }
  if (String(appointment.calendarID) !== String(calendarId)) {
    console.log(
      `Skipping removed Terros event ${eventId}: Acuity appointment ${appointmentId} is on calendar ${appointment.calendarID}, not configured calendar ${calendarId}`
    )
    return
  }
  if (dryRun) {
    console.log(`DRY RUN: would cancel Acuity appointment ${appointmentId} for removed Terros event ${eventId}`)
    return
  }
  await acuityRequest(secrets, 'PUT', `/appointments/${appointmentId}/cancel`, { query, body: {} })
  console.log(`Canceled Acuity appointment ${appointmentId} for removed Terros event ${eventId}`)
}

function isFreshMarker(sourceId: string | undefined, now: number): boolean {
  if (!sourceId?.startsWith(MARKER_PREFIX)) return false
  const markedAt = Number(sourceId.slice(MARKER_PREFIX.length).split(':')[0])
  return Number.isFinite(markedAt) && now - markedAt < MARKER_TTL_MS
}

export const handler = wrapConnectHandler<CalendarEventWebhook, void, ScriptConfig>(async (input, client) => {
  await syncAppointment(
    input.context.payload,
    client,
    input.context.config.scriptConfig,
    input.context.config.secrets as Secrets
  )
})
