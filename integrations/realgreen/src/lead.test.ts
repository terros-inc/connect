import type { AccountWebhookData } from '@terros-inc/sdk'
import { afterEach, beforeEach, vi } from 'vitest'
import { fakeTerros, installRealGreen } from './fakeRealGreen.ts'
import { syncLead } from './lead.ts'

const secrets = { apiKey: 'example-api-key' }
const config = {
  triggerStages: 'Qualified, appointment set, S.sold',
  actionReasonId: 12,
  employeeId: 'OFFICE',
  sourceCode: '7',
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
    unitNbr: 'Apt 4',
    locality: 'Austin',
    countrySubd: 'TX',
    postal1: '78701',
    country: 'US',
    latlng: { latitude: 30.2672, longitude: -97.7431 },
  },
  resident: { firstName: 'Pat', lastName: 'Example', email: 'user@example.test', phone: '+15555550100' },
  note: 'Front lawn has brown patches',
}

const atStage = (stageId: `S.${string}`, stageName: string): AccountWebhookData => ({
  ...webhook,
  workflowState: { ...webhook.workflowState!, stageId, stageName },
})

const submits = (requests: ReturnType<typeof installRealGreen>) =>
  requests.filter((request) => request.path === '/LeadForm/Submit')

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

// Prevents: leads for accounts outside the configured stages, or a stage configured by ID or other case being missed.
test.each<[`S.${string}`, string, boolean]>([
  ['S.new', 'New Lead', false],
  ['S.qualified', 'Qualified', true],
  ['S.appointment', 'Appointment Set', true],
  ['S.sold', 'Closed Won', true],
])('stage %s (%s) sends a lead: %s', async (stageId, stageName, sends) => {
  const requests = installRealGreen()
  const terros = fakeTerros({ accountId: webhook.id })

  await syncLead(terros.client, atStage(stageId, stageName), config, secrets)

  expect(submits(requests)).toHaveLength(sends ? 1 : 0)
  expect(terros.accounts.get(webhook.id)?.externalLeadId).toBe(sends ? '500001' : undefined)
})

// Prevents: a lead missing the homeowner, address or rep, a phone Real Green cannot store, or the wrong call reason.
test('submits the homeowner, address, rep and settings in the lead form', async () => {
  const requests = installRealGreen()
  const terros = fakeTerros({ accountId: webhook.id })

  await syncLead(terros.client, webhook, config, secrets)

  const [submit] = submits(requests)
  expect(submit?.headers.apiKey).toBe('example-api-key')
  expect(submit?.body).toEqual({
    firstName: 'Pat',
    lastName: 'Example',
    name: 'Pat Example',
    emailAddress: 'user@example.test',
    cellPhoneNumber: '5555550100',
    streetNumberAndName: '123 Example St Apt 4',
    zipcode: '78701',
    formattedAddress: {
      addressLine1: '123 Example St',
      addressLine2: 'Apt 4',
      city: 'Austin',
      state: 'TX',
      zip: '78701',
      countryCode: 'US',
      latitude: 30.2672,
      longitude: -97.7431,
    },
    sourceCode: 7,
    actionReasonID: 12,
    employeeId: 'SSETTER',
    callLogNotes: [
      'Sent from Terros.',
      'Terros rep: Sam Setter, setter@example.test',
      'Terros stage: Qualified',
      'Notes: Front lawn has brown patches',
      'Terros account: Account.example',
    ].join('\n'),
  })
})

// Prevents: a rep with no Real Green employee failing the lead, and a homeowner with only a full name being refused
// for a missing last name.
test('a rep with no matching employee uses employeeId, and a full name fills first and last name', async () => {
  const requests = installRealGreen()
  const terros = fakeTerros({ accountId: webhook.id })

  await syncLead(
    terros.client,
    {
      ...webhook,
      owner: { ...webhook.owner!, email: 'other@example.test' },
      resident: { name: 'Pat Q Example', phone: '555-555-0100' },
    },
    config,
    secrets
  )

  const [submit] = submits(requests)
  expect(submit?.body).toMatchObject({
    firstName: 'Pat Q',
    lastName: 'Example',
    name: 'Pat Q Example',
    cellPhoneNumber: '5555550100',
    employeeId: 'OFFICE',
  })
})

// Prevents: a second Real Green customer when an account moves through several trigger stages, a webhook is
// redelivered or stale, or two deliveries for the same account run at once.
test('one account gets one lead across stage moves, redeliveries and parallel deliveries', async () => {
  const requests = installRealGreen()
  const terros = fakeTerros({ accountId: webhook.id })

  await Promise.all([
    syncLead(terros.client, webhook, config, secrets),
    syncLead(terros.client, webhook, config, secrets),
  ])
  await syncLead(terros.client, atStage('S.appointment', 'Appointment Set'), config, secrets)
  await syncLead(terros.client, webhook, config, secrets)

  expect(submits(requests)).toHaveLength(1)
  expect(terros.accounts.get(webhook.id)?.externalLeadId).toBe('500001')
})

// Prevents: a refused lead (an unknown call reason) blocking the account forever, or a submit that may have saved the
// lead being sent again.
test('a Real Green refusal frees the account for a retry, while a server error blocks a second submit', async () => {
  let reply = () =>
    Response.json(
      { success: false, responseMessage: 'Invalid action reason', custNo: null, currentCustomerNumbers: null },
      { status: 400 }
    )
  const requests = installRealGreen(() => reply())
  const terros = fakeTerros({ accountId: webhook.id })

  await expect(syncLead(terros.client, webhook, config, secrets)).rejects.toMatchObject({
    name: 'IntegrationError',
    message: expect.stringContaining('Invalid action reason'),
  })
  expect(terros.accounts.get(webhook.id)).not.toHaveProperty('externalLeadId')

  reply = () => Response.json({ errorCode: 'INTERNAL_SERVER_ERROR', message: 'Internal error' }, { status: 502 })
  await expect(syncLead(terros.client, webhook, config, secrets)).rejects.toMatchObject({ name: 'PermanentError' })
  await expect(syncLead(terros.client, webhook, config, secrets)).rejects.toMatchObject({ name: 'IntegrationError' })

  expect(submits(requests)).toHaveLength(2)
  expect(terros.accounts.get(webhook.id)?.externalLeadId).toMatch(/^failed:/)
})

// Prevents: an account with no zip code being claimed and then refused by Real Green on every update.
test('an account with no zip code is refused before any request', async () => {
  const requests = installRealGreen()
  const terros = fakeTerros({ accountId: webhook.id })

  await expect(
    syncLead(terros.client, { ...webhook, address: { ...webhook.address!, postal1: ' ' } }, config, secrets)
  ).rejects.toMatchObject({ name: 'IntegrationError', message: expect.stringContaining('no zip code') })

  expect(requests).toHaveLength(0)
  expect(terros.accounts.get(webhook.id)).not.toHaveProperty('externalLeadId')
})

// Prevents: the API key leaking into a thrown error or the account's externalLeadId, where anyone who can read the
// account or the run sees it.
test('a malformed API key is refused before any request and a transport failure never echoes the key', async () => {
  const requests = installRealGreen()
  const terros = fakeTerros({ accountId: webhook.id })

  const refused = syncLead(terros.client, webhook, config, { apiKey: 'example-api-key\nX-Injected: 1' })
  await expect(refused).rejects.toMatchObject({ name: 'IntegrationError', message: expect.stringContaining('apiKey') })
  await expect(refused).rejects.not.toMatchObject({ message: expect.stringContaining('example-api-key') })
  expect(requests).toHaveLength(0)

  vi.stubGlobal(
    'fetch',
    vi.fn(async (_: unknown, init: RequestInit) => {
      const key = (init.headers as Record<string, string>).apiKey
      throw new TypeError(`fetch failed: ${key}`, {
        cause: Object.assign(new Error(`socket hang up ${key}`), { code: 'ECONNRESET' }),
      })
    })
  )
  const failed = await syncLead(terros.client, { ...webhook, owner: undefined }, config, secrets).catch(
    (error: Error) => error
  )

  expect(failed).toMatchObject({ name: 'PermanentError', message: expect.stringContaining('(ECONNRESET)') })
  const stored = terros.accounts.get(webhook.id)?.externalLeadId
  expect(stored).toBe('failed:Real Green POST /LeadForm/Submit got no response (ECONNRESET)')
  for (const leaked of [JSON.stringify(logs), stored, String(failed), String((failed as Error).cause)]) {
    expect(leaked).not.toContain('example-api-key')
  }
})

// Prevents: a wrong API key or a rate limit being read as "no matching rep" and the lead entered under employeeId.
test.each([
  ['a rejected API key', { apiKey: 'wrong-key' }, undefined, 'IntegrationError', '401'],
  ['a rate limit', secrets, 429, 'Error', '429'],
])(
  '%s on the rep lookup fails the run instead of using employeeId',
  async (_, runSecrets, lookupStatus, name, status) => {
    const requests = installRealGreen()
    const realGreen = vi.mocked(fetch).getMockImplementation()!
    if (lookupStatus) {
      vi.mocked(fetch).mockImplementation(async (input, init) =>
        String(input).includes('/Employee/Email/')
          ? Response.json({ errorCode: 'TOO_MANY_REQUESTS', message: 'Rate limit exceeded' }, { status: lookupStatus })
          : realGreen(input, init)
      )
    }
    const terros = fakeTerros({ accountId: webhook.id })

    await expect(syncLead(terros.client, webhook, config, runSecrets)).rejects.toMatchObject({
      name,
      message: expect.stringContaining(status),
    })
    expect(submits(requests)).toHaveLength(0)
  }
)
