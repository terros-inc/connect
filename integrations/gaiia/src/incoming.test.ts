import type {
  AccountData,
  AccountListInput,
  AccountUpdateInput,
  AccountUpsertInput,
  CustomFieldId,
  TerrosClient,
} from '@terros-inc/sdk'
import { vi } from 'vitest'
import {
  gaiiaApi,
  receiveEvent,
  type GaiiaEvent,
  type GaiiaOrder,
  type GaiiaReader,
  type WebhookConfig,
} from './incoming.ts'

const config: WebhookConfig = {
  slug: 'acme-fiber',
  orderLinkFieldId: 'CF.gaiiaOrderLink',
  orderIdFieldId: 'CF.gaiiaOrderId',
  gaiiaAccountIdFieldId: 'CF.gaiiaAccountId',
  accountLinkFieldId: 'CF.gaiiaAccountLink',
  statusFieldId: 'CF.gaiiaStatus',
  stageMappings: { INITIALIZED: 'S.sold', ACTIVE: 'S.installed' },
}
const CREATE_LINK = 'https://app.gaiia.com/acme-fiber/orders/active/create?email=user%40example.test'
const RESUME_URL = 'https://app.gaiia.com/acme-fiber/orders/active/order_01example/resume'

const ORDER: GaiiaOrder = {
  id: 'order_01example',
  status: 'IN_PROGRESS',
  resumeUrl: RESUME_URL,
  terrosAccountId: 'Account.example',
}
const SUBMITTED: GaiiaOrder = {
  ...ORDER,
  status: 'INITIALIZED',
  account: { id: 'account_01example', readableId: 1042 },
}

// Gaiia's envelope, as its event definitions describe it.
function event(eventName: string, objectId: string, payload: GaiiaEvent['payload'] = {}): GaiiaEvent {
  return {
    id: 'event_01example',
    eventName,
    webhookId: 'webhook_01example',
    objectId,
    createdAt: '2026-12-24T18:00:00.000Z',
    payload,
  } as GaiiaEvent
}
const created = event('order.created', ORDER.id, {
  createdAt: '2026-12-24T18:00:00.000Z',
  mode: 'ORDER',
  status: 'IN_PROGRESS',
} as GaiiaEvent['payload'])
const initialized = event('order.status_updated', ORDER.id, {
  newStatus: 'INITIALIZED',
  previousStatus: 'SUBMITTED',
} as GaiiaEvent['payload'])
const abandoned = event('order.abandoned', ORDER.id, {
  orderId: ORDER.id,
  resumeOrderUrl: RESUME_URL,
} as GaiiaEvent['payload'])
const accountStatus = (from: string, to: string) =>
  event('account.status_updated', 'account_01example', {
    previousStatus: { type: from },
    newStatus: { type: to },
  } as GaiiaEvent['payload'])

function fakeGaiia(order: GaiiaOrder | undefined, status = 'PENDING') {
  return {
    order: vi.fn(async () => order),
    accountStatus: vi.fn(async () => status),
  } satisfies GaiiaReader
}

// An in-memory Terros: get throws NotFound like the API, list filters on a custom field, and update applies a patch.
function fakeTerros(customFields: Record<string, string> = { [config.orderLinkFieldId]: CREATE_LINK }) {
  const accounts = new Map<string, AccountData>([
    ['Account.example', { accountId: 'Account.example', statusHistory: [], customFields } as AccountData],
  ])
  const writes: AccountUpdateInput[] = []
  const stages: string[] = []
  const client = {
    account: {
      get: vi.fn(async ({ accountId }: { accountId: string }) => {
        const account = accounts.get(accountId)
        if (!account)
          throw Object.assign(new Error('NotFound: Entity not found'), { name: 'TerrosApiError', code: 'NotFound' })
        return { type: 'success', account: structuredClone(account) }
      }),
      list: vi.fn(async ({ searchInput }: AccountListInput) => {
        const [field, filter] = Object.entries(searchInput?.customFields ?? {})[0] as [string, { values: string[] }]
        const matches = [...accounts.values()].filter((a) =>
          filter.values.includes(a.customFields?.[field as CustomFieldId] as string)
        )
        return { type: 'success', accounts: matches.map((a) => structuredClone(a)) }
      }),
      update: vi.fn(async (input: AccountUpdateInput) => {
        writes.push(input)
        const account = accounts.get(input.account.accountId)!
        account.customFields = { ...account.customFields, ...input.account.customFieldsPatch }
        return { type: 'success', account }
      }),
      upsert: vi.fn(async (input: AccountUpsertInput) => {
        stages.push(input.account.workflowTarget!)
        return { type: 'success' }
      }),
    },
  }
  const fields = () => accounts.get('Account.example')!.customFields
  return { client: client as unknown as Pick<TerrosClient, 'account'>, writes, stages, fields }
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

describe('receiveEvent', () => {
  // The agent's link must switch from create to resume, or a second click starts a second Gaiia order.
  it('stores the order ID and replaces the create link with the resume link on order.created', async () => {
    const terros = fakeTerros()

    await receiveEvent(created, config, fakeGaiia(ORDER), terros.client)
    await receiveEvent(created, config, fakeGaiia(ORDER), terros.client)

    expect(terros.fields()).toMatchObject({ 'CF.gaiiaOrderLink': RESUME_URL, 'CF.gaiiaOrderId': ORDER.id })
    expect(terros.writes).toHaveLength(1)
  })

  it('builds the resume link from the order ID when Gaiia returns none', async () => {
    const terros = fakeTerros()

    await receiveEvent(created, config, fakeGaiia({ ...ORDER, resumeUrl: undefined }), terros.client)

    expect(terros.fields()?.['CF.gaiiaOrderLink']).toBe(RESUME_URL)
  })

  // The double-click window can create two orders for one account; a late event must not repoint the link.
  it('keeps the order already stored when an event for another order arrives', async () => {
    const terros = fakeTerros({
      'CF.gaiiaOrderId': 'order_02example',
      'CF.gaiiaOrderLink': 'https://example.test/resume',
    })

    await receiveEvent(created, config, fakeGaiia(ORDER), terros.client)

    expect(terros.writes).toEqual([])
  })

  it('links the Gaiia account and applies the INITIALIZED stage once', async () => {
    const terros = fakeTerros()

    await receiveEvent(initialized, config, fakeGaiia(SUBMITTED), terros.client)
    await receiveEvent(initialized, config, fakeGaiia(SUBMITTED), terros.client)

    expect(terros.fields()).toMatchObject({
      'CF.gaiiaOrderId': ORDER.id,
      'CF.gaiiaOrderLink': RESUME_URL,
      'CF.gaiiaAccountId': 'account_01example',
      'CF.gaiiaAccountLink': 'https://app.gaiia.com/acme-fiber/accounts/1042/overview',
      'CF.gaiiaStatus': 'INITIALIZED',
    })
    expect(terros.stages).toEqual(['S.sold'])
    expect(terros.writes).toHaveLength(1)
  })

  // A retried INITIALIZED after the account went ACTIVE would move the account back a stage.
  it('never downgrades the status when INITIALIZED arrives after an account status update', async () => {
    const terros = fakeTerros()
    await receiveEvent(initialized, config, fakeGaiia(SUBMITTED), terros.client)
    await receiveEvent(accountStatus('PENDING', 'ACTIVE'), config, fakeGaiia(SUBMITTED, 'ACTIVE'), terros.client)

    await receiveEvent(initialized, config, fakeGaiia(SUBMITTED), terros.client)

    expect(terros.fields()?.['CF.gaiiaStatus']).toBe('ACTIVE')
    expect(terros.stages).toEqual(['S.sold', 'S.installed'])
  })

  it('records an abandoned order and keeps its resume link and IDs', async () => {
    const terros = fakeTerros()
    await receiveEvent(created, config, fakeGaiia(ORDER), terros.client)

    await receiveEvent(abandoned, config, fakeGaiia(ORDER), terros.client)

    expect(terros.fields()).toMatchObject({
      'CF.gaiiaOrderLink': RESUME_URL,
      'CF.gaiiaOrderId': ORDER.id,
      'CF.gaiiaStatus': 'ABANDONED',
    })
    expect(terros.stages).toEqual([])
  })

  it('ignores an abandoned event for an order that was since submitted', async () => {
    const terros = fakeTerros()
    await receiveEvent(initialized, config, fakeGaiia(SUBMITTED), terros.client)

    await receiveEvent(abandoned, config, fakeGaiia(SUBMITTED), terros.client)

    expect(terros.fields()?.['CF.gaiiaStatus']).toBe('INITIALIZED')
  })

  // The event's newStatus can be stale when deliveries arrive out of order; Gaiia's current status is what lands.
  it('applies the current Gaiia account status, not an older delivered one', async () => {
    const terros = fakeTerros()
    await receiveEvent(initialized, config, fakeGaiia(SUBMITTED), terros.client)
    await receiveEvent(accountStatus('PENDING', 'ACTIVE'), config, fakeGaiia(SUBMITTED, 'ACTIVE'), terros.client)

    await receiveEvent(accountStatus('LEAD', 'PENDING'), config, fakeGaiia(SUBMITTED, 'ACTIVE'), terros.client)

    expect(terros.fields()?.['CF.gaiiaStatus']).toBe('ACTIVE')
    expect(terros.stages).toEqual(['S.sold', 'S.installed'])
  })

  it('records an unmapped account status without moving the stage', async () => {
    const terros = fakeTerros({ 'CF.gaiiaAccountId': 'account_01example', 'CF.gaiiaStatus': 'ACTIVE' })

    await receiveEvent(accountStatus('ACTIVE', 'SUSPENDED'), config, fakeGaiia(SUBMITTED, 'SUSPENDED'), terros.client)

    expect(terros.fields()?.['CF.gaiiaStatus']).toBe('SUSPENDED')
    expect(terros.stages).toEqual([])
  })

  it.each([
    ['an order without terros_account_id', created, { ...ORDER, terrosAccountId: undefined }],
    ['an order whose Terros account does not exist', created, { ...ORDER, terrosAccountId: 'Account.missing' }],
    ['an order Gaiia cannot find', created, undefined],
    ['an account status for an unlinked Gaiia account', accountStatus('PENDING', 'ACTIVE'), SUBMITTED],
    ['a deferred work-order event', event('work_order.created', 'workorder_01example'), SUBMITTED],
    [
      'an order status other than INITIALIZED',
      event('order.status_updated', ORDER.id, { newStatus: 'COMPLETED' }),
      SUBMITTED,
    ],
  ])('skips %s without failing the delivery', async (_name, received, order) => {
    const terros = fakeTerros()

    await receiveEvent(received, config, fakeGaiia(order as GaiiaOrder | undefined, 'ACTIVE'), terros.client)

    expect(terros.writes).toEqual([])
    expect(terros.stages).toEqual([])
  })

  it('makes no Terros write in a dry run', async () => {
    const terros = fakeTerros()

    await receiveEvent(initialized, { ...config, dryRun: 'true' }, fakeGaiia(SUBMITTED), terros.client)

    expect(terros.writes).toEqual([])
    expect(terros.stages).toEqual([])
  })
})

describe('gaiiaApi', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  // Order metadata comes back as key/value nodes; reading the wrong shape would skip every event as unmatched.
  it('reads the order with the API key and finds terros_account_id in its metadata', async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
      Response.json({
        data: {
          order: {
            id: ORDER.id,
            status: 'IN_PROGRESS',
            resumeUrl: RESUME_URL,
            orderMetadata: {
              nodes: [
                { key: 'source', value: 'door' },
                { key: 'terros_account_id', value: 'Account.example' },
              ],
            },
            account: null,
          },
        },
      })
    )
    vi.stubGlobal('fetch', fetch)

    const order = await gaiiaApi('test-key').order(ORDER.id)

    expect(order).toMatchObject({ id: ORDER.id, resumeUrl: RESUME_URL, terrosAccountId: 'Account.example' })
    const [url, init] = fetch.mock.calls[0]!
    expect(url).toBe('https://api.gaiia.com/api/v1')
    expect(new Headers(init.headers).get('X-Gaiia-Api-Key')).toBe('test-key')
    expect(JSON.parse(init.body as string).variables).toEqual({ id: ORDER.id })
  })

  // A bad key cannot succeed on retry, so it must fail as the installer's problem instead of retrying forever.
  it('fails permanently when Gaiia rejects the API key', async () => {
    vi.stubGlobal('fetch', async () =>
      Response.json({
        errors: [
          { message: 'Either no API key was provided, or it was invalid.', extensions: { code: 'UNAUTHENTICATED' } },
        ],
      })
    )

    await expect(gaiiaApi('bad-key').accountStatus('account_01example')).rejects.toMatchObject({
      name: 'IntegrationError',
    })
  })
})
