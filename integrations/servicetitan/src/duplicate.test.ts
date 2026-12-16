// Deliveries of one Terros Consultation event to the real entrypoint, with a fake Terros API and the existing fake
// ServiceTitan behind a stubbed global fetch. Nothing leaves the process. The fake Terros enforces
// `onlyIfCustomField` as the account update documents it, so these checks fail unless every create is claimed first.
import { handler } from './appointment.ts'
import { fakeServiceTitan } from './fakeServiceTitan.ts'

const TERROS = 'http://localhost:3999'
const LINK_FIELD = 'CF.servicetitanjob'
const scriptConfig = {
  jobTypeId: '1001',
  cancelReasonId: '9001',
  serviceTitanJobId: LINK_FIELD,
  campaignIdCloserGen: '1003',
  customFieldCustomerId: '1005',
  customFieldLocationId: '1006',
}

type World = ReturnType<typeof world>

function world(options: { stLatencyMs?: number; terrosLatencyMs?: number } = {}) {
  const st = fakeServiceTitan()
  st.technicians.push({ id: 2001, name: 'Other Closer', team: 'Example team', businessUnitId: 3000 })
  const account: Record<string, unknown> & { customFields: Record<string, unknown>; externalLeadId?: string } = {
    accountId: 'Account.example',
    accountSource: 'Terros',
    customFields: {},
    resident: { businessName: 'Acme Solar', email: 'user@example.test' },
    location: { line1: '1 Example Street', locality: 'Example City', countrySubd: 'CA', postal1: '00000' },
  }
  const event = {
    id: 'Event.example',
    eventType: 'Consultation',
    eventDate: '2026-12-16T10:00:00-08:00',
    duration: 60,
    status: 'Scheduled',
    owner: { firstName: 'Example', lastName: 'Setter', closerStatus: 'Closer' },
    attendee: { firstName: 'Example', lastName: 'Closer', clientUserId: '2000' } as Record<string, string>,
    account: { accountId: 'Account.example' },
    sourceId: undefined as string | undefined,
  }
  const terrosCalls: { route: string; body: any }[] = []
  // Fails the next save of a job link (`tenantId:jobId`) into the account field, whatever claim writes come first.
  let failNextLinkSave = false
  let perKeySaveOff = false
  let claimNotAuthorized = false
  const logs: string[] = []
  const sleep = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))
  const terros = (route: string, body: any) => {
    terrosCalls.push({ route, body })
    if (
      failNextLinkSave &&
      route === 'account/update' &&
      /^\d+:\d+$/.test(body.account.customFieldsPatch?.[LINK_FIELD])
    ) {
      failNextLinkSave = false
      return new Response('{}', { status: 500, statusText: 'Internal Server Error' })
    }
    if (route === 'account/get') return Response.json({ type: 'success', account: structuredClone(account) })
    if (route === 'account/update') {
      const update = body.account
      if (body.onlyIfCustomField && claimNotAuthorized) {
        return Response.json({ type: 'error', error: 'NotAuthorized', message: 'cannot view the field' })
      }
      if (body.onlyIfCustomField && perKeySaveOff) {
        return Response.json({ type: 'error', error: 'InvalidRequest', message: 'refused for any reason' })
      }
      if (body.onlyIfCustomField) {
        const { fieldId, value } = body.onlyIfCustomField
        if ((account.customFields[fieldId] ?? null) !== (value ?? null)) {
          return Response.json({ type: 'error', error: 'Conflict', message: `${fieldId} changed` })
        }
      }
      for (const [field, value] of Object.entries(update.customFieldsPatch ?? {})) {
        if (value === null) delete account.customFields[field]
        else account.customFields[field] = value
      }
      if ('externalLeadId' in update) {
        if (update.externalLeadId === null) delete account.externalLeadId
        else account.externalLeadId = update.externalLeadId
      }
      return Response.json({ type: 'success', account: structuredClone(account) })
    }
    if (route === 'calendar/event/update') {
      event.sourceId = body.event.sourceId
      return Response.json({ type: 'success', event: structuredClone(event) })
    }
    throw new Error(`fake Terros has no route ${route}`)
  }
  // A job create whose answer is lost: ServiceTitan saves the job, then the client's 10-second timeout fires.
  let loseNextJobCreateAnswer = false
  const fetchStub: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    if (url.hostname.endsWith('servicetitan.io')) {
      await sleep((options.stLatencyMs ?? 0) / 2)
      const response = await st.fakeFetch(input, init)
      if (loseNextJobCreateAnswer && init?.method === 'POST' && url.pathname.endsWith('/jobs')) {
        loseNextJobCreateAnswer = false
        return new Promise<Response>((_resolve, reject) =>
          init.signal?.addEventListener('abort', () => reject(init.signal!.reason))
        )
      }
      await sleep((options.stLatencyMs ?? 0) / 2)
      return response
    }
    if (url.origin === TERROS) {
      await sleep((options.terrosLatencyMs ?? 0) / 2)
      const response = terros(url.pathname.slice(1), JSON.parse(String(init?.body)))
      await sleep((options.terrosLatencyMs ?? 0) / 2)
      return response
    }
    throw new Error(`unexpected request to ${url.origin}`)
  }
  let runs = 0
  // One delivery: the event as it was when saved, handed to the deployed entrypoint.
  const deliver = async (action: 'add' | 'update' = 'update') => {
    vi.stubGlobal('fetch', fetchStub)
    const payload = { entity: 'Event' as const, action, data: structuredClone(event) }
    return handler({
      runId: `ConnectRun.run${++runs}`,
      context: {
        payload,
        config: {
          scriptConfig: { ...scriptConfig },
          secrets: { ...st.secrets },
          authorization: 'ConnectKey example-connect-key',
          authType: 'ConnectKey',
        },
      },
    } as any)
  }
  const jobCreates = () => st.calls.filter((call) => call.method === 'POST' && call.url.pathname.endsWith('/jobs'))
  const customerCreates = () =>
    st.calls.filter((call) => call.method === 'POST' && call.url.pathname.endsWith('/customers'))
  const cancelled = () =>
    st.calls
      .filter((call) => call.method === 'PUT' && call.url.pathname.endsWith('/cancel'))
      .map((call) => Number(call.url.pathname.split('/').at(-2)))
  // Jobs this account's appointment has in ServiceTitan that nobody cancelled.
  const activeJobs = () => [...st.jobs.keys()].filter((id) => !cancelled().includes(id))
  const link = (jobId: number) => `${st.secrets.tenantId}:${jobId}`
  return {
    st,
    account,
    event,
    terrosCalls,
    failNextLinkSave: () => (failNextLinkSave = true),
    turnOffPerKeySave: () => (perKeySaveOff = true),
    denyClaimView: () => (claimNotAuthorized = true),
    logs,
    deliver,
    jobCreates,
    customerCreates,
    activeJobs,
    link,
    loseNextJobCreateAnswer: () => (loseNextJobCreateAnswer = true),
  }
}

function captureLogs(w: World) {
  for (const level of ['info', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation((message: string) => void w.logs.push(`${level}: ${message}`))
  }
}

beforeEach(() => vi.stubEnv('TERROS_API_ENDPOINT', TERROS))
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

it('two overlapping deliveries of one new Consultation leave one ServiceTitan job and one customer', async () => {
  const w = world({ stLatencyMs: 40, terrosLatencyMs: 10 })
  captureLogs(w)
  // The event is saved twice in quick succession (an add, then an edit), so two runs start together.
  await Promise.all([w.deliver('add'), w.deliver('update')])
  expect(w.st.jobs.size).toBe(1)
  expect(w.st.customers).toHaveLength(1)
  expect(w.account.customFields[LINK_FIELD]).toBe(w.link([...w.st.jobs.keys()][0]!))
  expect(w.event.sourceId).toBe(w.account.customFields[LINK_FIELD])
})

it('a job create that ServiceTitan saved but whose answer timed out does not lead to a second job', async () => {
  vi.useFakeTimers()
  const w = world()
  captureLogs(w)
  w.loseNextJobCreateAnswer()
  const first = w.deliver('add')
  await vi.runAllTimersAsync()
  await first
  expect(w.st.jobs.size).toBe(1)
  // The next edit of the same appointment, such as its outcome being set.
  w.event.status = 'Confirmed'
  const second = w.deliver('update')
  await vi.runAllTimersAsync()
  await second
  expect(w.st.jobs.size).toBe(1)
})

it('a job whose link save failed is not created again on the next edit', async () => {
  const w = world()
  captureLogs(w)
  w.failNextLinkSave()
  await expect(w.deliver('add')).rejects.toThrow()
  w.event.status = 'Confirmed'
  await w.deliver('update')
  expect(w.st.jobs.size).toBe(1)
  expect(w.logs.some((line) => line.includes('SERVICETITAN_CLAIM_HELD'))).toBe(true)
})

it('a company whose per-key save is off fails the run once with no job, whatever the refusal says', async () => {
  const w = world()
  captureLogs(w)
  w.turnOffPerKeySave()
  await expect(w.deliver('add')).rejects.toThrow('SERVICETITAN_CLAIM_UNAVAILABLE')
  expect(w.terrosCalls.filter((call) => call.body.onlyIfCustomField)).toHaveLength(1)
  expect(w.st.jobs.size).toBe(0)
  expect(w.st.customers).toHaveLength(0)
  expect(w.account.customFields[LINK_FIELD]).toBeUndefined()
  expect(w.logs.some((line) => line.startsWith('error: SERVICETITAN_CLAIM_UNAVAILABLE account=Account.example'))).toBe(
    true
  )
})

it('a claim refused as NotAuthorized fails the run once and creates no job', async () => {
  const w = world()
  captureLogs(w)
  w.denyClaimView()
  await expect(w.deliver('add')).rejects.toThrow('SERVICETITAN_CLAIM_UNAUTHORIZED')
  expect(w.logs.some((line) => line.startsWith('error: SERVICETITAN_CLAIM_UNAUTHORIZED account=Account.example'))).toBe(
    true
  )
  expect(w.terrosCalls.filter((call) => call.body.onlyIfCustomField)).toHaveLength(1)
  expect(w.st.jobs.size).toBe(0)
  expect(w.st.customers).toHaveLength(0)
})

it('two overlapping deliveries after the closer changes leave one active job', async () => {
  const w = world({ stLatencyMs: 40, terrosLatencyMs: 10 })
  captureLogs(w)
  await w.deliver('add')
  expect(w.st.jobs.size).toBe(1)
  w.event.attendee = { firstName: 'Other', lastName: 'Closer', clientUserId: '2001' }
  await Promise.all([w.deliver('update'), w.deliver('update')])
  expect(w.activeJobs()).toHaveLength(1)
  expect(w.account.customFields[LINK_FIELD]).toBe(w.link(w.activeJobs()[0]!))
})

it('an account whose externalLeadId another integration already set still gets its ServiceTitan job', async () => {
  const w = world()
  captureLogs(w)
  w.account.externalLeadId = 'example-crm-lead-42'
  await w.deliver('add')
  expect(w.st.jobs.size).toBe(1)
  expect(w.account.customFields[LINK_FIELD]).toBe(w.link([...w.st.jobs.keys()][0]!))
  expect(w.account.externalLeadId).toBe('example-crm-lead-42')
})
