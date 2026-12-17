import type { AccountWebhookData } from '@terros-inc/sdk'
import { afterEach, beforeEach, vi } from 'vitest'
import { extractClientOpportunityId, toBaseUrl } from './builderprime.ts'
import { fakeTerros, installBuilderPrime } from './fakeBuilderPrime.ts'
import { syncLead, type LeadSource } from './lead.ts'

const secrets = { leadsSecretKey: 'example-leads-secret', meetingsApiKey: 'example-meetings-key' }
const config = {
  subdomain: 'acme',
  leadStatusMappings: { 'Appointment Set': 'Appointment Scheduled' },
  defaultLeadSourceName: 'Door Knocking',
  customFieldMappings: { 'CF.example': 'Roof Age', 'resident.email': 'Contact Email' },
}

// The Account webhook as Terros sends it, with synthetic values.
const webhook: AccountWebhookData = {
  createdAt: '2026-09-01T15:00:00.000Z',
  updatedAt: '2026-09-01T16:00:00.000Z',
  id: 'Account.example',
  workflowState: { workflowId: 'WF.example', stageId: 'S.example', stageName: 'Appointment Set' },
  owner: { userId: 'U.example', firstName: 'Sam', lastName: 'Setter', email: 'setter@example.test' },
  closer: { userId: 'U.closer', firstName: 'Casey', lastName: 'Closer', email: 'closer@example.test' },
  address: {
    line1: '123 Example St',
    line2: '',
    locality: 'Austin',
    countrySubd: 'TX',
    postal1: '78701',
    latlng: { latitude: 30.2672, longitude: -97.7431 },
  },
  resident: { firstName: 'Pat', lastName: 'Example', email: 'user@example.test', phone: '+15555550100' },
  note: 'Prefers mornings',
  customFieldMap: { 'CF.example': 12 },
}

const source: LeadSource = {
  accountId: webhook.id,
  stageName: webhook.workflowState?.stageName,
  resident: webhook.resident,
  address: webhook.address,
  owner: webhook.owner,
  closer: webhook.closer,
  note: webhook.note,
  customFieldMap: webhook.customFieldMap,
}

let logs: string[]
beforeEach(() => {
  logs = []
  const capture = (...args: unknown[]) => void logs.push(args.map(String).join(' '))
  vi.spyOn(console, 'log').mockImplementation(capture)
  vi.spyOn(console, 'error').mockImplementation(capture)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

// Prevents: a redelivered or stale webhook creating a second Builder Prime lead for the same account.
test('creates the lead once with externalId and links it, and a retry of the same webhook sends nothing', async () => {
  const requests = installBuilderPrime()
  const terros = fakeTerros({ accountId: webhook.id })

  await syncLead(terros.client, source, undefined, config, secrets)
  await syncLead(terros.client, source, undefined, config, secrets)

  expect(requests).toHaveLength(1)
  expect(requests[0]?.body).toEqual({
    firstName: 'Pat',
    lastName: 'Example',
    email: 'user@example.test',
    mobilePhone: '+15555550100',
    addressLine1: '123 Example St',
    city: 'Austin',
    state: 'TX',
    zip: '78701',
    notes: 'Prefers mornings',
    leadStatusName: 'Appointment Scheduled',
    leadSourceName: 'Door Knocking',
    salesPersonFirstName: 'Casey',
    salesPersonLastName: 'Closer',
    leadSetterFirstName: 'Sam',
    leadSetterLastName: 'Setter',
    externalId: 'Account.example',
    customFields: [
      { customFieldName: 'Roof Age', customFieldValue: '12' },
      { customFieldName: 'Contact Email', customFieldValue: 'user@example.test' },
    ],
    secretKey: 'example-leads-secret',
  })
  expect(terros.accounts.get(webhook.id)?.externalLeadId).toBe('501')
})

// Prevents: losing the meeting link because Builder Prime's undocumented lead response uses another shape.
test.each([
  [{ clientOpportunityId: 11 }, undefined, 11],
  [{ id: '12' }, undefined, 12],
  [{ clientId: 13 }, undefined, 13],
  [{ data: { clientOpportunityId: '14' } }, undefined, 14],
  [{ data: { id: 15 } }, undefined, 15],
  [{ data: { clientId: 16 } }, undefined, 16],
  // The documented order: the opportunity ID wins over a generic id next to it.
  [{ id: 99, clientOpportunityId: 17 }, undefined, 17],
  // A configured path wins over the defaults.
  [{ id: 99, data: { client: { opportunityId: '18' } } }, 'data.client.opportunityId', 18],
  [{ id: 'abc', data: { id: 1.5 } }, undefined, undefined],
])('reads the lead ID from %j with path %s', (body, path, expected) => {
  expect(extractClientOpportunityId(body, path)).toBe(expected)
})

// Prevents: a lead created without a usable ID being created again on retry, or its contact details reaching logs.
test('a response without a lead ID fails clearly, logs only key names and blocks a second create', async () => {
  const requests = installBuilderPrime(() =>
    Response.json({ ok: true, result: { email: 'user@example.test', phone: '+15555550100' } })
  )
  const terros = fakeTerros({ accountId: webhook.id })

  await expect(syncLead(terros.client, source, undefined, config, secrets)).rejects.toMatchObject({
    name: 'IntegrationError',
    message: expect.stringContaining('top-level keys [ok, result]'),
  })
  await syncLead(terros.client, source, undefined, config, secrets)

  expect(requests).toHaveLength(1)
  expect(terros.accounts.get(webhook.id)?.externalLeadId).toMatch(/^failed:/)
  const output = JSON.stringify([...logs, terros.accounts.get(webhook.id)])
  expect(output).not.toContain('user@example.test')
  expect(output).not.toContain('example-leads-secret')
})

// Prevents: Builder Prime refusals being hidden, or the body secret leaking into the error.
test('surfaces Builder Prime errors without the secret key', async () => {
  installBuilderPrime(() =>
    Response.json(
      { success: false, errors: [{ code: 'INVALID_LEAD_STATUS', message: 'Unknown lead status' }] },
      { status: 400 }
    )
  )
  const terros = fakeTerros({ accountId: webhook.id })

  const failure = await syncLead(terros.client, source, undefined, config, secrets).catch((error: Error) => error)

  expect(failure).toMatchObject({ name: 'IntegrationError' })
  expect((failure as Error).message).toContain('INVALID_LEAD_STATUS: Unknown lead status')
  expect((failure as Error).message).not.toContain('example-leads-secret')
})

test('disabled and dry run write nothing to Builder Prime or Terros', async () => {
  const requests = installBuilderPrime()
  const terros = fakeTerros({ accountId: webhook.id })

  await syncLead(terros.client, source, undefined, { ...config, disabled: true }, secrets)
  await syncLead(terros.client, source, undefined, { ...config, dryRun: 'true' }, secrets)

  expect(requests).toHaveLength(0)
  expect(terros.client.account.update).not.toHaveBeenCalled()
  expect(logs.some((line) => line.startsWith('DRY RUN: would create a Builder Prime lead'))).toBe(true)
})

test.each(['acme', ' ACME.builderprime.com ', 'https://acme.builderprime.com/', '/acme/'])(
  'subdomain %j points at the customer instance',
  (subdomain) => {
    expect(toBaseUrl(subdomain)).toBe('https://acme.builderprime.com')
  }
)
