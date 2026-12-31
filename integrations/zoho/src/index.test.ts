// Runs the lead sync against an in-memory Terros behind a stubbed global fetch. Like the API, the fake matches an
// account by sourceId or externalLeadId, then by address; an upsert without workflowTarget keeps a matched account's
// stage, and one with a target moves it to the stage the workflow's integration mappings name.
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { handler } from './index.ts'

type Json = Record<string, any>

const INTEGRATION_MAPPINGS: Record<string, string> = {
  'Junk Lead': 'S.prospect',
  'New Lead': 'S.business',
  'Do Not Contact': 'S.doNotContact',
  Canceled: 'S.canceledInstall',
  Failed: 'S.failedInstall',
}

const scriptConfig = {
  workflowId: 'WF.example',
  workflowTargetMap: { Session_Cancel_Reason: 'Canceled', Task_Failed_Reason: 'Failed' },
  workflowTargetFallbackFields: { Lead_Status: 'Lead_Status' },
  customFieldMap: { Session_Cancel_Reason: 'CF.cancelReason', Task_Failed_Reason: 'CF.failedReason' },
  existingAccountTargets: { 'Do Not Contact': 'true' },
  workflowTargetMapStages: { 'S.sold': 'true', 'S.pendingInstall': 'true' },
}

// Shaped like a Zoho CRM lead webhook body.
const lead = {
  id: '5000000000000000001',
  First_Name: 'Example',
  Last_Name: 'Homeowner',
  Email: 'homeowner@example.test',
  Mobile: '5555550100',
  Street: '123 Example St',
  Address_Line_2: null,
  City: 'Exampletown',
  State: 'ZZ',
  Zip_Code: '00000',
  Latitude: '0.1',
  Longitude: '-0.1',
  Lead_Source: 'Web',
  Lead_Status: 'Junk Lead',
  Session_Cancel_Reason: null,
  Task_Failed_Reason: null,
}

class FakeTerros {
  accounts: Json[] = []
  failMatch = false

  fetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const route = new URL(url).pathname.slice(1)
    const body = JSON.parse(String(init.body))
    if (route === 'account/match') {
      if (this.failMatch) return new Response('', { status: 500, statusText: 'Internal Server Error' })
      return Response.json({ type: 'success', account: this.find(body.sourceId, body.location?.line1) })
    }
    if (route === 'account/upsert') return Response.json({ type: 'success', account: this.upsert(body.account) })
    throw new Error(`The fake Terros API has no route ${route}`)
  }

  private find(sourceId: string, line1: string | undefined): Json | undefined {
    return (
      this.accounts.find((a) => a.sourceId === sourceId || a.externalLeadId === sourceId) ??
      this.accounts.find((a) => a.location?.line1 === line1)
    )
  }

  private upsert({ workflowTarget, ...input }: Json): Json {
    const stage = workflowTarget === undefined ? {} : { workflowStageId: INTEGRATION_MAPPINGS[workflowTarget] }
    const existing = this.find(input.sourceId, input.location?.line1)
    if (existing) return Object.assign(existing, input, stage)
    const created = { accountId: `Account.example${this.accounts.length + 1}`, ...input, ...stage }
    this.accounts.push(created)
    return created
  }
}

let terros: FakeTerros

beforeEach(() => {
  terros = new FakeTerros()
  vi.stubGlobal('fetch', terros.fetch)
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function sync(data: Json): Promise<unknown> {
  return handler({
    runId: 'ConnectRun.example',
    context: {
      payload: { data },
      config: { scriptConfig, secrets: {}, authorization: 'ConnectKey example-token', authType: 'ConnectKey' },
    },
  } as any)
}

function existingAccount(workflowStageId: string, match: Json = { sourceId: lead.id }): Json {
  const account = { accountId: 'Account.example', workflowStageId, location: { line1: lead.Street }, ...match }
  terros.accounts.push(account)
  return account
}

// Prevents: keeping stages so eagerly that a new lead arrives with no starting stage.
test.each([
  ['its Lead_Status', {}, 'S.prospect'],
  ['a canceled install', { Session_Cancel_Reason: 'Moved' }, 'S.canceledInstall'],
  ['a failed install', { Task_Failed_Reason: 'No line of sight' }, 'S.failedInstall'],
])('a new lead gets the stage mapped from %s', async (_, fields, stage) => {
  await sync({ ...lead, ...fields })

  expect(terros.accounts).toMatchObject([{ sourceId: lead.id, workflowStageId: stage }])
})

// Prevents: the original bug, a CRM status change overwriting the stage a rep set, including on an account the
// upsert finds only by address (one a rep created at the door, never linked to the Zoho lead).
test.each([
  ['the Zoho record ID', { sourceId: lead.id }],
  ['address', {}],
])('an existing account matched by %s keeps its stage and still gets the other fields', async (_, match) => {
  const account = existingAccount('S.doNotKnock', match)

  await sync({ ...lead, Lead_Status: 'New Lead', Email: 'changed@example.test' })

  expect(terros.accounts).toHaveLength(1)
  expect(account).toMatchObject({
    workflowStageId: 'S.doNotKnock',
    sourceStatus: 'New Lead',
    resident: { email: 'changed@example.test' },
  })
})

// Prevents: a do-not-contact status from the CRM being swallowed by the keep-the-stage rule.
test('an existing-account target moves an existing account from any stage', async () => {
  const account = existingAccount('S.business')

  await sync({ ...lead, Lead_Status: 'Do Not Contact' })

  expect(account.workflowStageId).toBe('S.doNotContact')
})

// Prevents: a cancel or failure reopening or demoting an account a rep has since moved on, while still closing out
// a sold or pending install; the reason syncs to its custom field either way.
test.each([
  ['S.sold', { Session_Cancel_Reason: 'Moved' }, 'S.canceledInstall'],
  ['S.pendingInstall', { Task_Failed_Reason: 'No line of sight' }, 'S.failedInstall'],
  ['S.doNotKnock', { Session_Cancel_Reason: 'Moved' }, 'S.doNotKnock'],
  ['S.prospect', { Task_Failed_Reason: 'No line of sight' }, 'S.prospect'],
])('a canceled or failed install leaves an existing account in %s, with %o, in %s', async (from, fields, stage) => {
  const account = existingAccount(from)

  await sync({ ...lead, ...fields })

  expect(account.workflowStageId).toBe(stage)
  expect(account.customFields).toEqual(
    'Session_Cancel_Reason' in fields
      ? { 'CF.cancelReason': fields.Session_Cancel_Reason }
      : { 'CF.failedReason': fields.Task_Failed_Reason }
  )
})

// Prevents: workflowTargetMap's first-match-wins order sending a do-not-contact lead to Canceled Install instead.
test.each([[undefined], ['S.sold']])(
  'do-not-contact wins over a canceled install (existing stage %s)',
  async (from) => {
    if (from) existingAccount(from)

    await sync({ ...lead, Lead_Status: 'Do Not Contact', Session_Cancel_Reason: 'Moved' })

    expect(terros.accounts).toMatchObject([{ workflowStageId: 'S.doNotContact' }])
  }
)

// Prevents: a lookup outage silently falling back to sending the stage and overwriting a rep's.
test('a failed account lookup fails the run without saving', async () => {
  existingAccount('S.doNotKnock')
  terros.failMatch = true

  await expect(sync({ ...lead, Lead_Status: 'New Lead' })).rejects.toThrow(`Failed to match account ${lead.id}`)
  expect(terros.accounts).toMatchObject([{ workflowStageId: 'S.doNotKnock' }])
})

test('a lead with no address is skipped', async () => {
  await sync({ ...lead, Street: null })

  expect(terros.accounts).toEqual([])
})
