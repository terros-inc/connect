import type { AccountWebhookData } from '@terros-inc/sdk'
import { afterEach, beforeEach, vi } from 'vitest'
import { syncDeal } from './deal.ts'
import { fakeTerros, installHubSpot } from './fakeHubSpot.ts'

const secrets = { serviceKey: 'example-service-key' }
const config = {
  triggerStages: 'Qualified, proposal sent, S.contract',
  pipeline: 'default',
  dealstage: 'appointmentscheduled',
  dealPropertyMappings: { 'CF.example': 'seat_count', 'address.postal1': 'zip' },
}

// The Account webhook as Terros sends it, with synthetic values.
const webhook: AccountWebhookData = {
  createdAt: '2026-09-01T15:00:00.000Z',
  updatedAt: '2026-09-01T16:00:00.000Z',
  id: 'Account.example',
  accountStatus: 'Active',
  teamId: 'Team.example',
  workflowState: {
    workflowId: 'WF.example',
    stageId: 'S.qualified',
    stageName: 'Qualified',
    previousStageId: 'S.new',
    stageEnteredAt: '2026-09-01T16:00:00.000Z',
  },
  owner: { userId: 'U.example', firstName: 'Sam', lastName: 'Setter', email: 'setter@example.test' },
  address: {
    line1: '123 Example St',
    line2: 'Suite 4',
    locality: 'Austin',
    countrySubd: 'TX',
    postal1: '78701',
    latlng: { latitude: 30.2672, longitude: -97.7431 },
  },
  resident: {
    businessName: 'Acme Corp',
    firstName: 'Pat',
    lastName: 'Example',
    email: 'user@example.test',
    phone: '+15555550100',
  },
  note: 'Needs 50 seats',
  customFieldMap: { 'CF.example': 50 },
}

const atStage = (stageId: `S.${string}`, stageName: string): AccountWebhookData => ({
  ...webhook,
  workflowState: { ...webhook.workflowState!, stageId, stageName },
})

let logs: string[]
beforeEach(() => {
  logs = []
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => void logs.push(args.map(String).join(' ')))
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

// Prevents: deals for accounts outside the configured stages, or a stage configured by ID or other case being missed.
test.each<[`S.${string}`, string, boolean]>([
  ['S.new', 'New Lead', false],
  ['S.qualified', 'Qualified', true],
  ['S.proposal', 'Proposal Sent', true],
  ['S.contract', 'Contract Sent', true],
])('stage %s (%s) creates a deal: %s', async (stageId, stageName, creates) => {
  const requests = installHubSpot()
  const terros = fakeTerros({ accountId: webhook.id })

  await syncDeal(terros.client, atStage(stageId, stageName), config, secrets)

  expect(requests.some((request) => request.path === '/crm/v3/objects/deals')).toBe(creates)
  expect(terros.accounts.get(webhook.id)?.externalLeadId).toBe(creates ? '18000000001' : undefined)
})

// Prevents: a deal landing in the wrong pipeline or stage, without its rep, or missing the account details sales needs.
test('creates the deal in the configured pipeline and stage with the business, address, rep and notes', async () => {
  const requests = installHubSpot()
  const terros = fakeTerros({ accountId: webhook.id })

  await syncDeal(terros.client, webhook, config, secrets)

  const create = requests.find((request) => request.path === '/crm/v3/objects/deals')
  expect(create?.headers.Authorization).toBe('Bearer example-service-key')
  expect(create?.body).toEqual({
    properties: {
      dealname: 'Acme Corp',
      pipeline: 'default',
      dealstage: 'appointmentscheduled',
      hubspot_owner_id: '41000001',
      description: [
        'Address: 123 Example St Suite 4, Austin, TX 78701',
        'Terros rep: Sam Setter, setter@example.test',
        'Contact: Pat Example, user@example.test, +15555550100',
        'Notes: Needs 50 seats',
        'Terros account: Account.example',
      ].join('\n'),
      seat_count: '50',
      zip: '78701',
    },
  })
})

// Prevents: a rep with no HubSpot user failing the deal, or being assigned to someone else.
test('a rep with no matching HubSpot owner leaves the deal unassigned', async () => {
  const requests = installHubSpot()
  const terros = fakeTerros({ accountId: webhook.id })

  await syncDeal(
    terros.client,
    { ...webhook, owner: { ...webhook.owner!, email: 'other@example.test' } },
    config,
    secrets
  )

  const create = requests.find((request) => request.path === '/crm/v3/objects/deals')
  expect(create?.body.properties.hubspot_owner_id).toBeUndefined()
})

// Prevents: a second deal when an account moves through several trigger stages, a webhook is redelivered or stale,
// or two deliveries for the same account run at once.
test('one account gets one deal across stage moves, redeliveries and parallel deliveries', async () => {
  const requests = installHubSpot()
  const terros = fakeTerros({ accountId: webhook.id })
  const deals = () => requests.filter((request) => request.path === '/crm/v3/objects/deals')

  await Promise.all([
    syncDeal(terros.client, webhook, config, secrets),
    syncDeal(terros.client, webhook, config, secrets),
  ])
  await syncDeal(terros.client, atStage('S.proposal', 'Proposal Sent'), config, secrets)
  await syncDeal(terros.client, webhook, config, secrets)

  expect(deals()).toHaveLength(1)
  expect(terros.accounts.get(webhook.id)?.externalLeadId).toBe('18000000001')
})

// Prevents: a refused create (a wrong dealstage) blocking the account forever, or a create that may have succeeded
// being sent again.
test('a HubSpot refusal frees the account for a retry, while a server error blocks a second create', async () => {
  let reply = () =>
    Response.json(
      { status: 'error', message: 'Property values were not valid', category: 'VALIDATION_ERROR' },
      { status: 400 }
    )
  const requests = installHubSpot(() => reply())
  const terros = fakeTerros({ accountId: webhook.id })

  await expect(syncDeal(terros.client, webhook, config, secrets)).rejects.toMatchObject({
    name: 'IntegrationError',
    message: expect.stringContaining('400: Property values were not valid'),
  })
  expect(terros.accounts.get(webhook.id)).not.toHaveProperty('externalLeadId')

  reply = () => Response.json({ status: 'error', message: 'Internal error' }, { status: 502 })
  await expect(syncDeal(terros.client, webhook, config, secrets)).rejects.toMatchObject({ name: 'PermanentError' })
  await expect(syncDeal(terros.client, webhook, config, secrets)).rejects.toMatchObject({ name: 'IntegrationError' })

  expect(requests.filter((request) => request.path === '/crm/v3/objects/deals')).toHaveLength(2)
  expect(terros.accounts.get(webhook.id)?.externalLeadId).toMatch(/^failed:/)
  expect(JSON.stringify(logs)).not.toContain('example-service-key')
})

// Prevents: an account whose claim was left by a crash never getting a deal with nothing reporting it, or a delivery
// that finds another one mid-create failing.
test.each([
  ['an abandoned claim', 10 * 60_000, true],
  ['a claim in progress', 60_000, false],
])('%s is reported: %s', async (_, claimAge, reported) => {
  const now = Date.parse('2026-09-01T16:00:00.000Z')
  vi.useFakeTimers({ now, toFake: ['Date'] })
  const externalLeadId = `pending:${now - claimAge}/abcd1234`
  const requests = installHubSpot()
  const terros = fakeTerros({ accountId: webhook.id, externalLeadId })

  const run = syncDeal(terros.client, { ...webhook, externalLeadId }, config, secrets)

  if (reported) await expect(run).rejects.toMatchObject({ name: 'IntegrationError' })
  else await run
  expect(requests.some((request) => request.path === '/crm/v3/objects/deals')).toBe(false)
})

// Prevents: the Service Key leaking into a thrown error or the account's externalLeadId, where anyone who can read
// the account or the run sees it.
test('a malformed Service Key is refused before any request and a transport failure never echoes the key', async () => {
  const requests = installHubSpot()
  const terros = fakeTerros({ accountId: webhook.id })
  const badKey = 'example-service-key\nX-Injected: 1'

  const refused = syncDeal(terros.client, webhook, config, { serviceKey: badKey })
  await expect(refused).rejects.toMatchObject({
    name: 'IntegrationError',
    message: expect.stringContaining('serviceKey'),
  })
  await expect(refused).rejects.not.toMatchObject({ message: expect.stringContaining('example-service-key') })
  expect(requests).toHaveLength(0)

  vi.stubGlobal(
    'fetch',
    vi.fn(async (_: unknown, init: RequestInit) => {
      if (init.method === 'GET') return Response.json({ results: [] })
      const authorization = (init.headers as Record<string, string>).Authorization
      throw new TypeError(`fetch failed: ${authorization}`, {
        cause: Object.assign(new Error(`socket hang up ${authorization}`), { code: 'ECONNRESET' }),
      })
    })
  )
  const failed = await syncDeal(terros.client, webhook, config, secrets).catch((error: Error) => error)

  expect(failed).toMatchObject({ name: 'PermanentError', message: expect.stringContaining('(ECONNRESET)') })
  const stored = terros.accounts.get(webhook.id)?.externalLeadId
  expect(stored).toBe('failed:HubSpot POST /crm/v3/objects/deals got no response (ECONNRESET)')
  for (const leaked of [JSON.stringify(logs), stored, String(failed), String((failed as Error).cause)]) {
    expect(leaked).not.toContain('example-service-key')
  }
})

// Prevents: a retried claim release erasing the claim or deal ID of a delivery that ran after the first clear landed.
test('a release whose response was lost never clears a newer delivery claim', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout'] })
  installHubSpot(() => Response.json({ status: 'error', message: 'Property values were not valid' }, { status: 400 }))
  const terros = fakeTerros({ accountId: webhook.id })
  // The clear is saved but its response is lost, and another delivery links the account before the retry.
  const update = vi.mocked(terros.client.account.update)
  const save = update.getMockImplementation()!
  update.mockImplementationOnce(save).mockImplementationOnce(async (input) => {
    await save(input)
    terros.accounts.set(webhook.id, { accountId: webhook.id, externalLeadId: '18000000099' })
    throw new Error('socket hang up')
  })

  const run = expect(syncDeal(terros.client, webhook, config, secrets)).rejects.toMatchObject({
    name: 'IntegrationError',
  })
  await vi.runAllTimersAsync()
  await run

  expect(terros.accounts.get(webhook.id)?.externalLeadId).toBe('18000000099')
})

// Prevents: an account with an empty externalLeadId failing on every update with a bare Conflict nobody can act on.
test('an empty stored externalLeadId asks the operator to clear it', async () => {
  const requests = installHubSpot()
  const terros = fakeTerros({ accountId: webhook.id, externalLeadId: '' })

  await expect(syncDeal(terros.client, webhook, config, secrets)).rejects.toMatchObject({
    name: 'PermanentError',
    message: expect.stringContaining('Clear it (send null to /account/update)'),
  })
  expect(requests.some((request) => request.path === '/crm/v3/objects/deals')).toBe(false)
})
