import { afterEach, beforeEach, vi } from 'vitest'
import { fakeTerros, installBuilderPrime } from './fakeBuilderPrime.ts'
import { syncMeeting, toMeetingTimes, type EventWebhook } from './meeting.ts'

const secrets = { leadsSecretKey: 'example-leads-secret', meetingsApiKey: 'example-meetings-key' }
const config = { subdomain: 'acme.builderprime.com', defaultMeetingTypeId: '7' }

// The Event webhook as Terros sends it, with synthetic values.
const add: EventWebhook = {
  entity: 'Event',
  action: 'add',
  data: {
    id: 'Event.example',
    title: 'Solar consultation',
    eventDate: '2026-09-01T09:07:00.000-05:00',
    duration: 50,
    status: 'Sales',
    note: 'Bring the roof report',
    attendee: { userId: 'U.closer', firstName: 'Casey', lastName: 'Closer', email: 'closer@example.test' },
    owner: { userId: 'U.example', firstName: 'Sam', lastName: 'Setter', email: 'setter@example.test' },
    address: { line1: '123 Example St', locality: 'Austin', countrySubd: 'TX', postal1: '78701' },
    account: { accountId: 'Account.example' },
  },
}
// The stored account as account/get returns it.
const account = {
  accountId: 'Account.example',
  workflowStageName: 'Appointment Set',
  resident: { firstName: 'Pat', lastName: 'Example', email: 'user@example.test' },
  location: { line1: '123 Example St', locality: 'Austin', countrySubd: 'TX', postal1: '78701' },
  statusHistory: [],
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

// Prevents: a meeting created without its lead, off the quarter-hour grid, or not linked for later updates.
test('add creates the lead first, then a quarter-hour meeting, and stores both IDs', async () => {
  const requests = installBuilderPrime()
  const terros = fakeTerros(account, { eventId: 'Event.example' })

  await syncMeeting(add, terros.client, config, secrets)

  expect(requests.map(({ path }) => path)).toEqual(['/api/clients/v1', '/api/meetings/v1'])
  expect(requests[1]?.headers['x-api-key']).toBe('example-meetings-key')
  expect(requests[1]?.body).toEqual({
    title: 'Solar consultation',
    startDateTime: Date.parse('2026-09-01T14:00:00.000Z'),
    endDateTime: Date.parse('2026-09-01T14:45:00.000Z'),
    clientOpportunityId: 501,
    description: 'Bring the roof report',
    location: '123 Example St, Austin, TX 78701',
    employee: { emailAddress: 'closer@example.test', firstName: 'Casey', lastName: 'Closer' },
    meetingTypeId: 7,
  })
  expect(terros.accounts.get('Account.example')?.externalLeadId).toBe('501')
  expect(terros.events.get('Event.example')?.sourceId).toBe('9001')
})

// Prevents: an edit or the echo of the stored meeting ID creating a second meeting instead of modifying the first.
test('update modifies the stored meeting and never creates one', async () => {
  const requests = installBuilderPrime()
  const terros = fakeTerros({ ...account, externalLeadId: '501' }, { eventId: 'Event.example', sourceId: '9001' })

  await syncMeeting(
    { ...add, action: 'update', data: { ...add.data, eventDate: '2026-09-01T10:00:00.000-05:00' } },
    terros.client,
    { ...config, employeeMappings: { 'closer@example.test': '42' } },
    secrets
  )

  expect(requests).toHaveLength(1)
  expect(requests[0]?.path).toBe('/api/meetings/v1/9001')
  expect(requests[0]?.body).toMatchObject({
    startDateTime: Date.parse('2026-09-01T15:00:00.000Z'),
    endDateTime: Date.parse('2026-09-01T15:45:00.000Z'),
    employee: { id: 42 },
  })
  expect(requests[0]?.body).not.toHaveProperty('clientOpportunityId')
})

// Prevents: a deleted appointment staying active in Builder Prime, which has no delete endpoint.
test('remove cancels the stored meeting, and does nothing without one', async () => {
  const requests = installBuilderPrime()
  const terros = fakeTerros(account)

  await syncMeeting(
    { entity: 'Event', action: 'remove', data: { id: 'Event.example', sourceId: '9001' } },
    terros.client,
    config,
    secrets
  )
  await syncMeeting({ entity: 'Event', action: 'remove', data: { id: 'Event.other' } }, terros.client, config, secrets)

  expect(requests).toEqual([
    { path: '/api/meetings/v1/9001', headers: expect.any(Object), body: { isMeetingCancelled: true } },
  ])
})

test('dry run creates neither the lead nor the meeting', async () => {
  const requests = installBuilderPrime()
  const terros = fakeTerros(account, { eventId: 'Event.example' })

  await syncMeeting(add, terros.client, { ...config, dryRun: true }, secrets)

  expect(requests).toHaveLength(0)
  expect(terros.client.account.update).not.toHaveBeenCalled()
  expect(terros.client.calendar.event.update).not.toHaveBeenCalled()
})

// Prevents: Builder Prime rejecting times off the quarter hour, or an end before the start.
test.each([
  ['2026-09-01T09:07:00Z', 50, '09:00', '09:45'],
  ['2026-09-01T09:08:00Z', 60, '09:15', '10:15'],
  ['2026-09-01T09:00:00Z', 5, '09:00', '09:15'],
  ['2026-09-01T09:00:00Z', 0, '09:00', '09:00'],
  ['2026-09-01T23:50:00Z', 30, '23:45', '00:15'],
])('%s for %i minutes becomes %s to %s', (eventDate, duration, start, end) => {
  const { startDateTime, endDateTime } = toMeetingTimes(eventDate, duration)
  expect(new Date(startDateTime).toISOString().slice(11, 16)).toBe(start)
  expect(new Date(endDateTime).toISOString().slice(11, 16)).toBe(end)
})
