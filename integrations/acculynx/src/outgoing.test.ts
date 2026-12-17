import { type AccountWebhookData, IntegrationError, PermanentError } from '@terros-inc/sdk'
import manifest from '../terros.json' with { type: 'json' }
import { contactTypes, fakeAccuLynx, fakeTerros } from './fakeAccuLynx.ts'
import { handler, sendAccount as sendAccountWithConfig, toSyncState } from './outgoing.ts'
import {
  getAddressCountry,
  getRecordType,
  isSyncUpdatesOn,
  isTestModeOn,
  matchesAccountFilter,
  toAccuLynxJob,
  toAccuLynxPhone,
} from './records.ts'

async function sendAccount(...args: Parameters<typeof sendAccountWithConfig>): Promise<void> {
  args[1] = { contactTypeId: 'type-configured', ...args[1] }
  return sendAccountWithConfig(...args)
}

function account(overrides: Partial<AccountWebhookData> = {}): AccountWebhookData {
  return {
    id: 'Account.example',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    workflowState: { workflowId: 'WF.north', stageId: 'S.example', stageName: 'New Lead' },
    resident: { firstName: 'Pat', lastName: 'Example', email: 'pat@example.test', phone: '+1 312 555 0100' },
    address: {
      line1: '1 Main St',
      locality: 'Springfield',
      countrySubd: 'IL',
      postal1: '62701',
      latlng: { latitude: 0, longitude: 0 },
    },
    ...overrides,
  }
}

function owner(
  overrides: Partial<NonNullable<AccountWebhookData['owner']>> = {}
): NonNullable<AccountWebhookData['owner']> {
  return {
    userId: 'U.example',
    firstName: 'Pat',
    lastName: 'Example',
    email: 'user@example.test',
    ...overrides,
  }
}

const created = {
  'POST /contacts/search': { body: { items: [] } },
  'POST /contacts': { status: 201, body: { id: 'contact-1' } },
  'POST /jobs': { status: 201, body: { id: 'job-1' } },
  'POST /jobs/external-references': { status: 201, body: {} },
}

function savedState(
  sentNoteIds: string[] = [],
  extra: { job?: boolean; leadSourceId?: string; country?: string } = {}
): string {
  const input = account(
    extra.job ? { address: { ...account().address!, country: (extra.country ?? 'US') as 'US' | 'CA' | 'PR' } } : {}
  )
  return JSON.stringify(
    toSyncState(
      input,
      { recordType: extra.job ? 'job' : 'contact', leadSourceId: extra.leadSourceId },
      extra.job ? 'job' : 'contact',
      sentNoteIds
    )
  )
}

function fakeLinkedTerros(
  state: string,
  current = account({ externalLeadId: 'contact-1' })
): ReturnType<typeof fakeTerros> {
  const location = current.address ? { ...current.address } : undefined
  if (location) {
    delete location.country
    delete location.line2
  }
  return fakeTerros(
    'success',
    { 'CF.syncstate': state },
    {
      accountId: current.id,
      homeowner: {
        firstName: 'Location',
        lastName: 'Resident',
        email: 'location@example.test',
        phone: '312-555-0188',
      },
      resident: current.resident,
      location,
      notes: current.notes,
      externalLeadId: current.externalLeadId ?? 'contact-1',
    }
  )
}

describe('sendAccount', () => {
  // Prevents a job without its contact, an unlinked account (sent again on every change), a job the
  // webhook cannot trace back to the account, or the Terros "City, ST ZIP" line landing in AccuLynx's apartment field.
  test("recordType 'job' creates the contact, a job for it, links the account, and tags the job", async () => {
    const { client, calls, clock } = fakeAccuLynx(created)
    const { terros, updates } = fakeTerros()
    await clock.sleep(Date.parse('2026-01-02T23:30:00Z'))
    const input = account({ address: { ...account().address!, line2: 'Anytown, ST 12345' } })

    await sendAccount(input, { recordType: 'job', addressCountry: 'US' }, client, terros)

    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'POST /contacts/search',
      'POST /contacts',
      'POST /jobs',
      'POST /jobs/external-references',
      'GET /jobs/job-1',
    ])
    expect(calls[0]!.body).toMatchObject({
      searchTerm: 'Example',
      startDate: '2025-12-31',
      endDate: '2026-01-03',
      sort: { sortColumn: 'CreatedDate' },
    })
    expect(calls[1]!.body).toMatchObject({
      firstName: 'Pat',
      lastName: 'Example',
      crossReference: 'Account.example',
      contactTypeIds: ['type-configured'],
      phoneNumbers: [{ number: '3125550100', type: 'Home', primary: true }],
      emailAddresses: [{ address: 'pat@example.test', type: 'Personal', primary: true }],
    })
    expect((calls[1]!.body as { mailingAddress: unknown }).mailingAddress).toEqual({
      street1: '1 Main St',
      city: 'Springfield',
      zipCode: '62701',
    })
    expect(calls[2]!.body).toMatchObject({ contact: { id: 'contact-1' } })
    expect(calls[2]!.body).not.toHaveProperty('jobCategory')
    expect((calls[2]!.body as { locationAddress: unknown }).locationAddress).toEqual({
      street1: '1 Main St',
      city: 'Springfield',
      state: 'IL',
      country: 'US',
      zipCode: '62701',
    })
    expect(calls[3]!.body).toEqual({ jobId: 'job-1', source: 'Terros', projectId: 'Account.example' })
    expect(updates).toEqual([{ account: { accountId: 'Account.example', externalLeadId: 'job-1' } }])
  })

  // Prevents a case-only email difference from leaving a created job unassigned, and verifies the configured
  // category reaches the create request rather than being mistaken for a later update setting. The second page
  // also prevents larger AccuLynx companies from matching only their first 25 active users.
  test('creates a categorized job and assigns the email-matched company representative', async () => {
    const firstPage = Array.from({ length: 25 }, (_, index) => ({
      id: `other-${index}`,
      email: `other${index}@example.test`,
    }))
    const { client, calls } = fakeAccuLynx({
      ...created,
      'GET /users?pageSize=25&pageStartIndex=0': { body: { items: firstPage } },
      'GET /users?pageSize=25&pageStartIndex=25': {
        body: { items: [{ id: 'user-1', email: ' USER@EXAMPLE.TEST ' }] },
      },
      'POST /jobs/job-1/representatives/company': { status: 204 },
    })

    await sendAccount(
      account({ owner: owner({ email: 'user@example.test' }) }),
      { recordType: 'job', jobCategoryId: 12 },
      client,
      fakeTerros().terros
    )

    expect(calls.find((call) => call.path === '/jobs')?.body).toMatchObject({ jobCategory: { id: 12 } })
    expect(calls.filter((call) => call.path === '/users').map((call) => call.query)).toEqual([
      '?pageSize=25&pageStartIndex=0',
      '?pageSize=25&pageStartIndex=25',
    ])
    expect(calls.find((call) => call.path.endsWith('/representatives/company'))?.body).toEqual({ id: 'user-1' })
  })

  // These incomplete mappings are normal configuration/data states and must not prevent the already-created job
  // from being linked back to Terros.
  test.each([
    ['the account has no rep', undefined, undefined],
    ['the rep has no email', owner({ email: undefined }), undefined],
    ['no AccuLynx user matches', owner(), { body: { items: [{ id: 'user-2', email: 'other@example.test' }] } }],
  ])('creates the job without a representative when %s', async (_case, accountOwner, usersReply) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const replies = usersReply ? { ...created, 'GET /users': usersReply } : created
    const { client, calls } = fakeAccuLynx(replies)
    const { terros, updates } = fakeTerros()

    await sendAccount(account({ owner: accountOwner }), { recordType: 'job' }, client, terros)

    expect(calls.some((call) => call.path.endsWith('/representatives/company'))).toBe(false)
    expect(updates).toEqual([{ account: { accountId: 'Account.example', externalLeadId: 'job-1' } }])
    expect(log.mock.calls.flat().join(' ')).toContain('unassigned')
    log.mockRestore()
  })

  // A rejected assignment happens after the durable external reference and must not discard the job or make the
  // whole delivery retry its create path.
  test('links the created job when representative assignment fails', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const { client, calls } = fakeAccuLynx({
      ...created,
      'GET /users': { body: { items: [{ id: 'user-1', email: 'user@example.test' }] } },
      'POST /jobs/job-1/representatives/company': { status: 500 },
    })
    const { terros, updates } = fakeTerros()

    await sendAccount(account({ owner: owner() }), { recordType: 'job' }, client, terros)

    expect(calls.filter((call) => call.path === '/jobs')).toHaveLength(1)
    expect(calls.findIndex((call) => call.path === '/jobs/external-references')).toBeLessThan(
      calls.findIndex((call) => call.path.endsWith('/representatives/company'))
    )
    expect(updates).toEqual([{ account: { accountId: 'Account.example', externalLeadId: 'job-1' } }])
    expect(log.mock.calls.flat().join(' ')).toContain('representative assignment failed')
    log.mockRestore()
  })

  test("recordType 'contact' links the contact and creates no job", async () => {
    const { client, calls } = fakeAccuLynx(created)
    const { terros, updates } = fakeTerros()

    await sendAccount(account(), { recordType: 'contact' }, client, terros)

    expect(calls.map((call) => call.path)).toEqual(['/contacts/search', '/contacts', '/contacts/contact-1'])
    expect(updates).toEqual([{ account: { accountId: 'Account.example', externalLeadId: 'contact-1' } }])
  })

  // Prevents a note that existed at first send from being appended again when update sync handles the link event.
  test('an update-enabled create saves its field fingerprint and initial note IDs with the link', async () => {
    const { client } = fakeAccuLynx(created)
    const { terros, updates } = fakeTerros()
    await sendAccount(
      account({
        notes: [{ noteId: 'Note.example', text: 'Initial note', timestamp: 1, userId: 'U.example' }],
      }),
      { recordType: 'contact', syncUpdates: 'true', syncStateFieldId: 'CF.syncstate' },
      client,
      terros
    )

    const saved = updates[0] as { account: { externalLeadId: string; customFieldsPatch: Record<string, string> } }
    expect(saved.account.externalLeadId).toBe('contact-1')
    expect(JSON.parse(saved.account.customFieldsPatch['CF.syncstate']!)).toMatchObject({
      version: 1,
      fingerprint: expect.any(String),
      sentNoteIds: ['Note.example'],
    })

    const replay = fakeAccuLynx({})
    const linked = account({
      externalLeadId: 'contact-1',
      notes: [{ noteId: 'Note.example', text: 'Initial note', timestamp: 1, userId: 'U.example' }],
    })
    const replayTerros = fakeLinkedTerros(saved.account.customFieldsPatch['CF.syncstate']!, linked)
    await sendAccount(
      linked,
      { recordType: 'contact', syncUpdates: 'true', syncStateFieldId: 'CF.syncstate' },
      replay.client,
      replayTerros.terros
    )
    expect(replay.calls).toEqual([])
    expect(replayTerros.updates).toEqual([])
  })

  // Prevents a bad update-sync configuration from creating an unlinked vendor record on every retry.
  test('update sync validates its state field before any AccuLynx request', async () => {
    const fake = fakeAccuLynx(created)

    await expect(
      sendAccount(account(), { recordType: 'contact', syncUpdates: 'true' }, fake.client, fakeTerros().terros)
    ).rejects.toThrow('syncStateFieldId')
    expect(fake.calls).toEqual([])
  })

  test('configured contactTypeId is trimmed before contact creation', async () => {
    const { client, calls } = fakeAccuLynx(created)

    await sendAccountWithConfig(
      account(),
      { recordType: 'contact', contactTypeId: '  type-configured  ' },
      client,
      fakeTerros().terros
    )

    expect(calls.find((call) => call.path === '/contacts')?.body).toMatchObject({
      contactTypeIds: ['type-configured'],
    })
  })

  test.each([
    {
      name: 'one default',
      types: [
        { id: 'type-general', name: 'General Contact', isDefault: false },
        { id: 'type-customer', name: 'Customer', isDefault: true },
      ],
      expected: 'type-customer',
    },
    {
      name: 'Customer and another default',
      types: [
        { id: 'type-general', name: 'General Contact', isDefault: true },
        { id: 'type-customer', name: 'cUsToMeR', isDefault: true },
      ],
      expected: 'type-customer',
    },
    {
      name: 'several defaults without Customer',
      types: [
        { id: 'type-first', name: 'Primary', isDefault: true },
        { id: 'type-second', name: 'Secondary', isDefault: true },
      ],
      expected: 'type-first',
    },
  ])('blank contactTypeId uses $name', async ({ types, expected }) => {
    const { client, calls } = fakeAccuLynx({
      ...created,
      'GET /contacts/contact-types': contactTypes(...types),
    })

    await sendAccount(account(), { recordType: 'contact', contactTypeId: '' }, client, fakeTerros().terros)

    expect(calls.filter((call) => call.path === '/contacts/contact-types')).toHaveLength(1)
    expect(calls.find((call) => call.path === '/contacts')?.body).toMatchObject({ contactTypeIds: [expected] })
  })

  // Prevents a partial write when the install has no usable configured or default contact type.
  test.each([
    ['an empty list', contactTypes()],
    ['no marked default', contactTypes({ id: 'type-general', name: 'General Contact', isDefault: false })],
    ['a failed list call', { status: 500, body: { title: 'Unavailable' } }],
  ])('blank contactTypeId fails before creating anything for %s', async (_name, reply) => {
    const { client, calls } = fakeAccuLynx({ ...created, 'GET /contacts/contact-types': reply })

    await expect(
      sendAccount(account(), { recordType: 'job', contactTypeId: '' }, client, fakeTerros().terros)
    ).rejects.toThrow('contactTypeId')

    expect(calls.filter((call) => call.method === 'POST')).toEqual([])
  })

  // Prevents silently selecting no type when the location's default is beyond the first API page.
  test('contact types after the first page are considered', async () => {
    const firstPage = Array.from({ length: 25 }, (_, index) => ({
      id: `type-${index}`,
      name: `Type ${index}`,
      isDefault: false,
    }))
    const { client, calls } = fakeAccuLynx({
      ...created,
      'GET /contacts/contact-types?pageSize=25&pageStartIndex=0': contactTypes(...firstPage),
      'GET /contacts/contact-types?pageSize=25&pageStartIndex=1': contactTypes({
        id: 'type-later',
        name: 'Customer',
        isDefault: true,
      }),
    })

    await sendAccount(account(), { recordType: 'contact', contactTypeId: '' }, client, fakeTerros().terros)

    expect(calls.filter((call) => call.path === '/contacts/contact-types').map((call) => call.query)).toEqual([
      '?pageSize=25&pageStartIndex=0',
      '?pageSize=25&pageStartIndex=1',
    ])
    expect(calls.find((call) => call.path === '/contacts')?.body).toMatchObject({
      contactTypeIds: ['type-later'],
    })
  })

  // Prevents a failed delivery when a full page of other contacts is the last one: AccuLynx answers the next page
  // with 416.
  test('a 416 after a full page ends the contact search', async () => {
    const others = Array.from({ length: 25 }, (_, index) => ({
      id: `contact-${index}`,
      crossReference: 'Account.other',
    }))
    const { client, calls } = fakeAccuLynx({
      ...created,
      'POST /contacts/search': [{ body: { items: others } }, { status: 416 }],
    })
    const { terros, updates } = fakeTerros()

    await sendAccount(account(), { recordType: 'contact' }, client, terros)

    expect(calls.map((call) => call.path)).toEqual([
      '/contacts/search',
      '/contacts/search',
      '/contacts',
      '/contacts/contact-1',
    ])
    expect(updates).toEqual([{ account: { accountId: 'Account.example', externalLeadId: 'contact-1' } }])
  })

  // Prevents duplicate AccuLynx records on every account change, sends to the wrong location, and a silent
  // default direction when the install was not configured.
  test('sends nothing for a linked account, an account of another location, or a missing recordType', async () => {
    const { client, calls } = fakeAccuLynx(created)
    const { terros, updates } = fakeTerros()

    await sendAccount(account({ externalLeadId: 'job-0' }), { recordType: 'job' }, client, terros)
    await sendAccount(
      account(),
      { recordType: 'job', accountFilterField: 'workflowState.workflowId', accountFilterValues: 'WF.south, WF.west' },
      client,
      terros
    )
    await expect(sendAccount(account(), {}, client, terros)).rejects.toThrow('recordType')

    expect(calls).toEqual([])
    expect(updates).toEqual([])
  })

  test('sends an account whose filter value is listed', async () => {
    const { client, calls } = fakeAccuLynx(created)
    const { terros } = fakeTerros()

    await sendAccount(
      account(),
      {
        recordType: 'contact',
        accountFilterField: 'workflowState.workflowId',
        accountFilterValues: 'WF.south,WF.north',
      },
      client,
      terros
    )

    expect(calls.map((call) => call.path)).toEqual(['/contacts/search', '/contacts', '/contacts/contact-1'])
  })

  // Prevents an optional diagnostic endpoint from breaking a valid configured-ID install check, while ensuring the
  // check cannot create a customer-visible record or mark the Terros account as linked.
  test('test mode with a configured ID skips contact-type listing and logs exact payloads without any write', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const { client, calls } = fakeAccuLynx(
      {
        'GET /company-settings': { body: { companyId: 'company-example', name: 'Acme Roofing' } },
        'GET /contacts/contact-types': { status: 500, body: { title: 'Unavailable' } },
      },
      true
    )
    const { terros, updates } = fakeTerros()

    await sendAccount(
      account({ workflowState: { workflowId: 'WF.north', stageId: 'S.example', stageName: 'Sold' } }),
      { recordType: 'job', triggerStages: 'Sold', addressCountry: 'US', testMode: 'true' },
      client,
      terros
    )

    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual(['GET /company-settings'])
    expect(updates).toEqual([])
    const output = log.mock.calls.flat().join('\n')
    expect(output).toContain('connection check succeeded')
    expect(output).toContain('DRY RUN: account Account.example qualifies')
    expect(output).toContain('DRY RUN: contact payload')
    expect(output).toContain('Using configured AccuLynx contact type')
    expect(output).toContain('"contactTypeIds":["type-configured"]')
    expect(output).toContain('"crossReference":"Account.example"')
    expect(output).toContain('DRY RUN: job payload')
    expect(output).toContain('"id":"<created-contact-id>"')
    expect(output).toContain('AccuLynx GET /company-settings -> 200')
    log.mockRestore()
  })

  // Prevents an Account remove dry run from failing on contact-type discovery even though it cannot create a contact.
  test('test-mode remove checks only the API key', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const fake = fakeAccuLynx(
      {
        'GET /company-settings': { body: { companyId: 'company-example', name: 'Acme Roofing' } },
        'GET /contacts/contact-types': { status: 500, body: { title: 'Unavailable' } },
      },
      true
    )
    vi.stubGlobal('fetch', fake.fetch)

    await handler({
      runId: 'ConnectRun.example',
      context: {
        payload: { entity: 'Account', action: 'remove', data: 'Account.example' },
        config: {
          scriptConfig: { testMode: 'true', contactTypeId: '' },
          secrets: { apiKey: 'key-example' },
        },
      },
    })

    expect(fake.calls.map((call) => `${call.method} ${call.path}`)).toEqual(['GET /company-settings'])
    expect(log.mock.calls.flat().join('\n')).toContain('Skipping AccuLynx send for Account remove')
    vi.unstubAllGlobals()
    log.mockRestore()
  })

  // Prevents an install with no API key saved from counting as a Terros failure and tripping the on-call alarm, while a
  // malformed webhook, which only Terros can cause, must still count against Terros.
  test('a missing API key is an IntegrationError, a webhook without account data is not', async () => {
    const run = (data: unknown, secrets: Record<string, string>) =>
      handler({
        runId: 'ConnectRun.example',
        context: {
          payload: { entity: 'Account', action: 'update', data },
          config: { scriptConfig: { contactTypeId: '' }, secrets },
        },
      } as never)

    const missingKey = await run(account(), {}).catch((error: unknown) => error)
    expect(missingKey).toBeInstanceOf(IntegrationError)
    expect(missingKey).toHaveProperty('message', 'No AccuLynx apiKey')

    const missingData = await run(undefined, { apiKey: 'key-example' }).catch((error: unknown) => error)
    expect(missingData).not.toBeInstanceOf(PermanentError)
    expect(missingData).toHaveProperty('message', 'Missing account data')
  })

  test.each([
    {
      types: [
        { id: 'type-general', name: 'General Contact', isDefault: true },
        { id: 'type-customer', name: 'Customer', isDefault: true },
      ],
      expected: 'type-customer',
      reason: 'default named Customer',
    },
    {
      types: [
        { id: 'type-primary', name: 'Primary', isDefault: true },
        { id: 'type-secondary', name: 'Secondary', isDefault: true },
      ],
      expected: 'type-primary',
      reason: 'first default',
    },
  ])('test mode reuses connection-check types and logs $reason', async ({ types, expected, reason }) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const { client, calls } = fakeAccuLynx(
      {
        'GET /company-settings': { body: { companyId: 'company-example', name: 'Acme Roofing' } },
        'GET /contacts/contact-types': contactTypes(...types),
      },
      true
    )

    await sendAccount(
      account(),
      { recordType: 'contact', contactTypeId: '', testMode: 'true' },
      client,
      fakeTerros().terros
    )

    expect(calls.filter((call) => call.path === '/contacts/contact-types')).toHaveLength(1)
    expect(calls.every((call) => call.method === 'GET')).toBe(true)
    const output = log.mock.calls.flat().join('\n')
    expect(output).toContain(reason)
    expect(output).toContain(`"contactTypeIds":["${expected}"]`)
    log.mockRestore()
  })

  // Prevents test mode from hiding why an account would not send, which would make rollout validation ambiguous.
  test('test mode logs every existing account skip reason and still makes no write', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const connection = {
      'GET /company-settings': { body: { companyId: 'company-example', name: 'Acme Roofing' } },
      'GET /contacts/contact-types': contactTypes({ id: 'type-customer', name: 'Customer', isDefault: true }),
    }
    const fake = fakeAccuLynx(connection, true)
    const terros = fakeTerros()

    await sendAccount(
      account(),
      { recordType: 'contact', triggerStages: 'Sold', testMode: 'on' },
      fake.client,
      terros.terros
    )
    await sendAccount(
      account(),
      {
        recordType: 'contact',
        accountFilterField: 'workflowState.workflowId',
        accountFilterValues: 'WF.south',
        testMode: 'yes',
      },
      fake.client,
      terros.terros
    )
    await sendAccount(
      account({ externalLeadId: 'contact-existing' }),
      { recordType: 'contact', testMode: '1' },
      fake.client,
      terros.terros
    )

    expect(fake.calls.every((call) => call.method === 'GET')).toBe(true)
    expect(terros.updates).toEqual([])
    const output = log.mock.calls.flat().join('\n')
    expect(output).toContain('current stage is not one of')
    expect(output).toContain('workflowState.workflowId is not one of')
    expect(output).toContain('already linked to AccuLynx record')
    log.mockRestore()
  })

  // Prevents a bad key from being mistaken for a successful dry run and ensures diagnostics cannot echo the key.
  test('a 401 connection check fails clearly and redacts the API key from every log', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const fake = fakeAccuLynx(
      { 'GET /company-settings': { status: 401, body: { message: 'key-example is invalid' } } },
      true
    )

    await expect(
      sendAccount(account(), { recordType: 'contact', testMode: 'true' }, fake.client, fakeTerros().terros)
    ).rejects.toThrow('401')

    const output = [...log.mock.calls, ...error.mock.calls].flat().join('\n')
    expect(output).toContain('API key is missing, invalid, or deactivated (401)')
    expect(output).toContain('[REDACTED]')
    expect(output).not.toContain('key-example')
    log.mockRestore()
    error.mockRestore()
  })

  // Prevents a misspelled safety switch from silently enabling live writes.
  test('an unknown testMode value is logged and treated as on', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    expect(isTestModeOn('ture')).toBe(true)
    expect(error).toHaveBeenCalledWith(expect.stringContaining('treating it as true'))
    error.mockRestore()
  })

  // Send writes its state field on every synced event; without the grant a hidden or role-restricted field is
  // refused to the install's key, so update sync fails as not authorized.
  test('declares the install field, state-field grant and permissions used by Send', () => {
    const send = manifest.scripts.find((script) => script.slug === 'acculynx-send')
    expect(send?.configSchema.find((field) => field.name === 'testMode')?.type).toBe('boolean')
    expect(send?.configSchema.find((field) => field.name === 'syncStateFieldId')).toMatchObject({
      customFieldAccess: 'write',
    })
    expect(send?.permissions).toEqual(['account:list', 'account:save'])
  })

  // Prevents early-stage accounts from being irreversibly created in AccuLynx while preserving name-valued settings
  // on existing installs.
  test('sends at a configured stage ID or legacy stage name', async () => {
    const skipped = fakeAccuLynx(created)
    const skippedTerros = fakeTerros()
    await sendAccount(
      account(),
      { recordType: 'contact', triggerStages: ' Appointment Set, Sold ' },
      skipped.client,
      skippedTerros.terros
    )

    const sentById = fakeAccuLynx(created)
    const sentByIdTerros = fakeTerros()
    await sendAccount(
      account({ workflowState: { workflowId: 'WF.north', stageId: 'S.example', stageName: 'Renamed' } }),
      { recordType: 'contact', triggerStages: 'S.example' },
      sentById.client,
      sentByIdTerros.terros
    )

    const sentByName = fakeAccuLynx(created)
    const sentByNameTerros = fakeTerros()
    await sendAccount(
      account({ workflowState: { workflowId: 'WF.north', stageId: 'S.example', stageName: '  SOLD  ' } }),
      { recordType: 'contact', triggerStages: 'Appointment Set, sold' },
      sentByName.client,
      sentByNameTerros.terros
    )

    expect(skipped.calls).toEqual([])
    expect(skippedTerros.updates).toEqual([])
    expect(sentById.calls.map((call) => call.path)).toEqual(['/contacts/search', '/contacts', '/contacts/contact-1'])
    expect(sentByName.calls.map((call) => call.path)).toEqual(['/contacts/search', '/contacts', '/contacts/contact-1'])
  })

  // Prevents an account belonging to several teams from being skipped or routed to the wrong location, and proves
  // the independent stage and market restrictions both apply.
  test.each([
    {
      field: 'owner.memberOf',
      values: 'Market A',
      owner: {
        userId: 'U.example' as const,
        firstName: 'Pat',
        lastName: 'Example',
        email: 'user@example.test',
        memberOf: [
          { teamId: 'Team.other' as const, name: 'Market B' },
          { teamId: 'Team.market' as const, name: 'Market A' },
        ],
      },
    },
    {
      field: 'owner.teamIds',
      values: 'Team.market',
      owner: {
        userId: 'U.example' as const,
        firstName: 'Pat',
        lastName: 'Example',
        email: 'user@example.test',
        teamIds: ['Team.other' as const, 'Team.market' as const],
      },
    },
  ])('matches any value in $field while also requiring the trigger stage', async ({ field, values, owner }) => {
    const matching = fakeAccuLynx(created)
    await sendAccount(
      account({ owner, workflowState: { workflowId: 'WF.north', stageId: 'S.example', stageName: 'Sold' } }),
      { recordType: 'contact', triggerStages: 'Sold', accountFilterField: field, accountFilterValues: values },
      matching.client,
      fakeTerros().terros
    )

    const wrongStage = fakeAccuLynx(created)
    await sendAccount(
      account({ owner }),
      { recordType: 'contact', triggerStages: 'Sold', accountFilterField: field, accountFilterValues: values },
      wrongStage.client,
      fakeTerros().terros
    )

    const wrongMarket = fakeAccuLynx(created)
    await sendAccount(
      account({ owner, workflowState: { workflowId: 'WF.north', stageId: 'S.example', stageName: 'Sold' } }),
      { recordType: 'contact', triggerStages: 'Sold', accountFilterField: field, accountFilterValues: 'Team.none' },
      wrongMarket.client,
      fakeTerros().terros
    )

    expect(matching.calls.map((call) => call.path)).toEqual(['/contacts/search', '/contacts', '/contacts/contact-1'])
    expect(wrongStage.calls).toEqual([])
    expect(wrongMarket.calls).toEqual([])
  })

  // Prevents one account from qualifying for two location installs when its owner belongs to both markets, while
  // preserving owner-team routing for accounts that have not been assigned a team.
  test.each([
    {
      name: 'assigned account team matches',
      account: account({
        teamId: 'Team.market',
        owner: owner({ teamIds: ['Team.other'] }),
      }),
      field: 'owner.teamIds',
      values: 'Team.market',
      expected: true,
    },
    {
      name: 'assigned account team rejects without owner fallback',
      account: account({
        teamId: 'Team.other',
        owner: owner({ teamIds: ['Team.market'] }),
      }),
      field: 'owner.teamIds',
      values: 'Team.market',
      expected: false,
    },
    {
      name: 'missing account team falls back to a matching owner team',
      account: account({
        owner: owner({ teamIds: ['Team.market'] }),
      }),
      field: 'owner.teamIds',
      values: 'Team.market',
      expected: true,
    },
    {
      name: 'missing account team rejects a nonmatching owner team',
      account: account({
        owner: owner({ teamIds: ['Team.other'] }),
      }),
      field: 'owner.teamIds',
      values: 'Team.market',
      expected: false,
    },
    {
      name: 'unassigned account team falls back to the owner',
      account: account({
        teamId: 'Team.unassigned',
        owner: owner({ teamIds: ['Team.market'] }),
      }),
      field: 'owner.teamIds',
      values: 'Team.market',
      expected: true,
    },
    {
      name: 'unassigned sentinel is not a matchable account team',
      account: account({ teamId: 'Team.unassigned' }),
      field: 'teamId',
      values: 'Team.unassigned',
      expected: false,
    },
    {
      name: 'non-team filter remains unchanged',
      account: account({ teamId: 'Team.other' }),
      field: 'workflowState.workflowId',
      values: 'WF.north',
      expected: true,
    },
  ])('$name', ({ account: input, field, values, expected }) => {
    expect(matchesAccountFilter(input, { accountFilterField: field, accountFilterValues: values })).toBe(expected)
  })

  test('test mode logs whether account-team or owner-team routing matched', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)

    matchesAccountFilter(
      account({ teamId: 'Team.other' }),
      {
        accountFilterField: 'owner.teamIds',
        accountFilterValues: 'Team.market',
      },
      true
    )
    matchesAccountFilter(
      account({
        owner: owner({ memberOf: [{ teamId: 'Team.market', name: 'Market A' }] }),
      }),
      { accountFilterField: 'owner.memberOf', accountFilterValues: 'Market A' },
      true
    )

    const output = log.mock.calls.flat().join('\n')
    expect(output).toContain('used account team; team=["Team.other"]; rejected')
    expect(output).toContain('used owner teams from owner.memberOf; team=["Team.market","Market A"]; matched')
    log.mockRestore()
  })

  // Prevents linking the account to a job that does not exist.
  test('fails without linking when the job create fails', async () => {
    const { client } = fakeAccuLynx({ ...created, 'POST /jobs': { status: 400, body: { title: 'Bad request' } } })
    const { terros, updates } = fakeTerros()

    await expect(sendAccount(account(), { recordType: 'job' }, client, terros)).rejects.toThrow('400')
    expect(updates).toEqual([])
  })

  // Prevents a second contact and job when AccuLynx accepted both but saving the link in Terros failed.
  test('a retry after the Terros link failed reuses the contact, job and reference', async () => {
    const afterFirstAttempt = {
      ...created,
      'POST /contacts/search': {
        body: { items: [{ id: 'contact-1', crossReference: 'Account.example' }] },
      },
      'GET /contacts/contact-1/jobs': { body: { items: [{ id: 'job-1' }] } },
      'GET /jobs/external-references': { body: [{ jobId: 'job-1', source: 'Terros', projectId: 'Account.example' }] },
    }
    const failing = fakeTerros('error')
    await expect(
      sendAccount(account(), { recordType: 'job' }, fakeAccuLynx(created).client, failing.terros)
    ).rejects.toThrow('Failed to save')

    const { client, calls } = fakeAccuLynx(afterFirstAttempt)
    const { terros, updates } = fakeTerros()
    await sendAccount(account(), { recordType: 'job' }, client, terros)

    expect(calls.filter((call) => call.method === 'POST' && call.path !== '/contacts/search')).toEqual([])
    expect(updates).toEqual([{ account: { accountId: 'Account.example', externalLeadId: 'job-1' } }])
  })

  // Prevents an orphan contact per retry when the job create keeps failing, and reusing another account's
  // contact that only shares the name.
  test("a retry after the job create failed reuses this account's contact", async () => {
    const { client, calls } = fakeAccuLynx({
      ...created,
      'POST /contacts/search': {
        body: {
          items: [
            { id: 'contact-0', crossReference: 'Account.other' },
            { id: 'contact-1', crossReference: 'Account.example' },
          ],
        },
      },
      'GET /contacts/contact-1/jobs': { body: { items: [] } },
    })
    const { terros, updates } = fakeTerros()

    await sendAccount(account(), { recordType: 'job' }, client, terros)

    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'POST /contacts/search',
      'GET /contacts/contact-1/jobs',
      'POST /jobs',
      'POST /jobs/external-references',
      'GET /jobs/job-1',
    ])
    expect(calls[2]!.body).toMatchObject({ contact: { id: 'contact-1' } })
    expect(updates).toEqual([{ account: { accountId: 'Account.example', externalLeadId: 'job-1' } }])
  })

  // Prevents a retry linking (and tagging) a job someone else added to the contact in AccuLynx instead of the job
  // created for this account.
  test("a retry reuses only the job proven to be this account's when the contact has several", async () => {
    const recovered = {
      ...created,
      'POST /contacts/search': { body: { items: [{ id: 'contact-1', crossReference: 'Account.example' }] } },
      'GET /contacts/contact-1/jobs': { body: { items: [{ id: 'job-0' }, { id: 'job-1' }, { id: 'job-2' }] } },
      'GET /jobs/external-references?jobId=job-0&source=Terros': { status: 404 },
      'GET /jobs/external-references?jobId=job-2&source=Terros': { status: 404 },
    }

    const tagged = fakeAccuLynx({
      ...recovered,
      'GET /jobs/external-references?jobId=job-1&source=Terros': {
        body: [{ jobId: 'job-1', source: 'Terros', projectId: 'Account.example' }],
      },
    })
    const taggedTerros = fakeTerros()
    await sendAccount(account(), { recordType: 'job' }, tagged.client, taggedTerros.terros)
    expect(tagged.calls.filter((call) => call.method === 'POST').map((call) => call.path)).toEqual(['/contacts/search'])
    expect(taggedTerros.updates).toEqual([{ account: { accountId: 'Account.example', externalLeadId: 'job-1' } }])

    // No job names this account and several have no reference, so none is provably its own: create one.
    const untagged = fakeAccuLynx({
      ...recovered,
      'GET /jobs/external-references?jobId=job-1&source=Terros': {
        body: [{ jobId: 'job-1', source: 'Terros', projectId: 'Account.other' }],
      },
      'POST /jobs': { status: 201, body: { id: 'job-3' } },
    })
    const untaggedTerros = fakeTerros()
    await sendAccount(account(), { recordType: 'job' }, untagged.client, untaggedTerros.terros)
    expect(untagged.calls.filter((call) => call.method === 'POST').map((call) => call.body)).toContainEqual({
      jobId: 'job-3',
      source: 'Terros',
      projectId: 'Account.example',
    })
    expect(untaggedTerros.updates).toEqual([{ account: { accountId: 'Account.example', externalLeadId: 'job-3' } }])
  })

  // Prevents a linked account whose job the webhook can never map back, because the reference failed once and
  // linked accounts are not sent again.
  test('a failed job reference fails the delivery unlinked, and the retry adds it', async () => {
    const first = fakeAccuLynx({ ...created, 'POST /jobs/external-references': { status: 500 } })
    const firstTerros = fakeTerros()
    await expect(sendAccount(account(), { recordType: 'job' }, first.client, firstTerros.terros)).rejects.toThrow('500')
    expect(firstTerros.updates).toEqual([])

    const { client, calls } = fakeAccuLynx({
      ...created,
      'POST /contacts/search': { body: { items: [{ id: 'contact-1', crossReference: 'Account.example' }] } },
      'GET /contacts/contact-1/jobs': { body: { items: [{ id: 'job-1' }] } },
      'GET /jobs/external-references': { status: 404 },
    })
    const { terros, updates } = fakeTerros()
    await sendAccount(account(), { recordType: 'job' }, client, terros)

    expect(calls.filter((call) => call.method === 'POST').map((call) => call.path)).toEqual([
      '/contacts/search',
      '/jobs/external-references',
    ])
    expect(updates).toEqual([{ account: { accountId: 'Account.example', externalLeadId: 'job-1' } }])
  })

  // Prevents a diagnostic read-back from blocking the durable Terros link, including AccuLynx's known unassigned-job gap.
  test('job read-back confirms a readable create and tolerates an unassigned job', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const readable = fakeAccuLynx({
      ...created,
      'POST /jobs': { status: 201, body: { id: 'job-1', _link: '/jobs/job-1' } },
      'GET /jobs/job-1': { body: { id: 'job-1' } },
    })
    const readableTerros = fakeTerros()
    await sendAccount(account(), { recordType: 'job' }, readable.client, readableTerros.terros)

    const unassigned = fakeAccuLynx(created)
    const unassignedTerros = fakeTerros()
    await sendAccount(account(), { recordType: 'job' }, unassigned.client, unassignedTerros.terros)

    expect(readableTerros.updates).toHaveLength(1)
    expect(unassignedTerros.updates).toHaveLength(1)
    const output = log.mock.calls.flat().join('\n')
    expect(output).toContain('link=/jobs/job-1')
    expect(output).toContain('Confirmed AccuLynx job job-1 is readable after create')
    expect(output).toContain('created but is not yet readable (likely unassigned)')
    log.mockRestore()
  })

  // Prevents a webhook-originated stage/closer update from echoing back to AccuLynx when account/get returns the
  // location's indexed homeowner instead of the account resident.
  test('a linked account with only inbound fields changed makes no AccuLynx call', async () => {
    const fake = fakeAccuLynx({})
    const terros = fakeLinkedTerros(savedState())
    await sendAccount(
      account({
        externalLeadId: 'contact-1',
        workflowState: { workflowId: 'WF.north', stageId: 'S.example', stageName: 'Approved' },
        closer: owner(),
        customFieldMap: { 'CF.syncstate': savedState() },
      }),
      { recordType: 'contact', syncUpdates: 'true', syncStateFieldId: 'CF.syncstate' },
      fake.client,
      terros.terros
    )

    expect(fake.calls).toEqual([])
    expect(terros.updates).toEqual([])
  })

  // Prevents a queued delivery from writing to the former AccuLynx record after the durable link was cleared.
  test('uses the re-read account link as authoritative', async () => {
    const fake = fakeAccuLynx({})
    const current = account({ externalLeadId: undefined })
    const terros = fakeTerros(
      'success',
      { 'CF.syncstate': savedState() },
      { resident: current.resident, location: current.address, externalLeadId: undefined }
    )

    await sendAccount(
      account({ externalLeadId: 'contact-1', resident: { ...account().resident, firstName: 'Taylor' } }),
      { recordType: 'contact', syncUpdates: 'true', syncStateFieldId: 'CF.syncstate' },
      fake.client,
      terros.terros
    )

    expect(fake.calls).toEqual([])
    expect(terros.updates).toEqual([])
  })

  // Prevents the nonexistent basic-contact update from being retried whenever an account's identity or mailing
  // address changes.
  test('name, company, and mailing-address changes make no AccuLynx request', async () => {
    const changed = account({
      externalLeadId: 'contact-1',
      resident: { ...account().resident, firstName: 'Taylor', businessName: 'Acme Roofing' },
      address: { ...account().address!, line1: '2 Main St' },
      customFieldMap: { 'CF.syncstate': savedState() },
    })
    const fake = fakeAccuLynx({})
    const terros = fakeLinkedTerros(savedState(), changed)

    await sendAccount(
      changed,
      { recordType: 'contact', syncUpdates: 'true', syncStateFieldId: 'CF.syncstate' },
      fake.client,
      terros.terros
    )

    expect(fake.calls).toEqual([])
    expect(terros.updates).toEqual([])
  })

  // Prevents duplicate add-only phone/email values while ensuring basic-field edits do not revive the unsupported
  // contact PUT and the saved snapshot makes a repeat event a no-op.
  test('syncs changed email and phone without a basic-contact write, then makes a repeat event a no-op', async () => {
    const changed = account({
      externalLeadId: 'contact-1',
      resident: {
        firstName: 'Taylor',
        lastName: 'Example',
        businessName: 'Acme Roofing',
        email: 'user@example.test',
        phone: '312-555-0199',
      },
      address: { ...account().address!, line1: '2 Main St' },
      customFieldMap: { 'CF.syncstate': savedState() },
    })
    const fake = fakeAccuLynx({
      'GET /contacts/contact-1': {
        body: { id: 'contact-1' },
      },
      'GET /contacts/contact-1/email-addresses': { body: { items: [{ address: 'pat@example.test' }] } },
      'GET /contacts/contact-1/phone-numbers': { body: { items: [{ number: '3125550100' }] } },
      'POST /contacts/contact-1/email-addresses': { status: 201 },
      'POST /contacts/contact-1/phone-numbers': { status: 201 },
    })
    const terros = fakeLinkedTerros(savedState(), changed)

    await sendAccount(
      changed,
      { recordType: 'contact', syncUpdates: 'yes', syncStateFieldId: 'CF.syncstate' },
      fake.client,
      terros.terros
    )

    expect(fake.calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'GET /contacts/contact-1',
      'GET /contacts/contact-1/email-addresses',
      'GET /contacts/contact-1/phone-numbers',
      'POST /contacts/contact-1/email-addresses',
      'POST /contacts/contact-1/phone-numbers',
    ])
    expect(fake.calls.some((call) => call.method === 'PUT')).toBe(false)
    const state = (terros.updates[0] as { account: { customFieldsPatch: Record<string, string> } }).account
      .customFieldsPatch['CF.syncstate']

    const second = fakeAccuLynx({})
    await sendAccount(
      { ...changed, customFieldMap: { 'CF.syncstate': state! } },
      { recordType: 'contact', syncUpdates: 'on', syncStateFieldId: 'CF.syncstate' },
      second.client,
      fakeLinkedTerros(state!, changed).terros
    )
    expect(second.calls).toEqual([])
  })

  // Prevents a retried older delivery from adding a stale email or advancing the fingerprint to stale values.
  test('builds linked updates from the re-read account instead of the delivery snapshot', async () => {
    const prior = savedState()
    const staleDelivery = account({
      externalLeadId: 'contact-1',
      customFieldMap: { 'CF.syncstate': prior },
    })
    const current = account({
      externalLeadId: 'contact-1',
      resident: { ...account().resident, email: 'user@example.test' },
      customFieldMap: { 'CF.syncstate': prior },
    })
    const fake = fakeAccuLynx({
      'GET /contacts/contact-1': { body: { id: 'contact-1' } },
      'GET /contacts/contact-1/email-addresses': { body: { items: [{ address: 'pat@example.test' }] } },
      'GET /contacts/contact-1/phone-numbers': { body: { items: [{ number: '3125550100' }] } },
      'POST /contacts/contact-1/email-addresses': { status: 201 },
    })
    const terros = fakeLinkedTerros(prior, current)

    await sendAccount(
      staleDelivery,
      { recordType: 'contact', syncUpdates: 'true', syncStateFieldId: 'CF.syncstate' },
      fake.client,
      terros.terros
    )

    expect(
      fake.calls.find((call) => call.method === 'POST' && call.path === '/contacts/contact-1/email-addresses')?.body
    ).toMatchObject({ address: 'user@example.test' })
    const state = JSON.parse(
      (terros.updates[0] as { account: { customFieldsPatch: Record<string, string> } }).account.customFieldsPatch[
        'CF.syncstate'
      ]!
    ) as { fingerprint: string }
    expect(state.fingerprint).toBe(toSyncState(current, { recordType: 'contact' }, 'contact').fingerprint)
  })

  // Prevents triggerStages from stranding linked jobs after they advance, while retaining the location filter, and
  // skipping the job address from also dropping the contact and lead-source updates in the same event.
  test('updates a linked job outside the trigger stage and skips one outside the account filter', async () => {
    const changed = account({
      externalLeadId: 'job-1',
      workflowState: { workflowId: 'WF.north', stageId: 'S.example', stageName: 'Installed' },
      resident: { ...account().resident, email: 'user@example.test' },
      address: { ...account().address!, line1: '2 Main St', line2: 'Anytown, ST 12345', country: 'CA' },
      customFieldMap: { 'CF.syncstate': savedState([], { job: true, leadSourceId: 'source-old' }) },
    })
    const replies = {
      'GET /jobs/job-1': {
        body: {
          id: 'job-1',
          contacts: [{ isPrimary: true, contact: { id: 'contact-1', firstName: 'Pat', lastName: 'Example' } }],
          locationAddress: {
            street1: '1 Main St',
            street2: 'Apt 4',
            city: 'Springfield',
            state: { abbreviation: 'IL' },
            country: { abbreviation: 'US' },
            zipCode: '62701',
          },
          leadSource: { id: 'source-old' },
        },
      },
      'GET /contacts/contact-1/email-addresses': { body: { items: [{ address: 'pat@example.test' }] } },
      'GET /contacts/contact-1/phone-numbers': { body: { items: [{ number: '3125550100' }] } },
      'GET /contacts/contact-1': {
        body: {
          id: 'contact-1',
          firstName: 'Pat',
          lastName: 'Example',
          companyName: '',
          mailingAddress: { street1: '1 Main St', city: 'Springfield', zipCode: '62701' },
        },
      },
      'POST /contacts/contact-1/email-addresses': { status: 201, body: {} },
      'PUT /jobs/job-1/lead-source': { status: 204 },
    }
    const fake = fakeAccuLynx(replies)
    await sendAccount(
      changed,
      {
        recordType: 'job',
        syncUpdates: '1',
        syncStateFieldId: 'CF.syncstate',
        triggerStages: 'Sold',
        leadSourceId: 'source-new',
      },
      fake.client,
      fakeLinkedTerros(savedState([], { job: true, leadSourceId: 'source-old' }), changed).terros
    )
    const writes = fake.calls.filter((call) => call.method !== 'GET').map((call) => `${call.method} ${call.path}`)
    expect(writes).toEqual(['POST /contacts/contact-1/email-addresses', 'PUT /jobs/job-1/lead-source'])

    const filtered = fakeAccuLynx(replies)
    await sendAccount(
      changed,
      {
        recordType: 'job',
        syncUpdates: 'true',
        syncStateFieldId: 'CF.syncstate',
        accountFilterField: 'workflowState.workflowId',
        accountFilterValues: 'WF.south',
      },
      filtered.client,
      fakeTerros().terros
    )
    expect(filtered.calls).toEqual([])
  })

  // Prevents a Terros address change from clearing the job's map pin through AccuLynx's job address PUT, and the
  // skip line from being logged when only line2 or the sync state changed.
  test('a linked job address change makes no address PUT and logs why it was skipped', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const skipped = (): unknown[] =>
      log.mock.calls.flat().filter((line) => String(line).startsWith('Skipping AccuLynx address'))
    const jobAddress = {
      street1: '1 Main St',
      city: 'Springfield',
      state: { abbreviation: 'IL' },
      country: { abbreviation: 'US' },
      zipCode: '62701',
    }
    const replies = (locationAddress: Record<string, unknown>) => ({
      'GET /jobs/job-1': {
        body: {
          id: 'job-1',
          contacts: [{ isPrimary: true, contact: { id: 'contact-1', firstName: 'Pat', lastName: 'Example' } }],
          locationAddress,
        },
      },
      'GET /contacts/contact-1': { body: { id: 'contact-1', firstName: 'Pat', lastName: 'Example' } },
      'GET /contacts/contact-1/email-addresses': { body: { items: [{ address: 'pat@example.test' }] } },
      'GET /contacts/contact-1/phone-numbers': { body: { items: [{ number: '3125550100' }] } },
    })
    const config = { recordType: 'job' as const, syncUpdates: 'true', syncStateFieldId: 'CF.syncstate' as const }
    const send = async (state: string, line1: string, locationAddress: Record<string, unknown>) => {
      const input = account({
        externalLeadId: 'job-1',
        address: { ...account().address!, line1, line2: 'Othertown, ST 54321', country: 'US' },
        customFieldMap: { 'CF.syncstate': state },
      })
      const fake = fakeAccuLynx(replies(locationAddress))
      const terros = fakeLinkedTerros(state, input)
      await sendAccount(input, config, fake.client, terros.terros)
      return { calls: fake.calls, updates: terros.updates }
    }

    const lineTwoOnly = await send(savedState([], { job: true }), '1 Main St', jobAddress)
    expect(lineTwoOnly.calls).toEqual([])

    const legacyState = JSON.stringify({ version: 1, fingerprint: 'saved-before-street2-left', sentNoteIds: [] })
    const legacy = await send(legacyState, '1 Main St', { ...jobAddress, street2: 'Apt 4' })
    expect(legacy.calls.some((call) => call.method === 'PUT')).toBe(false)
    expect(legacy.updates).toHaveLength(1)
    expect(skipped()).toEqual([])

    const moved = await send(savedState([], { job: true }), '2 Main St', jobAddress)
    expect(moved.calls.some((call) => call.method !== 'GET')).toBe(false)
    expect(moved.updates).toHaveLength(1)
    expect(skipped()).toEqual([
      "Skipping AccuLynx address update for job job-1: AccuLynx's job address update clears the job's map pin, so Send does not sync address changes to existing jobs",
    ])
    log.mockRestore()
  })

  // Prevents retrying every historical note and proves each new note is persisted after one append.
  test.each([
    { recordType: 'job' as const, linkedId: 'job-1', writePath: '/jobs/job-1/messages' },
    { recordType: 'contact' as const, linkedId: 'contact-1', writePath: '/contacts/contact-1/notes' },
  ])('posts a new $recordType note once and includes its noteId', async ({ recordType, linkedId, writePath }) => {
    const oldNote = {
      noteId: 'Note.example-old' as const,
      text: 'Already sent',
      timestamp: 1,
      userId: 'U.example' as const,
    }
    const newNote = {
      noteId: 'Note.example-new' as const,
      text: recordType === 'contact' ? 'x'.repeat(1100) : 'New note',
      timestamp: 2,
      userId: 'U.example' as const,
    }
    const input = account({
      externalLeadId: linkedId,
      notes: [oldNote, newNote],
      customFieldMap: {
        'CF.syncstate': savedState(['Note.example-old'], recordType === 'job' ? { job: true, country: 'US' } : {}),
      },
    })
    const replies = {
      ...(recordType === 'job'
        ? {
            'GET /jobs/job-1': {
              body: {
                id: 'job-1',
                contacts: [{ isPrimary: true, contact: { id: 'contact-1', firstName: 'Pat', lastName: 'Example' } }],
                locationAddress: {
                  street1: '1 Main St',
                  city: 'Springfield',
                  state: { abbreviation: 'IL' },
                  country: { abbreviation: 'US' },
                  zipCode: '62701',
                },
              },
            },
          }
        : {
            'GET /contacts/contact-1': {
              body: {
                id: 'contact-1',
                firstName: 'Pat',
                lastName: 'Example',
                mailingAddress: { street1: '1 Main St', city: 'Springfield', zipCode: '62701' },
              },
            },
          }),
      'GET /contacts/contact-1/email-addresses': { body: { items: [{ address: 'pat@example.test' }] } },
      'GET /contacts/contact-1/phone-numbers': { body: { items: [{ number: '3125550100' }] } },
      ...(recordType === 'job'
        ? {
            'GET /contacts/contact-1': {
              body: {
                id: 'contact-1',
                firstName: 'Pat',
                lastName: 'Example',
                companyName: '',
                mailingAddress: { street1: '1 Main St', city: 'Springfield', zipCode: '62701' },
              },
            },
          }
        : {}),
      [`POST ${writePath}`]: { status: 201 },
    }
    const fake = fakeAccuLynx(replies)
    const initialState = savedState(['Note.example-old'], recordType === 'job' ? { job: true, country: 'US' } : {})
    const terros = fakeLinkedTerros(initialState, input)
    await sendAccount(
      input,
      { recordType, syncUpdates: 'true', syncStateFieldId: 'CF.syncstate', addressCountry: 'US' },
      fake.client,
      terros.terros
    )

    const noteCall = fake.calls.find((call) => call.path === writePath)
    if (recordType === 'job') {
      expect(noteCall?.body).toEqual({ message: 'Terros note Note.example-new\nNew note' })
    } else {
      const posted = (noteCall?.body as { note: string }).note
      expect(posted).toHaveLength(1000)
      expect(posted).toMatch(/^Terros note Note\.example-new\n/)
    }
    const state = (terros.updates[0] as { account: { customFieldsPatch: Record<string, string> } }).account
      .customFieldsPatch['CF.syncstate']
    const second = fakeAccuLynx({})
    await sendAccount(
      { ...input, customFieldMap: { 'CF.syncstate': state! } },
      { recordType, syncUpdates: 'true', syncStateFieldId: 'CF.syncstate', addressCountry: 'US' },
      second.client,
      fakeLinkedTerros(state!, input).terros
    )
    expect(second.calls).toEqual([])
  })

  // Prevents checkpoint webhook snapshots and queued pre-sync events from reposting later notes.
  test('replayed checkpoint snapshots do not repost either of two new notes', async () => {
    const prior = savedState()
    const notes = [
      { noteId: 'Note.example-one' as const, text: 'First note', timestamp: 1, userId: 'U.example' as const },
      { noteId: 'Note.example-two' as const, text: 'Second note', timestamp: 2, userId: 'U.example' as const },
    ]
    const input = account({
      externalLeadId: 'contact-1',
      notes,
      customFieldMap: { 'CF.syncstate': prior },
    })
    const replies = {
      'GET /contacts/contact-1': {
        body: {
          id: 'contact-1',
          firstName: 'Pat',
          lastName: 'Example',
          companyName: '',
          mailingAddress: { street1: '1 Main St', city: 'Springfield', zipCode: '62701' },
        },
      },
      'GET /contacts/contact-1/email-addresses': { body: { items: [{ address: 'pat@example.test' }] } },
      'GET /contacts/contact-1/phone-numbers': { body: { items: [{ number: '3125550100' }] } },
      'POST /contacts/contact-1/notes': { status: 201 },
    }
    const terros = fakeLinkedTerros(prior, input)
    const first = fakeAccuLynx(replies)
    await sendAccount(
      input,
      { recordType: 'contact', syncUpdates: 'true', syncStateFieldId: 'CF.syncstate' },
      first.client,
      terros.terros
    )
    const firstCheckpoint = (terros.updates[0] as { account: { customFieldsPatch: Record<string, string> } }).account
      .customFieldsPatch['CF.syncstate']!

    const replay = fakeAccuLynx({})
    await sendAccount(
      { ...input, customFieldMap: { 'CF.syncstate': firstCheckpoint } },
      { recordType: 'contact', syncUpdates: 'true', syncStateFieldId: 'CF.syncstate' },
      replay.client,
      terros.terros
    )

    expect(first.calls.filter((call) => call.path === '/contacts/contact-1/notes')).toHaveLength(2)
    expect(replay.calls).toEqual([])
  })

  // Prevents dry-run validation from writing either system while still showing the exact planned update.
  test('test mode logs linked-account writes without performing them', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const fake = fakeAccuLynx({
      'GET /company-settings': { body: { companyId: 'company-example', name: 'Acme Roofing' } },
      'GET /contacts/contact-1': { body: { id: 'contact-1', firstName: 'Pat' } },
      'GET /contacts/contact-1/email-addresses': { body: { items: [] } },
      'GET /contacts/contact-1/phone-numbers': { body: { items: [] } },
    })
    const current = account({
      externalLeadId: 'contact-1',
      resident: { ...account().resident, email: 'user@example.test' },
      customFieldMap: { 'CF.syncstate': savedState() },
    })
    const terros = fakeLinkedTerros(savedState(), current)
    await sendAccount(
      current,
      { recordType: 'contact', syncUpdates: 'true', syncStateFieldId: 'CF.syncstate', testMode: 'true' },
      fake.client,
      terros.terros
    )
    expect(fake.calls.every((call) => call.method === 'GET')).toBe(true)
    expect(terros.updates).toEqual([])
    expect(log.mock.calls.flat().join('\n')).toContain('DRY RUN: would update AccuLynx')
    log.mockRestore()
  })
})

describe('AccuLynx record mapping', () => {
  // Prevents AccuLynx rejecting the contact: it accepts exactly 10 phone digits.
  test('phone numbers become 10 digits or are dropped', () => {
    expect(toAccuLynxPhone('+1 (312) 555-0100')).toBe('3125550100')
    expect(toAccuLynxPhone('312.555.0100')).toBe('3125550100')
    expect(toAccuLynxPhone('+44 20 555 0100')).toBeUndefined()
    expect(toAccuLynxPhone(undefined)).toBeUndefined()
  })

  test('syncUpdates accepts only explicit on values and fails closed on unknown text', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    expect(['true', 'yes', 'on', '1'].every((value) => isSyncUpdatesOn(value))).toBe(true)
    expect(['', 'false', 'no', 'off', '0'].every((value) => !isSyncUpdatesOn(value))).toBe(true)
    expect(isSyncUpdatesOn('ture')).toBe(false)
    expect(error).toHaveBeenCalledWith(expect.stringContaining('treating it as false'))
    error.mockRestore()
  })

  // Prevents an install saved as text before these settings became a select or toggle from failing or turning
  // syncUpdates off after it moves to a version with the new controls.
  test('settings saved as text by earlier versions keep working', () => {
    expect(getRecordType(' Job ')).toBe('job')
    expect([true, 'true', 'Yes'].every((value) => isSyncUpdatesOn(value))).toBe(true)
    expect(isSyncUpdatesOn(false)).toBe(false)
    expect(getAddressCountry(undefined, 'us')).toBe('US')
    expect(getAddressCountry(undefined, ' MX ')).toBe('MX')
  })

  // Prevents a location's configured fallback from filing a webhook address under the wrong country.
  test('a job prefers the webhook country, falls back to config, and requires a complete address', () => {
    const webhookCountry = account({ address: { ...account().address!, country: 'US' } })
    expect(toAccuLynxJob(webhookCountry, 'contact-1', {}).locationAddress).toMatchObject({ country: 'US' })
    expect(toAccuLynxJob(webhookCountry, 'contact-1', { addressCountry: 'CA' }).locationAddress).toMatchObject({
      country: 'US',
    })
    const invalidWebhookCountry = account({
      address: { ...account().address!, country: 'USA' as 'US' },
    })
    expect(toAccuLynxJob(invalidWebhookCountry, 'contact-1', { addressCountry: 'ca' }).locationAddress).toMatchObject({
      country: 'CA',
    })
    expect(toAccuLynxJob(account(), 'contact-1', { addressCountry: 'ca' }).locationAddress).toEqual({
      street1: '1 Main St',
      city: 'Springfield',
      state: 'IL',
      country: 'CA',
      zipCode: '62701',
    })
    expect(toAccuLynxJob(account(), 'contact-1', {}).locationAddress).toBeUndefined()
    const noZip = account({
      address: {
        line1: '1 Main St',
        locality: 'Springfield',
        countrySubd: 'IL',
        postal1: '',
        latlng: { latitude: 0, longitude: 0 },
      },
    })
    expect(toAccuLynxJob(noZip, 'contact-1', { addressCountry: 'US' }).locationAddress).toBeUndefined()
  })

  // Prevents creating a contact and then failing on the job because of a mistyped country.
  test('a bad addressCountry is refused before anything is created, even with a webhook country', async () => {
    const { client, calls } = fakeAccuLynx(created)
    const { terros } = fakeTerros()
    const webhookCountry = account({ address: { ...account().address!, country: 'US' } })

    await expect(
      sendAccount(webhookCountry, { recordType: 'job', addressCountry: 'Canada' }, client, terros)
    ).rejects.toThrow('addressCountry')
    expect(calls).toEqual([])
  })
})
