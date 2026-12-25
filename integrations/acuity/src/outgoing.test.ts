import { afterEach, describe, expect, it, vi } from 'vitest'
import { fakeTerros, installAcuity, secrets } from './fakeAcuity.ts'
import { type CalendarEventWebhook, syncAppointment } from './outgoing.ts'

afterEach(() => vi.unstubAllGlobals())

const config = { calendarId: '42', appointmentTypeId: '7' }
const resident = { firstName: 'Pat', lastName: 'Example', phone: '+15555550100', email: 'user@example.test' }
const stored = {
  eventId: 'Event.example',
  title: 'Consultation',
  eventDate: Date.parse('2026-12-28T10:00:00-08:00'),
  accountId: 'Account.example',
}
const movedDate = Date.parse('2026-12-29T09:30:00-08:00')

// The payload names only the event: the run reads everything else from the stored event, which is never older.
const event = (): CalendarEventWebhook => ({ entity: 'Event', action: 'update', data: { id: 'Event.example' } })
const removed = (sourceId?: string): CalendarEventWebhook => ({
  entity: 'Event',
  action: 'remove',
  data: { id: 'Event.example', ...(sourceId ? { sourceId } : {}) },
})
const booked = { id: 9001, calendarID: 42, datetime: '2026-12-28T10:00:00-0800', notes: 'Terros event: Event.example' }

describe('creating an Acuity appointment from a Terros event', () => {
  it('books the resident on the configured calendar and links the event to the appointment', async () => {
    const acuity = installAcuity()
    const terros = fakeTerros([stored], resident)

    await syncAppointment(event(), terros.client, config, secrets)

    expect(acuity.writes()).toEqual([
      {
        method: 'POST',
        path: '/appointments',
        query: { admin: 'true', noEmail: 'true' },
        body: {
          datetime: '2026-12-28T18:00:00+0000',
          appointmentTypeID: 7,
          calendarID: 42,
          firstName: 'Pat',
          lastName: 'Example',
          phone: '+15555550100',
          email: 'user@example.test',
          notes: 'Terros event: Event.example\nConsultation',
        },
      },
    ])
    expect(terros.events.get('Event.example')?.sourceId).toBe('9001')
  })

  // The write that stores the appointment ID fires this script again; without the stored ID deciding, each run would
  // book a second appointment for the same event.
  it('does not book a second appointment when the run that stored the appointment ID is followed by another', async () => {
    const acuity = installAcuity()
    const terros = fakeTerros([stored], resident)
    await syncAppointment(event(), terros.client, config, secrets)

    await syncAppointment(event(), terros.client, config, secrets)

    expect(acuity.writes().map(({ method, path }) => `${method} ${path}`)).toEqual(['POST /appointments'])
  })

  it('lets Acuity email the client only when sendEmails is on', async () => {
    const acuity = installAcuity()

    await syncAppointment(event(), fakeTerros([stored], resident).client, { ...config, sendEmails: 'true' }, secrets)

    expect(acuity.writes()[0]?.query).toEqual({ admin: 'true' })
  })

  it('splits a single name field into first and last name', async () => {
    const acuity = installAcuity()
    const terros = fakeTerros([stored], { name: 'Pat Q Example' })

    await syncAppointment(event(), terros.client, config, secrets)

    expect(acuity.writes()[0]?.body).toMatchObject({ firstName: 'Pat', lastName: 'Q Example' })
  })

  it('skips an event whose account has no resident name or no account', async () => {
    const acuity = installAcuity()

    await syncAppointment(event(), fakeTerros([stored], { firstName: 'Pat' }).client, config, secrets)
    await syncAppointment(event(), fakeTerros([{ ...stored, accountId: undefined }], resident).client, config, secrets)

    expect(acuity.requests).toEqual([])
  })

  it('does not book while another run holds the creation marker', async () => {
    const acuity = installAcuity()
    const terros = fakeTerros([{ ...stored, sourceId: `pending:${Date.now()}:abcd1234` }], resident)

    await syncAppointment(event(), terros.client, config, secrets)

    expect(acuity.requests).toEqual([])
  })

  // GoHighLevel and Builder Prime keep their own IDs in sourceId; booking here would overwrite that link.
  it('leaves an event linked to another app alone, but books again over an expired creation marker', async () => {
    const acuity = installAcuity()
    const foreign = fakeTerros([{ ...stored, sourceId: 'ghl-appointment-77' }], resident)
    await syncAppointment(event(), foreign.client, config, secrets)
    expect(acuity.requests).toEqual([])
    expect(foreign.events.get('Event.example')?.sourceId).toBe('ghl-appointment-77')

    const expired = fakeTerros([{ ...stored, sourceId: `pending:${Date.now() - 120_000}:abcd1234` }], resident)
    await syncAppointment(event(), expired.client, config, secrets)
    expect(expired.events.get('Event.example')?.sourceId).toBe('9001')
  })

  // A 5xx may pass on retry, so the marker must not block it; a refusal would repeat, and clearing the marker would
  // trigger this script again without end.
  it('frees the event for a retry after a server error but not after a refusal', async () => {
    installAcuity([], () => new Response('', { status: 503 }))
    const retryable = fakeTerros([stored], resident)
    await expect(syncAppointment(event(), retryable.client, config, secrets)).rejects.toThrow(/503/)
    expect(retryable.events.get('Event.example')?.sourceId).toBe('')

    installAcuity([], () =>
      Response.json({ status_code: 400, error: 'not_available', message: 'Taken' }, { status: 400 })
    )
    const refused = fakeTerros([stored], resident)
    await expect(syncAppointment(event(), refused.client, config, secrets)).rejects.toThrow(/not_available: Taken/)
    expect(refused.events.get('Event.example')?.sourceId).toMatch(/^pending:/)
  })

  it('requires the appointment type only when it must book', async () => {
    installAcuity([booked])
    const linked = fakeTerros([{ ...stored, sourceId: '9001' }], resident)
    await expect(syncAppointment(event(), linked.client, { calendarId: '42' }, secrets)).resolves.toBeUndefined()

    await expect(
      syncAppointment(event(), fakeTerros([stored], resident).client, { calendarId: '42' }, secrets)
    ).rejects.toThrow(/appointmentTypeId/)
  })
})

describe('rescheduling an Acuity appointment', () => {
  const linked = { ...stored, sourceId: '9001' }

  // A retried run carries the payload of an older save; reading the payload's time would move the appointment back.
  it('moves the appointment to the stored event’s time without changing its calendar', async () => {
    const acuity = installAcuity([booked])

    await syncAppointment(event(), fakeTerros([{ ...linked, eventDate: movedDate }]).client, config, secrets)

    expect(acuity.writes()).toEqual([
      {
        method: 'PUT',
        path: '/appointments/9001/reschedule',
        query: { admin: 'true', noEmail: 'true' },
        body: { datetime: '2026-12-29T17:30:00+0000' },
      },
    ])
  })

  // Acuity Appointment Webhook's own write and Acuity's offset spelling (-0800, no colon) report the time Terros has.
  it('does not write when Acuity already has the event’s time', async () => {
    const acuity = installAcuity([booked])

    await syncAppointment(event(), fakeTerros([linked]).client, config, secrets)

    expect(acuity.writes()).toEqual([])
  })

  it('leaves a canceled appointment, a missing one and another calendar’s alone', async () => {
    const moved = event()
    const movedEvent = { ...linked, eventDate: movedDate }
    const canceled = installAcuity([{ ...booked, noShow: false }])
    await syncAppointment(moved, fakeTerros([movedEvent]).client, config, secrets)
    const missing = installAcuity([])
    await syncAppointment(moved, fakeTerros([movedEvent]).client, config, secrets)
    const other = installAcuity([{ ...booked, calendarID: 43 }])
    await syncAppointment(moved, fakeTerros([movedEvent]).client, config, secrets)

    expect([canceled, missing, other].flatMap((acuity) => acuity.writes())).toEqual([])
  })
})

describe('canceling an Acuity appointment', () => {
  it('cancels the appointment of a removed event', async () => {
    const acuity = installAcuity([booked])

    await syncAppointment(removed('9001'), fakeTerros([]).client, config, secrets)

    expect(acuity.writes()).toEqual([
      { method: 'PUT', path: '/appointments/9001/cancel', query: { admin: 'true', noEmail: 'true' }, body: {} },
    ])
  })

  it('does nothing for an event that was never booked, or an appointment already canceled', async () => {
    const acuity = installAcuity([{ ...booked, noShow: false }])

    await syncAppointment(removed(), fakeTerros([]).client, config, secrets)
    await syncAppointment(removed('9001'), fakeTerros([]).client, config, secrets)

    expect(acuity.writes()).toEqual([])
  })
})

describe('dryRun', () => {
  it('logs without booking, moving, canceling or claiming the event', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const acuity = installAcuity([booked])
    const dry = { ...config, dryRun: true }
    const unbooked = fakeTerros([stored], resident)
    const linked = fakeTerros([{ ...stored, sourceId: '9001', eventDate: movedDate }])

    await syncAppointment(event(), unbooked.client, dry, secrets)
    await syncAppointment(event(), linked.client, dry, secrets)
    await syncAppointment(removed('9001'), linked.client, dry, secrets)

    expect(acuity.writes()).toEqual([])
    expect(unbooked.calls.calendar.event.update).not.toHaveBeenCalled()
    expect(log.mock.calls.map(([line]) => String(line))).toEqual([
      expect.stringContaining('DRY RUN: would create an Acuity appointment on calendar 42'),
      expect.stringContaining('DRY RUN: would move Acuity appointment 9001'),
      expect.stringContaining('DRY RUN: would cancel Acuity appointment 9001'),
    ])
    log.mockRestore()
  })
})
