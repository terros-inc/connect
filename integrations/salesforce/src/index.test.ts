import { handler } from './index.ts'

const SALESFORCE = 'https://example.my.salesforce.com'
const ACCOUNT_ID = 'Account.example'

type Lead = { Id: string; Spotio_ID__c: string }

// Answers as Salesforce's REST docs describe: a query compares text without case, and only a field the customer made
// unique refuses a second value.
function world({ uniqueField = false } = {}) {
  const leads: Lead[] = []
  const account: { externalLeadId?: string } = {}
  const faults = { failSaves: 0, loseSaveAnswers: 0, loseCreateAnswers: 0, refuseCreates: 0, refuseSearches: 0 }
  const take = (fault: keyof typeof faults) => faults[fault] > 0 && faults[fault]-- > 0

  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))

    if (url.pathname === '/account/update') {
      const body = JSON.parse(String(init?.body))
      if (take('failSaves')) return new Response('{}', { status: 429 })
      account.externalLeadId = body.account.externalLeadId
      if (take('loseSaveAnswers')) return new Response('{}', { status: 504 })
      return Response.json({ type: 'success', account: { accountId: ACCOUNT_ID, ...account } })
    }
    if (url.pathname === '/services/oauth2/token') return Response.json({ access_token: 'example-token' })
    if (url.pathname.endsWith('/query')) {
      if (take('refuseSearches')) return Response.json([{ errorCode: 'REQUEST_LIMIT_EXCEEDED' }], { status: 403 })
      const value = /Spotio_ID__c = '([^']*)'/.exec(url.searchParams.get('q') ?? '')?.[1]?.toLowerCase()
      return Response.json({ records: leads.filter((lead) => lead.Spotio_ID__c.toLowerCase() === value) })
    }
    if (url.pathname.endsWith('/sobjects/Lead')) {
      const { Spotio_ID__c } = JSON.parse(String(init?.body))
      if (take('refuseCreates')) return Response.json([{ errorCode: 'REQUIRED_FIELD_MISSING' }], { status: 400 })
      if (uniqueField && leads.some((lead) => lead.Spotio_ID__c === Spotio_ID__c)) {
        return Response.json([{ errorCode: 'DUPLICATE_VALUE' }], { status: 400 })
      }
      const id = `00Qxx000000000${leads.length + 1}AAA`
      leads.push({ Id: id, Spotio_ID__c })
      if (take('loseCreateAnswers')) throw new TypeError('fetch failed')
      return Response.json({ id, success: true, errors: [] }, { status: 201 })
    }
    throw new Error(`unexpected request to ${url.href}`)
  })

  // The account as it was when Terros queued the webhook: a redelivery carries the same copy.
  const snapshot = () => ({
    id: ACCOUNT_ID,
    resident: { firstName: 'Quinn', lastName: 'Example', email: 'user@example.test' },
    ...account,
  })
  const run = (data = snapshot()) =>
    handler({
      runId: 'ConnectRun.example',
      context: {
        payload: { entity: 'Account', action: 'update', data },
        config: {
          scriptConfig: {},
          secrets: { clientId: 'example-client', clientSecret: 'example-secret', url: SALESFORCE },
          authorization: 'ConnectKey example-connect-key',
          authType: 'ConnectKey',
        },
      },
    } as never)

  return { leads, account, faults, snapshot, run }
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

// One Terros account must leave one Salesforce lead, however often the app runs for it.
describe('Salesforce Lead Sync run again for the same account', () => {
  test('links the lead it created when saving the lead ID failed', async () => {
    const w = world()
    w.faults.failSaves = 1

    await expect(w.run()).rejects.toThrow('failed to save externalLeadId')
    await w.run()

    expect(w.leads).toHaveLength(1)
    expect(w.account.externalLeadId).toBe('00Qxx0000000001AAA')
  })

  test('creates nothing more when the same message is redelivered after the save answer was lost', async () => {
    const w = world()
    w.faults.loseSaveAnswers = 1
    const message = w.snapshot()

    await expect(w.run(message)).rejects.toThrow()
    await w.run(message)

    expect(w.leads).toHaveLength(1)
    expect(w.account.externalLeadId).toBe('00Qxx0000000001AAA')
  })

  test('links the lead whose create answer was lost', async () => {
    const w = world()
    w.faults.loseCreateAnswers = 1

    await expect(w.run()).rejects.toThrow()
    await w.run()

    expect(w.leads).toHaveLength(1)
    expect(w.account.externalLeadId).toBe('00Qxx0000000001AAA')
  })

  test('sends a create Salesforce refused again', async () => {
    const w = world()
    w.faults.refuseCreates = 1

    await expect(w.run()).rejects.toThrow('REQUIRED_FIELD_MISSING')
    await w.run()

    expect(w.leads).toHaveLength(1)
    expect(w.account.externalLeadId).toBe('00Qxx0000000001AAA')
  })

  test('links the oldest lead of an account that already has two', async () => {
    const w = world()
    w.leads.push(
      { Id: '00Qxx0000000001AAA', Spotio_ID__c: ACCOUNT_ID },
      { Id: '00Qxx0000000002AAA', Spotio_ID__c: ACCOUNT_ID }
    )

    await w.run()

    expect(w.leads).toHaveLength(2)
    expect(w.account.externalLeadId).toBe('00Qxx0000000001AAA')
  })

  test('does not link the lead of an account whose ID differs only by case', async () => {
    const w = world()
    w.leads.push({ Id: '00Qxx0000000001AAA', Spotio_ID__c: ACCOUNT_ID.toUpperCase() })

    await w.run()

    expect(w.account.externalLeadId).toBe('00Qxx0000000002AAA')
  })

  test('creates nothing when Salesforce cannot be searched', async () => {
    const w = world()
    w.faults.refuseSearches = 1

    await expect(w.run()).rejects.toThrow('Error searching Salesforce leads')

    expect(w.leads).toHaveLength(0)
  })

  test('links the other run’s lead when two overlap and Spotio_ID__c is unique', async () => {
    const w = world({ uniqueField: true })

    await Promise.all([w.run(), w.run()])

    expect(w.leads).toHaveLength(1)
    expect(w.account.externalLeadId).toBe('00Qxx0000000001AAA')
  })
})
