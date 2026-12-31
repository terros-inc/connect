import {
  type CalendarEventDataWithDetails,
  type CalendarEventId,
  IntegrationError,
  type TerrosClient,
  wrapConnectHandler,
} from '@terros-inc/sdk'
import {
  type AcuityAppointment,
  eventIdFromNotes,
  getAppointment,
  isCanceled,
  isOn,
  isTerrosNotFound,
  parseAcuityDatetime,
  type Secrets,
  toId,
} from './acuity.ts'

type ScriptConfig = {
  calendarId: string
  appointmentStageMappings?: Record<string, string>
  dryRun?: boolean | string
}

// Acuity's notification names only the appointment, as the form fields action, id, calendarID and appointmentTypeID.
export type AcuityWebhook = {
  action?: string
  id?: string | number
  calendarID?: string | number
}

type Terros = Pick<TerrosClient, 'account' | 'calendar'>

type Change = 'scheduled' | 'rescheduled' | 'canceled'

const changes: readonly string[] = ['scheduled', 'rescheduled', 'canceled'] satisfies Change[]

// Every write below sets a value rather than applying a delta, so a redelivered webhook repeats the same write.
export async function applyWebhook(
  payload: AcuityWebhook,
  terros: Terros,
  config: ScriptConfig,
  secrets: Secrets
): Promise<void> {
  const calendarId = toId(config.calendarId)
  if (calendarId === undefined) throw new IntegrationError('Acuity calendarId is required and must be a number')
  // Acuity's dynamic webhooks are named appointment.scheduled; the documentation does not say which spelling the
  // delivered action carries, so both are accepted.
  const action = payload.action?.replace(/^appointment\./, '')
  if (!action || !changes.includes(action)) {
    console.log(`Skipping Acuity webhook action ${payload.action ?? '(none)'}: only ${changes.join(', ')} are handled`)
    return
  }
  const appointmentId = toId(payload.id)
  if (appointmentId === undefined) {
    console.log(`Skipping Acuity ${action} webhook: it has no appointment id`)
    return
  }
  // Webhooks are account-wide, so another calendar's appointments reach every install.
  if (payload.calendarID !== undefined && String(payload.calendarID) !== String(calendarId)) {
    console.log(
      `Skipping Acuity appointment ${appointmentId}: calendar ${payload.calendarID} is not configured calendar ${calendarId}`
    )
    return
  }
  // Acuity can redeliver an older notification after a newer change was applied, so apply the appointment as Acuity
  // has it now rather than as the action describes it: a canceled appointment stays canceled.
  const appointment = await getAppointment(secrets, appointmentId)
  if (!appointment) {
    console.log(`Skipping Acuity appointment ${appointmentId}: Acuity no longer has it`)
    return
  }
  if (String(appointment.calendarID) !== String(calendarId)) {
    console.log(
      `Skipping Acuity appointment ${appointmentId}: it is on calendar ${appointment.calendarID}, not configured calendar ${calendarId}`
    )
    return
  }
  const event = await findLinkedEvent(terros, appointment)
  if (!event) return

  const change: Change = isCanceled(appointment) ? 'canceled' : (action as Change)
  const dryRun = isOn(config.dryRun)
  const stage = config.appointmentStageMappings?.[change]?.trim()

  // The stage moves before the event is removed: a retry after a failed removal repeats the stage write, but once the
  // event is gone nothing is left to find the account.
  if (stage && event.accountId) {
    if (dryRun) {
      console.log(`DRY RUN: would move ${event.accountId} to ${stage} for ${change} on ${event.eventId}`)
    } else {
      // No lastActionDate: the payload has no timestamp, and Date.now() would move it on every redelivery.
      await terros.account.upsert({
        requestType: 'update',
        account: { accountId: event.accountId, workflowTarget: stage },
      })
      console.log(`Moved ${event.accountId} to ${stage} for ${change} on ${event.eventId}`)
    }
  } else if (stage) {
    console.log(`${change} for ${event.eventId}: the event has no linked account, so its stage is unchanged`)
  }

  if (change === 'canceled') {
    if (dryRun) {
      console.log(`DRY RUN: would remove ${event.eventId} for canceled Acuity appointment ${appointment.id}`)
      return
    }
    await terros.calendar.event.remove({ eventId: event.eventId })
    console.log(`Removed ${event.eventId} for canceled Acuity appointment ${appointment.id}`)
    return
  }
  await moveEvent(terros, event, appointment, dryRun)
}

async function moveEvent(
  terros: Terros,
  event: CalendarEventDataWithDetails,
  appointment: AcuityAppointment,
  dryRun: boolean
): Promise<void> {
  const start = parseAcuityDatetime(appointment.datetime)
  const duration = Number(appointment.duration)
  if (start === undefined) throw new Error(`Acuity appointment ${appointment.id} has an invalid datetime`)

  // Only the fields that differ, because Terros rejects any explicit duration under 1 minute: resending an unchanged
  // zero-duration event's duration would fail the move, and Acuity would retry it.
  const time: { eventDate?: number; duration?: number } = {}
  if (start !== event.eventDate) time.eventDate = start
  if (Number.isFinite(duration) && duration >= 1 && duration !== event.duration) time.duration = duration
  // Also stops the echo of Acuity Appointment Sync's own write, which reports the time Terros already has.
  if (!Object.keys(time).length) {
    console.log(`${event.eventId} already matches Acuity appointment ${appointment.id}'s time, skipping`)
    return
  }
  if (dryRun) {
    console.log(
      `DRY RUN: would move ${event.eventId} to ${JSON.stringify(time)} from Acuity appointment ${appointment.id}`
    )
    return
  }
  // update, not upsert: if the Terros event was removed since it was read, a reschedule must not recreate it.
  try {
    await terros.calendar.event.update({ event: { eventId: event.eventId, ...time } })
  } catch (error) {
    if (!isTerrosNotFound(error)) throw error
    console.log(`Skipping Acuity appointment ${appointment.id}: ${event.eventId} was removed from Terros`)
    return
  }
  console.log(`Moved ${event.eventId} to ${JSON.stringify(time)} from Acuity appointment ${appointment.id}`)
}

// Finds the Terros event whose ID Acuity Appointment Sync wrote into the appointment's notes. It never creates one: an
// appointment a client booked in Acuity alone is skipped. The event must also point back at the appointment, so an
// edited or copied note cannot move someone else's event.
async function findLinkedEvent(
  terros: Terros,
  appointment: AcuityAppointment
): Promise<CalendarEventDataWithDetails | undefined> {
  const eventId = eventIdFromNotes(appointment.notes)
  if (eventId) {
    try {
      const { event } = await terros.calendar.event.get({ eventId: eventId as CalendarEventId })
      if (event.sourceId === String(appointment.id)) return event
    } catch (error) {
      if (!isTerrosNotFound(error)) throw error
    }
  }
  console.log(`Skipping Acuity appointment ${appointment.id}: no Terros event is linked to it`)
}

export const handler = wrapConnectHandler<AcuityWebhook, void, ScriptConfig>(async (input, client) => {
  await applyWebhook(
    input.context.payload,
    client,
    input.context.config.scriptConfig,
    input.context.config.secrets as Secrets
  )
})
