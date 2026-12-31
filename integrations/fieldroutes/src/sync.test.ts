import { type AccountId, IntegrationError } from '@terros-inc/sdk'
import { fakeFieldRoutes, fakeTerros } from './fakeFieldRoutes.ts'
import { syncResults, type SyncConfig } from './sync.ts'

// 2026-12-02 10:00 AM Pacific.
const now = Date.parse('2026-12-02T18:00:00Z')
const config: SyncConfig = {
  workflowId: 'WF.example',
  serviceTypeId: '5',
  resultStages: { Completed: 'S.done', Cancelled: 'S.cancelled', 'No Show': 'S.noShow' },
}

const appointment = (id: number, customerID: number, status: number, dateUpdated: string, type = 5) => ({
  appointmentID: id,
  customerID,
  type,
  status,
  dateUpdated,
})
const accountOf = (n: number, customerId: number | undefined) => ({
  accountId: `Account.example${n}` as AccountId,
  externalLeadId: customerId ? String(customerId) : undefined,
  workflowId: 'WF.example' as never,
  workflowStageId: 'S.set' as never,
})

describe('FieldRoutes Sync', () => {
  it('moves each linked account to the stage mapped for its latest appointment status', async () => {
    const fr = fakeFieldRoutes({
      appointments: [
        appointment(1, 501, 1, '2026-12-02 08:15:00'),
        appointment(2, 502, -1, '2026-12-01 16:40:00'),
        appointment(3, 503, 2, '2026-12-02 09:00:00'),
      ],
    })
    const { terros, store, writes } = fakeTerros([accountOf(1, 501), accountOf(2, 502), accountOf(3, 503)])

    await syncResults(config, fr.client, terros, now)

    expect([1, 2, 3].map((n) => store.get(`Account.example${n}` as AccountId)?.workflowStageId)).toEqual([
      'S.done',
      'S.cancelled',
      'S.noShow',
    ])
    expect(writes[0]).toEqual({
      route: 'account/upsert',
      input: {
        requestType: 'update',
        account: {
          accountId: 'Account.example1',
          workflowId: 'WF.example',
          workflowTarget: 'S.done',
          sourceStatus: 'Completed',
          lastActionDate: Date.parse('2026-12-02T16:15:00Z'),
        },
      },
    })
  })

  // The office reschedules by cancelling and booking again: the old appointment is Cancelled, the new one Pending.
  it("leaves an account alone when the customer's newest appointment is unmapped, even if an older one is mapped", async () => {
    const fr = fakeFieldRoutes({
      appointments: [appointment(1, 501, -1, '2026-12-02 08:00:00'), appointment(2, 501, 0, '2026-12-02 08:00:30')],
    })
    const { terros, writes } = fakeTerros([accountOf(1, 501)])

    await syncResults(config, fr.client, terros, now)

    expect(writes).toHaveLength(0)
  })

  it('ignores appointments of other service types, customers Send did not create and accounts already in stage', async () => {
    const fr = fakeFieldRoutes({
      appointments: [
        appointment(1, 501, 1, '2026-12-02 08:15:00', 9),
        appointment(2, 502, 1, '2026-12-02 08:15:00'),
        appointment(3, 503, 1, '2026-12-02 08:15:00'),
      ],
    })
    const { terros, writes } = fakeTerros([{ ...accountOf(3, 503), workflowStageId: 'S.done' as never }])

    await syncResults(config, fr.client, terros, now)

    expect(writes).toHaveLength(0)
  })

  // The next run rereads the same appointment: it must not undo a person's move to an install stage.
  it('does not move an account back after a person moved it on from the stage Sync gave it', async () => {
    const fr = fakeFieldRoutes({ appointments: [appointment(1, 501, 1, '2026-12-02 08:15:00')] })
    const { terros, store, writes } = fakeTerros([accountOf(1, 501)])
    await syncResults(config, fr.client, terros, now)

    store.get('Account.example1' as AccountId)!.workflowStageId = 'S.install' as never
    store.get('Account.example1' as AccountId)!.lastActionDate = Date.parse('2026-12-02T17:30:00Z')
    await syncResults(config, fr.client, terros, now)

    expect(writes).toHaveLength(1)
    expect(store.get('Account.example1' as AccountId)?.workflowStageId).toBe('S.install')
  })

  it('moves an account again when FieldRoutes changes the appointment after the account was last acted on', async () => {
    const fr = fakeFieldRoutes({ appointments: [appointment(1, 501, -1, '2026-12-02 09:30:00')] })
    const { terros, store } = fakeTerros([
      { ...accountOf(1, 501), sourceStatus: 'Completed', lastActionDate: Date.parse('2026-12-02T16:15:00Z') },
    ])

    await syncResults(config, fr.client, terros, now)

    expect(store.get('Account.example1' as AccountId)?.workflowStageId).toBe('S.cancelled')
  })

  it('reads the Pacific days of the lookback window and no older day', async () => {
    const fr = fakeFieldRoutes({
      appointments: [appointment(1, 501, 1, '2026-12-01 23:50:00'), appointment(2, 502, 1, '2026-11-30 23:50:00')],
    })
    const { terros, store } = fakeTerros([accountOf(1, 501), accountOf(2, 502)])

    await syncResults({ ...config, lookbackDays: 1 }, fr.client, terros, now)

    expect(store.get('Account.example1' as AccountId)?.workflowStageId).toBe('S.done')
    expect(store.get('Account.example2' as AccountId)?.workflowStageId).toBe('S.set')
    expect([...new Set(fr.calls.filter((c) => c.url.endsWith('search')).map((c) => c.body.dateUpdated))]).toEqual([
      '2026-12-02',
      '2026-12-01',
    ])
  })

  it('moves nothing in dry run', async () => {
    const fr = fakeFieldRoutes({ appointments: [appointment(1, 501, 1, '2026-12-02 08:15:00')] })
    const { terros, writes } = fakeTerros([accountOf(1, 501)])

    await syncResults({ ...config, dryRun: true }, fr.client, terros, now)

    expect(writes).toHaveLength(0)
  })

  it('needs a workflow, a service type and a status mapping', async () => {
    const fr = fakeFieldRoutes()
    const { terros } = fakeTerros()

    for (const missing of ['workflowId', 'serviceTypeId', 'resultStages'] as const) {
      await expect(syncResults({ ...config, [missing]: undefined }, fr.client, terros, now)).rejects.toThrow(
        IntegrationError
      )
    }
  })
})
