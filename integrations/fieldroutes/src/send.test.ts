import {
  type AccountId,
  type AccountWebhookData,
  type CalendarEventDataWithDetails,
  IntegrationError,
  PermanentError,
} from '@terros-inc/sdk'
import { fakeFieldRoutes, fakeTerros } from './fakeFieldRoutes.ts'
import { sendAccount, type SendConfig } from './send.ts'

const accountId = 'Account.example1' as AccountId
const config: SendConfig = { sendStageIds: 'S.set, S.other', serviceTypeId: '5' }
// 2026-12-02 03:30 UTC is 7:30 PM on December 1 in Pacific time.
const appointmentDate = Date.parse('2026-12-02T03:30:00Z')
const spots = [
  { spotID: 801, routeID: 11, date: '2026-12-01' },
  { spotID: 802, routeID: 11, date: '2026-12-01' },
  { spotID: 803, routeID: 12, date: '2026-12-01' },
  { spotID: 900, routeID: 11, date: '2026-12-02' },
]
const claim = expect.stringMatching(/^pending:/)

function account(overrides: Partial<AccountWebhookData> = {}): AccountWebhookData {
  return {
    id: accountId,
    createdAt: '2026-11-18T15:00:00Z',
    updatedAt: '2026-11-18T15:00:00Z',
    workflowState: { workflowId: 'WF.example', stageId: 'S.set', stageName: 'Set' },
    resident: { firstName: 'Pat', lastName: 'Example', phone: '(555) 555-0100', email: 'user@example.test' },
    address: {
      line1: '100 Example Way',
      locality: 'Springfield',
      countrySubd: 'nc',
      postal1: '27519-1234',
      latlng: { latitude: 35.78, longitude: -78.64 },
    } as AccountWebhookData['address'],
    owner: {
      userId: 'U.example',
      firstName: 'Sam',
      lastName: 'Setter',
      email: 'setter@example.test',
      timeZone: 'America/New_York',
    },
    note: 'Gate code is on the door',
    ...overrides,
  }
}

function setup(
  options: Parameters<typeof fakeFieldRoutes>[0] = {},
  stored: object = {},
  events: CalendarEventDataWithDetails[] = []
) {
  const fr = fakeFieldRoutes({ spots, ...options })
  const terros = fakeTerros([{ accountId, appointmentDate, ...stored }], events)
  return { fr, ...terros }
}

function consultation(eventDate: number): CalendarEventDataWithDetails {
  return {
    eventId: 'Event.example1',
    eventType: 'Consultation',
    accountId,
    eventDate,
  } as unknown as CalendarEventDataWithDetails
}

const writes = (fr: ReturnType<typeof fakeFieldRoutes>) =>
  fr.calls.filter((call) => /\/(customer|appointment)\/create$/.test(call.url))

describe('FieldRoutes Send', () => {
  it('creates the customer, books the appointment on an open spot of the Pacific day and saves the customer ID', async () => {
    const { fr, terros, writes: accountWrites } = setup()

    await sendAccount(account(), config, fr.client, terros)

    const [customer, appointment] = writes(fr)
    expect(customer?.body).toEqual({
      fname: 'Pat',
      lname: 'Example',
      address: '100 Example Way',
      city: 'Springfield',
      state: 'NC',
      zip: '27519',
      lat: 35.78,
      lng: -78.64,
      phone1: '5555550100',
      email: 'user@example.test',
      notes: 'Gate code is on the door',
      status: 1,
      customerLink: accountId,
    })
    expect(appointment?.body).toEqual({
      customerID: 9001,
      type: 5,
      spotID: 801,
      rejectOccupiedSpots: 1,
      notes: 'Terros appointment Tue Dec 1 2026 at 10:30 PM America/New_York for account Account.example1',
    })
    expect(accountWrites).toEqual([
      {
        route: 'account/update',
        input: { account: { accountId, externalLeadId: claim }, onlyIfNoExternalLeadId: true },
      },
      { route: 'account/update', input: { account: { accountId, externalLeadId: '9001' } } },
    ])
  })

  // A delivery repeated after Connect retried it, or the account edited again, must not book a second visit.
  it('creates nothing on a repeated delivery', async () => {
    const { fr, terros } = setup()
    await sendAccount(account(), config, fr.client, terros)
    const created = writes(fr).length

    await sendAccount(account(), config, fr.client, terros)

    expect(writes(fr)).toHaveLength(created)
  })

  it('reuses the customer FieldRoutes already holds for the account, found by customerLink, once its marker is cleared', async () => {
    const { fr, terros, store } = setup({ customers: [{ customerID: 4242, customerLink: accountId }] })

    await sendAccount(account(), config, fr.client, terros)

    expect(writes(fr).map((call) => call.url)).toEqual(['https://acme.fieldroutes.com/api/appointment/create'])
    expect(store.get(accountId)?.externalLeadId).toBe('4242')
  })

  // Completing the visit must not free the account for another booking on its next edit.
  it('books nothing for a customer whose appointment of the service type is completed', async () => {
    const { fr, terros } = setup(
      {
        appointments: [{ appointmentID: 5, customerID: 4242, type: 5, status: 1, dateUpdated: '2026-12-01 09:00:00' }],
      },
      { externalLeadId: '4242' }
    )

    await sendAccount(account(), config, fr.client, terros)

    expect(writes(fr)).toHaveLength(0)
  })

  it('books a new appointment for a customer whose earlier one was cancelled', async () => {
    const { fr, terros } = setup(
      {
        appointments: [{ appointmentID: 5, customerID: 4242, type: 5, status: -1, dateUpdated: '2026-12-01 09:00:00' }],
      },
      { externalLeadId: '4242' }
    )

    await sendAccount(account(), config, fr.client, terros)

    expect(writes(fr).map((call) => call.url.split('/').at(-2))).toEqual(['appointment'])
  })

  it('leaves an account another delivery has claimed to that delivery', async () => {
    const { fr, terros } = setup({}, { externalLeadId: 'pending:2026-12-01T10:00:00.000Z/abc12345' })

    await sendAccount(account(), config, fr.client, terros)

    expect(fr.calls).toHaveLength(0)
  })

  it('tries the next spot when FieldRoutes refuses a taken one', async () => {
    const { fr, terros } = setup({
      appointments: [
        { appointmentID: 1, customerID: 77, type: 9, status: 0, dateUpdated: '2026-11-30 08:00:00', spotID: 801 },
      ],
    })

    await sendAccount(account(), config, fr.client, terros)

    expect(writes(fr).map((call) => call.body.spotID)).toEqual([undefined, 801, 802])
  })

  it('restricts the spots to the configured routes', async () => {
    const { fr, terros } = setup()

    await sendAccount(account(), { ...config, routeIds: '12' }, fr.client, terros)

    expect(writes(fr).at(-1)?.body.spotID).toBe(803)
  })

  it('creates only the customer while the account has no appointment, then the appointment once it has one', async () => {
    const { fr, terros, store } = setup({}, { appointmentDate: undefined })

    await sendAccount(account(), config, fr.client, terros)
    expect(writes(fr)).toHaveLength(1)

    store.get(accountId)!.appointmentDate = appointmentDate
    await sendAccount(account(), config, fr.client, terros)

    expect(writes(fr).map((call) => call.url.split('/').at(-2))).toEqual(['customer', 'appointment'])
  })

  it("books the account's next Consultation, not its stale appointmentDate", async () => {
    const consultationDate = Date.parse('2026-12-02T18:00:00Z')
    const { fr, terros } = setup({ spots: [{ spotID: 900, routeID: 11, date: '2026-12-02' }] }, {}, [
      consultation(consultationDate),
    ])
    vi.useFakeTimers({ now: Date.parse('2026-11-30T12:00:00Z'), toFake: ['Date'] })

    try {
      await sendAccount(account(), config, fr.client, terros)
    } finally {
      vi.useRealTimers()
    }

    expect(writes(fr).at(-1)?.body.spotID).toBe(900)
  })

  it('skips an account outside the send stages and one that came from FieldRoutes', async () => {
    const other = setup()
    await sendAccount(
      account({ workflowState: { workflowId: 'WF.example', stageId: 'S.lost', stageName: 'Lost' } }),
      config,
      other.fr.client,
      other.terros
    )
    const source = setup({}, { accountSource: 'FieldRoutes' })
    await sendAccount(account(), config, source.fr.client, source.terros)

    expect(other.fr.calls).toHaveLength(0)
    expect(source.fr.calls).toHaveLength(0)
  })

  it('changes nothing in dry run', async () => {
    const { fr, terros, writes: accountWrites } = setup()

    await sendAccount(account(), { ...config, dryRun: true }, fr.client, terros)

    expect(writes(fr)).toHaveLength(0)
    expect(accountWrites).toHaveLength(0)
  })

  it('marks the account failed when FieldRoutes refuses the customer, so an echo of the change does not retry it', async () => {
    const { fr, terros, store } = setup({
      fail: { 'customer/create': [{ status: 400, body: { success: false, errorMessage: 'Invalid state' } }] },
    })

    await expect(sendAccount(account(), config, fr.client, terros)).rejects.toThrow(PermanentError)
    expect(store.get(accountId)?.externalLeadId).toMatch(/^failed:.*Invalid state/)

    await sendAccount(account(), config, fr.client, terros)
    expect(writes(fr)).toHaveLength(1)
  })

  it('keeps the claim when the create may have gone through, so no second customer is made', async () => {
    const { fr, terros, store } = setup({ fail: { 'customer/create': [{ throws: new Error('socket hang up') }] } })

    await expect(sendAccount(account(), config, fr.client, terros)).rejects.toThrow(/may have created a customer/)

    expect(store.get(accountId)?.externalLeadId).toMatch(/^pending:/)
  })

  it('needs the send stages and the service type', async () => {
    const { fr, terros } = setup()

    await expect(sendAccount(account(), { serviceTypeId: '5' }, fr.client, terros)).rejects.toThrow(IntegrationError)
    await expect(sendAccount(account(), { sendStageIds: 'S.set' }, fr.client, terros)).rejects.toThrow(/serviceTypeId/)
  })
})
