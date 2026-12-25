import type { AccountData, AccountWebhook, TerrosClient } from '@terros-inc/sdk'
import { vi } from 'vitest'
import { buildOrderLink, syncOrderLink, type ScriptConfig } from './outgoing.ts'

const LINK_FIELD = 'CF.gaiiaOrderLink'
const config: ScriptConfig = { slug: 'acme-fiber', orderLinkFieldId: LINK_FIELD }

const stored: AccountData = {
  accountId: 'Account.example',
  statusHistory: [],
  resident: { firstName: 'Zoë', lastName: 'Example', email: 'pat+door@example.test', phone: '(555) 555-0100' },
  location: {
    line1: '123 Main St',
    line2: 'Apt 4',
    locality: 'Springfield',
    countrySubd: 'UT',
    postal1: '84000',
    oneLine: '123 Main St Apt 4, Springfield, UT 84000',
    latlng: { latitude: 40.5, longitude: -111.9 },
  },
}

const update: AccountWebhook = {
  entity: 'Account',
  action: 'update',
  data: { id: 'Account.example', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' },
}

function params(link: string): URLSearchParams {
  const url = new URL(link)
  expect(url.origin + url.pathname).toBe('https://app.gaiia.com/acme-fiber/orders/active/create')
  return url.searchParams
}

function fakeTerros(account: AccountData) {
  const updates: unknown[] = []
  const client = {
    account: {
      get: vi.fn(async () => ({ account })),
      update: vi.fn(async (input: unknown) => {
        updates.push(input)
        return { account }
      }),
    },
  } as unknown as Pick<TerrosClient, 'account'>
  return { client, updates }
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  // The link is built locally and holds no Gaiia credentials, so any network call here is a bug.
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw Error('The order link must not call Gaiia')
    })
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('buildOrderLink', () => {
  // A + or & left raw would turn into a space or split the parameter, so Gaiia would get a wrong email.
  it('encodes every value with encodeURIComponent', () => {
    const link = buildOrderLink('acme-fiber', stored, {})

    expect(link).toContain('email=pat%2Bdoor%40example.test')
    expect(link).toContain('first-name=Zo%C3%AB')
    expect(link).toContain('Main%20St')
    expect(link).not.toMatch(/[ +]/)
    expect(params(link).get('email')).toBe('pat+door@example.test')
  })

  // Gaiia reads address and metadata as single JSON objects; a wrong split checks availability at the wrong place.
  it('maps the resident, the split street address and the Terros account ID', () => {
    const query = params(buildOrderLink('acme-fiber', stored, {}))

    expect(query.get('first-name')).toBe('Zoë')
    expect(query.get('last-name')).toBe('Example')
    expect(query.get('mobile-phone')).toBe('+15555550100')
    expect(JSON.parse(query.get('address')!)).toEqual({
      premise: '123',
      thoroughfare: 'Main St',
      line2: 'Apt 4',
      locality: 'Springfield',
      region: 'UT',
      postalCode: '84000',
      latitude: 40.5,
      longitude: -111.9,
    })
    expect(JSON.parse(query.get('metadata')!)).toEqual({ terros_account_id: 'Account.example' })
    expect(query.has('home-phone')).toBe(false)
    expect(query.has('account-name')).toBe(false)
  })

  // Mixing people would open an order with one person's name and another's email.
  it('falls back to the homeowner as a whole when the resident has no contact details', () => {
    const query = params(
      buildOrderLink(
        'acme-fiber',
        {
          ...stored,
          resident: { firstName: ' ' },
          homeowner: { firstName: 'Sam', email: 'owner@example.test' },
        },
        {}
      )
    )

    expect(query.get('first-name')).toBe('Sam')
    expect(query.get('email')).toBe('owner@example.test')
    expect(query.has('last-name')).toBe(false)
  })

  // A blank install default would hide Gaiia's picker with an empty choice instead of letting the agent pick.
  it('omits blank values, uses the unit number for line2 and sends only configured install defaults', () => {
    const query = params(
      buildOrderLink(
        'acme-fiber',
        {
          accountId: 'Account.example',
          location: {
            ...stored.location!,
            line1: 'Rural Route',
            line2: '',
            unitNbr: '7',
            latlng: { latitude: 0, longitude: 0 },
          },
        },
        { accountType: 'residential', language: ' ', productTypes: 'internet,television', products: '' }
      )
    )

    expect([...query.keys()]).toEqual(['address', 'metadata', 'account-type', 'product-types'])
    expect(JSON.parse(query.get('address')!)).toEqual({
      thoroughfare: 'Rural Route',
      line2: '7',
      locality: 'Springfield',
      region: 'UT',
      postalCode: '84000',
    })
    expect(query.get('product-types')).toBe('internet,television')
  })
})

describe('syncOrderLink', () => {
  it('writes the create link to the configured custom field only', async () => {
    const { client, updates } = fakeTerros(stored)

    await syncOrderLink(update, config, client)

    expect(updates).toEqual([
      {
        account: {
          accountId: 'Account.example',
          customFieldsPatch: { [LINK_FIELD]: buildOrderLink('acme-fiber', stored, config) },
        },
        onlyIfCustomField: { fieldId: LINK_FIELD },
      },
    ])
  })

  // The webhook can store the resume link between this script's read and write; a create link over it would let the
  // next click start a second order.
  it('keeps a resume link the webhook stored while the script ran', async () => {
    const { client } = fakeTerros(stored)
    vi.mocked(client.account.update).mockRejectedValueOnce(
      Object.assign(new Error('Conflict'), { name: 'TerrosApiError', code: 'Conflict' })
    )

    await expect(syncOrderLink(update, config, client)).resolves.toBeUndefined()
  })

  // A rep who clicks again after Gaiia created the order must resume it, not start a second order.
  it('never replaces a stored resume link', async () => {
    const resume = 'https://app.gaiia.com/acme-fiber/orders/active/order-1/resume'
    const { client, updates } = fakeTerros({ ...stored, customFields: { [LINK_FIELD]: resume } })

    await syncOrderLink(update, config, client)

    expect(updates).toEqual([])
  })

  // The link write itself triggers an account update; writing again would loop forever.
  it('refreshes a stale create link and stops once the stored link is current', async () => {
    const stale = 'https://app.gaiia.com/acme-fiber/orders/active/create?metadata=%7B%7D'
    const first = fakeTerros({ ...stored, customFields: { [LINK_FIELD]: stale } })
    await syncOrderLink(update, config, first.client)
    expect(first.updates).toHaveLength(1)

    const current = buildOrderLink('acme-fiber', stored, config)
    const second = fakeTerros({ ...stored, customFields: { [LINK_FIELD]: current } })
    await syncOrderLink(update, config, second.client)
    expect(second.updates).toEqual([])
  })

  it('makes no Terros write in a dry run', async () => {
    const { client, updates } = fakeTerros(stored)

    await syncOrderLink(update, { ...config, dryRun: 'true' }, client)

    expect(updates).toEqual([])
  })

  it('refuses a slug that is a URL rather than the short name', async () => {
    const { client } = fakeTerros(stored)

    await expect(syncOrderLink(update, { ...config, slug: 'https://app.gaiia.com/acme' }, client)).rejects.toThrow(
      'Gaiia slug is required'
    )
  })
})
