import { afterEach, describe, expect, it, vi } from 'vitest'
import { fakeTerros, installAcuity, secrets } from './fakeAcuity.ts'
import { applyWebhook } from './incoming.ts'

afterEach(() => vi.unstubAllGlobals())

const config = {
  calendarId: '42',
  appointmentStageMappings: { scheduled: 'Stage.booked', rescheduled: 'Stage.moved', canceled: 'Stage.canceled' },
}
const event = {
  eventId: 'Event.example',
  accountId: 'Account.example',
  sourceId: '9001',
  eventDate: Date.parse('2026-12-28T18:00:00Z'),
  duration: 60,
}
// Acuity writes the offset without a colon; this is 2026-12-29 17:30 UTC.
const appointment = {
  id: 9001,
  calendarID: 42,
  datetime: '2026-12-29T09:30:00-0800',
  duration: '45',
  notes: 'Terros event: Event.example\nConsultation',
}
const webhook = (action: string, extra: Record<string, unknown> = {}) => ({
  action,
  id: '9001',
  calendarID: '42',
  appointmentTypeID: '7',
  ...extra,
})
const stageMoves = (terros: ReturnType<typeof fakeTerros>) =>
  terros.calls.account.upsert.mock.calls.map(([call]: any[]) => call.account.workflowTarget)

describe('Acuity rescheduled', () => {
  it('moves the linked Terros event to the appointment’s time and duration and applies the mapped stage', async () => {
    installAcuity([appointment])
    const terros = fakeTerros([event])

    await applyWebhook(webhook('rescheduled'), terros.client, config, secrets)

    expect(terros.events.get('Event.example')).toMatchObject({
      eventDate: Date.parse('2026-12-29T17:30:00Z'),
      duration: 45,
    })
    expect(stageMoves(terros)).toEqual(['Stage.moved'])
  })

  // The echo of Acuity Appointment Sync's own reschedule reports the time Terros already has.
  it('changes no event time when Terros already has the appointment’s time', async () => {
    installAcuity([appointment])
    const terros = fakeTerros([{ ...event, eventDate: Date.parse('2026-12-29T17:30:00Z'), duration: 45 }])

    await applyWebhook(webhook('rescheduled'), terros.client, config, secrets)

    expect(terros.calls.calendar.event.update).not.toHaveBeenCalled()
  })

  it('keeps the duration Terros has when Acuity reports less than a minute', async () => {
    installAcuity([{ ...appointment, duration: 0 }])
    const terros = fakeTerros([event])

    await applyWebhook(webhook('rescheduled'), terros.client, config, secrets)

    expect(terros.calls.calendar.event.update).toHaveBeenCalledWith({
      event: { eventId: 'Event.example', eventDate: Date.parse('2026-12-29T17:30:00Z') },
    })
  })
})

describe('Acuity dynamic webhook action names', () => {
  // The README subscribes to appointment.rescheduled and the documentation does not say which spelling is delivered.
  it('handles an action spelled appointment.rescheduled like rescheduled', async () => {
    installAcuity([appointment])
    const terros = fakeTerros([event])

    await applyWebhook(webhook('appointment.rescheduled'), terros.client, config, secrets)

    expect(terros.events.get('Event.example')?.eventDate).toBe(Date.parse('2026-12-29T17:30:00Z'))
    expect(stageMoves(terros)).toEqual(['Stage.moved'])
  })
})

describe('Acuity scheduled', () => {
  it('moves the linked account to the mapped stage', async () => {
    installAcuity([{ ...appointment, datetime: '2026-12-28T10:00:00-0800', duration: 60 }])
    const terros = fakeTerros([event])

    await applyWebhook(webhook('scheduled'), terros.client, config, secrets)

    expect(terros.calls.account.upsert).toHaveBeenCalledWith({
      requestType: 'update',
      account: { accountId: 'Account.example', workflowTarget: 'Stage.booked' },
    })
  })

  it('keeps the account stage when no stage is mapped', async () => {
    installAcuity([{ ...appointment, datetime: '2026-12-28T10:00:00-0800', duration: 60 }])
    const terros = fakeTerros([event])

    await applyWebhook(
      webhook('scheduled'),
      terros.client,
      { calendarId: '42', appointmentStageMappings: { scheduled: ' ' } },
      secrets
    )

    expect(terros.calls.account.upsert).not.toHaveBeenCalled()
  })
})

describe('Acuity canceled', () => {
  it('moves the account to the mapped stage, then removes the linked event', async () => {
    installAcuity([{ ...appointment, noShow: false }])
    const terros = fakeTerros([event])

    await applyWebhook(webhook('canceled'), terros.client, config, secrets)

    expect(stageMoves(terros)).toEqual(['Stage.canceled'])
    expect(terros.calls.calendar.event.remove).toHaveBeenCalledWith({ eventId: 'Event.example' })
    expect(terros.events.has('Event.example')).toBe(false)
  })

  // Acuity can redeliver an older notification after a cancellation; acting on the action alone would move the event
  // of a canceled appointment.
  it('treats a late scheduled delivery for a canceled appointment as canceled', async () => {
    installAcuity([{ ...appointment, noShow: false }])
    const terros = fakeTerros([event])

    await applyWebhook(webhook('scheduled'), terros.client, config, secrets)

    expect(stageMoves(terros)).toEqual(['Stage.canceled'])
    expect(terros.events.has('Event.example')).toBe(false)
  })

  // A cancel that started in Terros has already removed the event, so its echo has nothing to find.
  it('does nothing when the event was already removed from Terros', async () => {
    installAcuity([{ ...appointment, noShow: false }])
    const terros = fakeTerros([])

    await applyWebhook(webhook('canceled'), terros.client, config, secrets)

    expect(terros.calls.account.upsert).not.toHaveBeenCalled()
    expect(terros.calls.calendar.event.remove).not.toHaveBeenCalled()
  })
})

describe('deliveries that change nothing in Terros', () => {
  const unchanged = async (payload: Record<string, unknown>, appointments: any[], events: any[] = [event]) => {
    installAcuity(appointments)
    const terros = fakeTerros(events)
    await applyWebhook(payload, terros.client, config, secrets)
    return [terros.calls.account.upsert, terros.calls.calendar.event.update, terros.calls.calendar.event.remove]
  }

  it.each([
    ['an action Acuity sends but this app does not handle', webhook('changed'), [appointment]],
    ['another calendar’s webhook', webhook('canceled', { calendarID: '43' }), [{ ...appointment, noShow: false }]],
    ['an appointment Acuity no longer has', webhook('canceled'), []],
    [
      'an appointment booked in Acuity alone',
      webhook('canceled'),
      [{ ...appointment, notes: 'Phone booking', noShow: false }],
    ],
    [
      'a note naming an event that points at another appointment',
      webhook('canceled'),
      [{ ...appointment, id: 9002, noShow: false }],
    ],
  ])('skips %s', async (_name, payload, appointments) => {
    const calls = await unchanged(
      { ...payload, ...(appointments[0] ? { id: String(appointments[0].id) } : {}) },
      appointments
    )

    for (const call of calls) expect(call).not.toHaveBeenCalled()
  })
})

describe('dryRun', () => {
  it('logs the stage move, time change and removal without writing them', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    installAcuity([appointment])
    const terros = fakeTerros([event])

    await applyWebhook(webhook('rescheduled'), terros.client, { ...config, dryRun: 'true' }, secrets)
    installAcuity([{ ...appointment, noShow: false }])
    await applyWebhook(webhook('canceled'), terros.client, { ...config, dryRun: true }, secrets)

    expect(terros.calls.account.upsert).not.toHaveBeenCalled()
    expect(terros.calls.calendar.event.update).not.toHaveBeenCalled()
    expect(terros.calls.calendar.event.remove).not.toHaveBeenCalled()
    expect(log.mock.calls.map(([line]) => String(line))).toEqual([
      expect.stringContaining('DRY RUN: would move Account.example to Stage.moved'),
      expect.stringContaining('DRY RUN: would move Event.example to'),
      expect.stringContaining('DRY RUN: would move Account.example to Stage.canceled'),
      expect.stringContaining('DRY RUN: would remove Event.example'),
    ])
    log.mockRestore()
  })
})
