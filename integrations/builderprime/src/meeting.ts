import {
  type AccountId,
  type CalendarEventId,
  IntegrationError,
  PermanentError,
  type SmallAddress,
  type TerrosClient,
  wrapConnectHandler,
} from '@terros-inc/sdk'
import {
  builderPrimeRequest,
  isOn,
  isRecord,
  requireSecret,
  type ScriptConfig,
  type Secrets,
  text,
  toBaseUrl,
  toId,
} from './builderprime.ts'
import { ensureLead, lookup } from './lead.ts'

type Rep = { userId?: string; firstName?: string; lastName?: string; email?: string }

type EventData = {
  id: CalendarEventId
  title: string
  /** ISO date-time with offset. */
  eventDate: string
  /** Minutes. */
  duration: number
  sourceId?: string
  /** The reason the event did not occur, when set; otherwise the account's workflow name. */
  status?: string
  note?: string
  address?: Partial<SmallAddress>
  attendee?: Rep
  owner?: Rep
  account?: { accountId: AccountId }
}

export type EventWebhook =
  | { entity: 'Event'; action: 'add' | 'update'; data: EventData }
  // The backend deletes the event and sends only its id and sourceId.
  | { entity: 'Event'; action: 'remove'; data: { id: CalendarEventId; sourceId?: string } }

type Terros = Pick<TerrosClient, 'account' | 'calendar'>

export const handler = wrapConnectHandler<EventWebhook, void, ScriptConfig>(async (input, client) => {
  await syncMeeting(
    input.context.payload,
    client,
    input.context.config.scriptConfig,
    input.context.config.secrets as Secrets
  )
})

// A Terros event's sourceId holds the Builder Prime meeting ID. While a meeting is being created it holds this
// marker instead, so a run triggered by that write, or racing it, does not create a second meeting.
const MARKER_PREFIX = 'pending:'
const MARKER_TTL_MS = 60_000

export async function syncMeeting(
  payload: EventWebhook,
  terros: Terros,
  config: ScriptConfig,
  secrets: Secrets
): Promise<void> {
  if (isOn(config.disabled)) {
    console.log(`Builder Prime Meeting Sync is disabled, skipping Terros event ${payload.data.id}`)
    return
  }
  const baseUrl = toBaseUrl(config.subdomain)
  const apiKey = requireSecret(secrets, 'meetingsApiKey')
  const dryRun = isOn(config.dryRun)
  const meetings = (path: string, body: Record<string, unknown>): Promise<unknown> =>
    builderPrimeRequest(baseUrl, path, body, { 'x-api-key': apiKey })

  const cancel = async (meetingId: number): Promise<void> => {
    if (dryRun) {
      console.log(`DRY RUN: would cancel Builder Prime meeting ${meetingId} for Terros event ${payload.data.id}`)
      return
    }
    // Builder Prime has no meeting delete, so a removed appointment is cancelled.
    await meetings(`/api/meetings/v1/${meetingId}`, { isMeetingCancelled: true })
    console.log(`Cancelled Builder Prime meeting ${meetingId} for Terros event ${payload.data.id}`)
  }

  if (payload.action === 'remove') {
    const meetingId = toId(payload.data.sourceId)
    if (meetingId === undefined) {
      console.log(`Skipping removed Terros event ${payload.data.id}: it has no Builder Prime meeting`)
      return
    }
    await cancel(meetingId)
    return
  }

  const event = payload.data
  // The payload can be older than the event, and is stale on a retry: the stored sourceId decides.
  const { event: stored } = await terros.calendar.event.get({ eventId: event.id })
  const meetingId = toId(stored.sourceId)

  if (isCancelled(event.status)) {
    if (meetingId === undefined) {
      console.log(`Skipping cancelled Terros event ${event.id}: it has no Builder Prime meeting`)
      return
    }
    await cancel(meetingId)
    return
  }

  if (meetingId !== undefined) {
    const update = toMeeting(event, config)
    if (dryRun) {
      console.log(`DRY RUN: would update Builder Prime meeting ${meetingId} with ${Object.keys(update).join(', ')}`)
      return
    }
    await meetings(`/api/meetings/v1/${meetingId}`, update)
    console.log(`Updated Builder Prime meeting ${meetingId} for Terros event ${event.id}`)
    return
  }

  if (isFreshMarker(stored.sourceId, Date.now())) {
    // Usually the echo of this script's own marker write, which carries no change of its own.
    console.log(`Skipping Terros event ${event.id}: its Builder Prime meeting is being created`)
    return
  }
  if (!event.account) {
    console.log(`Skipping Terros event ${event.id}: no linked account`)
    return
  }

  const { account } = await terros.account.get({ accountId: event.account.accountId })
  const clientOpportunityId = await ensureLead(
    terros,
    {
      accountId: account.accountId,
      stageName: account.workflowStageName,
      resident: account.resident,
      address: account.location,
      owner: account.owner,
      closer: account.closer,
      customFieldMap: account.customFields,
    },
    account.externalLeadId,
    config,
    secrets,
    baseUrl
  )
  const meeting = toMeeting(event, config, { clientOpportunityId })
  if (dryRun) {
    console.log(
      `DRY RUN: would create a Builder Prime meeting for Terros event ${event.id} with ${Object.keys(meeting).join(', ')}`
    )
    return
  }

  // Claim the event before the POST and read it back so a run that lost a race backs off. The event API has no
  // compare-and-set, so this narrows the window rather than closing it.
  const marker = `${MARKER_PREFIX}${Date.now()}:${crypto.randomUUID().slice(0, 8)}`
  await terros.calendar.event.update({ event: { eventId: event.id, sourceId: marker } })
  const { event: claimed } = await terros.calendar.event.get({ eventId: event.id })
  if (claimed.sourceId !== marker) {
    console.log(`Skipping Terros event ${event.id}: another run is creating its Builder Prime meeting`)
    return
  }

  let created: unknown
  try {
    created = await meetings('/api/meetings/v1', meeting)
  } catch (error) {
    // A retryable failure clears the marker so the retry can create the meeting. A refusal keeps it: clearing is an
    // event change that would trigger this script again and repeat the refusal without end. It expires on its own.
    if (!(error instanceof IntegrationError)) {
      await terros.calendar.event.update({ event: { eventId: event.id, sourceId: '' } })
    }
    throw error
  }
  const createdId = toId(isRecord(created) && isRecord(created.data) ? created.data.id : undefined)
  if (createdId === undefined) {
    throw new PermanentError(
      `Builder Prime accepted the meeting for Terros event ${event.id} but returned no meeting ID; set the event ` +
        'sourceId to the meeting ID from Builder Prime so later changes update it.'
    )
  }
  await terros.calendar.event.update({ event: { eventId: event.id, sourceId: String(createdId) } })
  console.log(`Created Builder Prime meeting ${createdId} for Terros event ${event.id}`)
}

function isFreshMarker(sourceId: string | undefined, now: number): boolean {
  if (!sourceId?.startsWith(MARKER_PREFIX)) return false
  const markedAt = Number(sourceId.slice(MARKER_PREFIX.length).split(':')[0])
  return Number.isFinite(markedAt) && now - markedAt < MARKER_TTL_MS
}

function isCancelled(status: string | undefined): boolean {
  return /\bcancell?ed\b/i.test(status ?? '')
}

const QUARTER_HOUR_MS = 15 * 60_000

/**
 * Builder Prime only accepts times on exact quarter hours. The start rounds to the nearest quarter hour and the
 * duration to the nearest whole quarter hours, at least one when the event has any duration, so the end never falls
 * before the start and a short appointment never collapses to zero length.
 */
export function toMeetingTimes(
  eventDate: string,
  durationMinutes: number
): { startDateTime: number; endDateTime: number } {
  const start = new Date(eventDate).getTime()
  if (!Number.isFinite(start) || !Number.isFinite(durationMinutes) || durationMinutes < 0) {
    throw new PermanentError(`Invalid event date ${eventDate} or duration ${durationMinutes}`)
  }
  const startDateTime = Math.round(start / QUARTER_HOUR_MS) * QUARTER_HOUR_MS
  const quarters = durationMinutes > 0 ? Math.max(1, Math.round(durationMinutes / 15)) : 0
  return { startDateTime, endDateTime: startDateTime + quarters * QUARTER_HOUR_MS }
}

export function toMeeting(
  event: EventData,
  config: ScriptConfig,
  create?: { clientOpportunityId?: number }
): Record<string, unknown> {
  const meeting: Record<string, unknown> = {
    // Title is required on create; on update an empty one would clear it.
    title: text(event.title) ?? (create ? 'Appointment' : undefined),
    ...toMeetingTimes(event.eventDate, event.duration),
    clientOpportunityId: create?.clientOpportunityId,
    description: text(event.note),
    location: toLocation(event.address),
    employee: toEmployee(event.attendee ?? event.owner, config.employeeMappings),
    meetingTypeId: toId(config.defaultMeetingTypeId),
  }
  return Object.fromEntries(Object.entries(meeting).filter(([, value]) => value !== undefined))
}

function toLocation(address: Partial<SmallAddress> | undefined): string | undefined {
  if (!address) return undefined
  const region = [text(address.countrySubd), text(address.postal1)].filter(Boolean).join(' ')
  const parts = [text(address.line1), text(address.line2), text(address.locality), text(region)].filter(Boolean)
  return text(address.oneLine) ?? text(parts.join(', '))
}

// employeeMappings keys are a Terros rep email or user ID; a numeric value is a Builder Prime employee ID and any
// other value an employee email. Without a mapping the rep's own email and name are sent for Builder Prime to match.
function toEmployee(
  rep: Rep | undefined,
  mappings: Record<string, string> | undefined
): Record<string, string | number | undefined> | undefined {
  if (!rep) return undefined
  const mapped = lookup(mappings, rep.email) ?? lookup(mappings, rep.userId)
  if (mapped) {
    const id = toId(mapped)
    return id === undefined ? { emailAddress: mapped } : { id }
  }
  const employee = {
    emailAddress: text(rep.email),
    firstName: text(rep.firstName),
    lastName: text(rep.lastName),
  }
  const filled = Object.fromEntries(Object.entries(employee).filter(([, value]) => value !== undefined))
  return Object.keys(filled).length ? filled : undefined
}
