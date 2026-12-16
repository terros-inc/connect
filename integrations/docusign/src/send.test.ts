import { generateKeyPairSync } from 'node:crypto'
import { type AccountId, type AccountWebhookData, PermanentError } from '@terros-inc/sdk'
import { INVALID_REQUEST_CODE, CONSISTENT_READ_OPTION } from './claim.ts'
import { sendAccount, type DocusignDeps } from './outgoing.ts'

// Intent: TECH-9189 — an envelope is sent only when the account enters the trigger stage, once.
const accountId = 'Account.example1' as AccountId
// Entries are real times: a delivery only counts as a move into the stage while the entry is recent.
const T0 = Date.now()
const TRIGGER = 'S.sendPaperwork'
const PENDING = 'S.pending'
const FIELD = 'CF.sendRecord'

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const secrets = {
  dsIntegrationKey: 'key-example',
  dsUserId: 'user-example',
  dsPrivateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
}
const config = {
  triggerStageId: TRIGGER,
  claimFieldId: FIELD,
  dsAuthServer: 'account-d.docusign.example',
  dsBaseUri: 'https://demo.docusign.example',
  dsAccountId: 'ds-account-example',
  templateId: 'template-example',
  signerRoleName: 'Landlord',
  fieldMappings: { 'resident.email': 'signer.email', 'resident.firstName': 'signer.name' },
}

function webhook(stageId: string): AccountWebhookData {
  return {
    id: accountId,
    workflowState: { workflowId: 'WF.example', stageId },
    resident: { firstName: 'Pat', email: 'user@example.test' },
  } as unknown as AccountWebhookData
}

// An in-memory account API holding the stored stage and custom fields. Every call yields once, so two deliveries
// started together interleave their reads and writes the way two requests do.
function fakeTerros(stageId: string, record?: string) {
  let clock = T0
  const stored = {
    accountId,
    workflowStageId: stageId,
    workflowHistory: [{ stageId, timestamp: clock }],
    resident: { firstName: 'Pat', email: 'user@example.test' },
    customFields: record ? { [FIELD]: record } : {},
  } as Record<string, any>
  const writes: unknown[] = []
  return {
    stored,
    writes,
    // Each move is a history item, as the account's workflow history records it.
    moveTo: (stage: string) => {
      stored.workflowStageId = stage
      stored.workflowHistory.push({ stageId: stage, timestamp: ++clock })
    },
    record: () => stored.customFields[FIELD] as string | undefined,
    terros: {
      account: {
        get: async () => {
          await Promise.resolve()
          return { type: 'success', account: structuredClone(stored) }
        },
        update: async (input: {
          account: { customFieldsPatch: Record<string, string | null> }
          onlyIfCustomField?: { fieldId: string; value?: string | null }
        }) => {
          await Promise.resolve()
          writes.push(input)
          // The API's conditional save: it applies only while the stored field equals the expected value exactly,
          // an omitted or null expectation meaning empty, and otherwise fails with Conflict.
          const condition = input.onlyIfCustomField
          if (condition && (stored.customFields[condition.fieldId] ?? null) !== (condition.value ?? null)) {
            throw Object.assign(new Error('Conflict: The account custom field does not hold the expected value'), {
              code: 'Conflict',
            })
          }
          for (const [key, value] of Object.entries(input.account.customFieldsPatch)) {
            if (value === null) delete stored.customFields[key]
            else stored.customFields[key] = value
          }
          return { type: 'success', account: structuredClone(stored) }
        },
      },
    } as never,
  }
}

function fakeDocusign(envelopeStatus: 'ok' | number | 'network' | 'opaque404' | 'unknownCode' | 'unconfirmed' = 'ok') {
  const envelopes: unknown[] = []
  // Every create request, including one whose answer is lost before it is read.
  const attempts = { posts: 0 }
  const deps: DocusignDeps = {
    sleep: async () => {},
    fetch: (async (url: string, init: RequestInit) => {
      if (String(url).endsWith('/oauth/token')) return Response.json({ access_token: 'token-example' })
      attempts.posts++
      if (envelopeStatus === 'network') throw new TypeError('fetch failed')
      envelopes.push(JSON.parse(String(init.body)))
      if (envelopeStatus === 'ok') return Response.json({ envelopeId: `env-${envelopes.length}`, status: 'sent' })
      if (envelopeStatus === 'unconfirmed') return Response.json({ envelopeId: 'env-draft', status: 'created' })
      if (envelopeStatus === 'opaque404') return new Response('{}', { status: 404 })
      if (envelopeStatus === 'unknownCode') return Response.json({ errorCode: 'TEMPLATE_ID_INVALID' }, { status: 400 })
      // Docusign's own refusals carry an errorCode; a 5xx does not.
      const body = envelopeStatus < 500 ? { errorCode: 'USER_LACKS_PERMISSIONS', message: 'example' } : {}
      return Response.json(body, { status: envelopeStatus })
    }) as typeof fetch,
  }
  return { envelopes, deps, attempts }
}

// What sales delivers for the save that moved the account into its current stage: the stage it came from and the time of
// the entry. Tests that need another delivery set workflowState fields themselves, and override wins.
const entering = (
  data: AccountWebhookData,
  t: ReturnType<typeof fakeTerros>,
  state: Record<string, unknown> = {}
): AccountWebhookData =>
  ({
    ...data,
    workflowState: {
      ...data.workflowState,
      previousStageId: 'S.before',
      stageEnteredAt: new Date(t.stored.workflowHistory.at(-1)?.timestamp ?? T0).toISOString(),
      ...state,
    },
  }) as unknown as AccountWebhookData

const run = (data: AccountWebhookData, t: ReturnType<typeof fakeTerros>, d: ReturnType<typeof fakeDocusign>) =>
  sendAccount(entering(data, t), config, secrets, t.terros, d.deps)

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

describe('send once', () => {
  test('an edit to an account outside the trigger stage sends and writes nothing', async () => {
    const t = fakeTerros(PENDING)
    const d = fakeDocusign()
    await run(webhook(PENDING), t, d)
    expect(d.envelopes).toEqual([])
    expect(t.writes).toEqual([])
  })

  test('a delivery for another stage is skipped without reading the account', async () => {
    const t = fakeTerros(TRIGGER)
    const get = vi.spyOn((t.terros as unknown as { account: { get: () => unknown } }).account, 'get')
    await run(webhook(PENDING), t, fakeDocusign())
    expect(get).not.toHaveBeenCalled()
  })

  // Intent: only entering the stage sends. An edit of an account already in the stage names that stage as the one it came
  // from, whenever the account entered, so it must not read as an entry.
  test('an edit to an account already in the trigger stage sends nothing', async () => {
    const t = fakeTerros(TRIGGER)
    const d = fakeDocusign()
    await sendAccount(entering(webhook(TRIGGER), t, { previousStageId: TRIGGER }), config, secrets, t.terros, d.deps)
    expect(d.attempts.posts).toBe(0)
    expect(t.writes).toEqual([])
  })

  // Intent: Send must not email on a guess: a delivery that does not say where the account came from, or when it
  // entered, is not sent and says so.
  test.each([
    ['previousStageId', { previousStageId: undefined }],
    ['stageEnteredAt', { stageEnteredAt: undefined }],
  ])('a delivery without %s sends nothing and says it was not sent', async (_name, state) => {
    const t = fakeTerros(TRIGGER)
    const d = fakeDocusign()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await sendAccount(entering(webhook(TRIGGER), t, state), config, secrets, t.terros, d.deps, 'update')
    expect(d.attempts.posts).toBe(0)
    expect(t.writes).toEqual([])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('NOT sent'))
  })

  // Intent: accounts created in the trigger stage keep getting their agreement, once. Sales names no previous stage on
  // a created account, so the explicit `add` event is what tells it from an edit.
  test('an account created in the trigger stage sends once, however often the add is delivered', async () => {
    const t = fakeTerros(TRIGGER)
    const d = fakeDocusign()
    const add = entering(webhook(TRIGGER), t, { previousStageId: undefined })
    await sendAccount(add, config, secrets, t.terros, d.deps, 'add')
    await sendAccount(add, config, secrets, t.terros, d.deps, 'add')
    expect(d.attempts.posts).toBe(1)
    expect(t.record()).toMatch(new RegExp(`^sent:${T0}:`))
  })

  test('an update that names no previous stage sends nothing', async () => {
    const t = fakeTerros(TRIGGER)
    const d = fakeDocusign()
    await sendAccount(
      entering(webhook(TRIGGER), t, { previousStageId: undefined }),
      config,
      secrets,
      t.terros,
      d.deps,
      'update'
    )
    expect(d.attempts.posts).toBe(0)
  })

  test('an add for an earlier entry or with no entry time does not send', async () => {
    const t = fakeTerros(TRIGGER)
    const d = fakeDocusign()
    for (const stageEnteredAt of [new Date(T0 - 5000).toISOString(), undefined]) {
      const add = entering(webhook(TRIGGER), t, { previousStageId: undefined, stageEnteredAt })
      await sendAccount(add, config, secrets, t.terros, d.deps, 'add')
    }
    expect(d.attempts.posts).toBe(0)
  })

  // Intent: a delivery that waited in the queue belongs to an earlier visit; the account's newer entry sends from its
  // own delivery, and the old one must not claim it.
  test('a delivery for an earlier entry does not claim the current one', async () => {
    const t = fakeTerros(TRIGGER)
    const d = fakeDocusign()
    const earlier = T0 - 5000
    await sendAccount(
      entering(webhook(TRIGGER), t, { stageEnteredAt: new Date(earlier).toISOString() }),
      config,
      secrets,
      t.terros,
      d.deps
    )
    expect(d.attempts.posts).toBe(0)
    expect(t.writes).toEqual([])
  })

  // Intent: the check after the claim must see the current stage, so it asks for the strongly consistent read; a read
  // that fails sends nothing.
  test('the stage check after the claim asks for a consistent read', async () => {
    const t = fakeTerros(TRIGGER)
    const api = t.terros as unknown as { account: { get: (input: Record<string, unknown>) => Promise<unknown> } }
    const get = vi.spyOn(api.account, 'get')
    await run(webhook(TRIGGER), t, fakeDocusign())
    const asked = get.mock.calls.filter(([input]) => input[CONSISTENT_READ_OPTION] === true)
    expect(asked).toHaveLength(1)
  })

  test('a consistent read that fails releases the claim and sends nothing', async () => {
    const t = fakeTerros(TRIGGER)
    const d = fakeDocusign()
    const api = t.terros as unknown as { account: { get: (input: Record<string, unknown>) => Promise<unknown> } }
    const get = api.account.get
    api.account.get = async (input) => {
      if (input[CONSISTENT_READ_OPTION]) throw new Error('read failed')
      return get(input)
    }
    await run(webhook(TRIGGER), t, d)
    expect(d.attempts.posts).toBe(0)
    expect(t.record()).toMatch(new RegExp(`^released:${T0}:`))
  })

  // Intent: when the conditional save is refused as an invalid request (whatever its message) the claim is not made and nothing is sent, and the log says why.
  test.each([
    'onlyIfCustomField requires customFieldsPatch',
    'onlyIfCustomField is not available for this company: its per-key custom field save is off',
    'some other wording',
  ])('a conditional save refused as InvalidRequest (%s) sends nothing and is not a claim', async (message) => {
    const t = fakeTerros(TRIGGER)
    const d = fakeDocusign()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const api = t.terros as unknown as { account: { update: (input: never) => Promise<unknown> } }
    api.account.update = async () => {
      throw Object.assign(new Error(message), { code: INVALID_REQUEST_CODE })
    }
    await run(webhook(TRIGGER), t, d)
    expect(d.attempts.posts).toBe(0)
    expect(t.record()).toBeUndefined()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('NOT sent'))
  })

  // Intent: an aborted claim must not make its entry look new again; the web undo can restore it.
  test('an entry whose claim was released does not send when an undo restores it', async () => {
    const t = fakeTerros(TRIGGER)
    const d = fakeDocusign()
    const api = t.terros as unknown as { account: { update: (input: never) => Promise<unknown> } }
    const update = api.account.update
    let moved = false
    api.account.update = async (input: never) => {
      const result = await update(input)
      if (!moved) {
        moved = true
        t.moveTo(PENDING)
      }
      return result
    }
    await run(webhook(TRIGGER), t, d)
    expect(t.record()).toMatch(new RegExp(`^released:${T0}:`))
    t.stored.workflowStageId = TRIGGER
    t.stored.workflowHistory = [{ stageId: TRIGGER, timestamp: T0 }]
    await run(webhook(TRIGGER), t, d)
    expect(d.attempts.posts).toBe(0)
  })

  // Intent: a queued delivery must not supply a removed value; the stored account decides every mapped value.
  test('values removed since the delivery are not sent from the delivery', async () => {
    const t = fakeTerros(TRIGGER)
    t.stored.customFields['CF.unit'] = null
    const d = fakeDocusign()
    const delivered = webhook(TRIGGER) as unknown as Record<string, unknown>
    delivered.customFieldMap = { 'CF.unit': 'Unit 5' }
    await sendAccount(
      entering(delivered as unknown as AccountWebhookData, t) as never,
      { ...config, fieldMappings: { ...config.fieldMappings, 'CF.unit': 'unit' } },
      secrets,
      t.terros,
      d.deps
    )
    expect(d.envelopes[0]).toMatchObject({
      templateRoles: [{ tabs: { textTabs: [{ tabLabel: 'unit', value: '' }] } }],
    })
  })

  test('a signer removed from the stored account is not taken from the delivery', async () => {
    const t = fakeTerros(TRIGGER)
    delete t.stored.resident
    const d = fakeDocusign()
    await expect(run(webhook(TRIGGER), t, d)).rejects.toThrow('Missing signer.email mapping')
    expect(d.attempts.posts).toBe(0)
  })

  // Intent: a genuine later entry must not be lost because an older entry's delivery saved its claim first.
  test('a newer entry that loses the claim race to an older entry claims again and sends once', async () => {
    const t = fakeTerros(TRIGGER)
    const d = fakeDocusign()
    const api = t.terros as unknown as { account: { update: (input: never) => Promise<unknown> } }
    const update = api.account.update
    const arrived: { input: never; settle: (r: Promise<unknown>) => void }[] = []
    let both!: () => void
    const bothArrived = new Promise<void>((resolve) => (both = resolve))
    api.account.update = (input: never) => {
      if (arrived.length >= 2 || !(input as { onlyIfCustomField?: unknown }).onlyIfCustomField) return update(input)
      // The first two claim saves are held until both deliveries have read the same record; the older one saves first.
      return new Promise((resolve, reject) => {
        arrived.push({ input, settle: (r) => r.then(resolve, reject) })
        if (arrived.length === 2) both()
      })
    }
    const older = run(webhook(TRIGGER), t, d)
    await vi.waitFor(() => expect(arrived).toHaveLength(1))
    t.moveTo(PENDING)
    t.moveTo(TRIGGER)
    const newer = run(webhook(TRIGGER), t, d)
    await bothArrived
    const first = update(arrived[0]!.input)
    arrived[0]!.settle(first)
    await first
    arrived[1]!.settle(update(arrived[1]!.input))
    await Promise.all([older, newer])
    expect(d.attempts.posts).toBe(1)
    expect(t.record()).toBe(`sent:${T0 + 2}:env-1`)
  })

  // Intent: a claim that cannot be confirmed by reading the account back sends nothing and is given back.
  test.each([
    { name: 'a stale read that does not show the claim', read: 'stale' },
    { name: 'a failed read', read: 'fails' },
  ])('$name after the claim sends nothing and gives the claim back', async ({ read }) => {
    const t = fakeTerros(TRIGGER)
    const d = fakeDocusign()
    const api = t.terros as unknown as {
      account: { get: () => Promise<unknown>; update: (input: never) => Promise<unknown> }
    }
    const get = api.account.get
    const update = api.account.update
    let claimed = false
    api.account.update = async (input: never) => {
      const result = await update(input)
      claimed = claimed || !!(input as { onlyIfCustomField?: unknown }).onlyIfCustomField
      return result
    }
    let reads = 0
    api.account.get = async () => {
      // The first read is enter's, the second claim's, the third the read-back.
      if (++reads === 3) {
        if (read === 'fails') throw new Error('read failed')
        const stale = (await get()) as { account: { customFields: Record<string, unknown> } }
        stale.account.customFields = {}
        return stale
      }
      return get()
    }
    await run(webhook(TRIGGER), t, d)
    expect(claimed).toBe(true)
    expect(d.attempts.posts).toBe(0)
    expect(t.record()).toMatch(new RegExp(`^released:${T0}:`))
  })

  // Intent: Send changes only its marker; a stage move saved while it claims stays.
  test('a stage move saved during the claim survives and nothing is sent', async () => {
    const t = fakeTerros(TRIGGER)
    const d = fakeDocusign()
    const api = t.terros as unknown as { account: { update: (input: never) => Promise<unknown> } }
    const update = api.account.update
    api.account.update = async (input: never) => {
      const result = await update(input)
      if (t.stored.workflowStageId === TRIGGER) t.moveTo(PENDING)
      return result
    }
    await run(webhook(TRIGGER), t, d)
    expect(t.stored.workflowStageId).toBe(PENDING)
    expect(d.attempts.posts).toBe(0)
  })

  // Intent: the envelope carries what the account holds when the claim is confirmed, not what it held before sign-in.
  test.each([
    { name: 'corrected', email: 'new@example.test', posts: 1 },
    { name: 'removed', email: undefined, posts: 0 },
  ])('a signer email $name while Docusign sign-in ran is read again for the envelope', async ({ email, posts }) => {
    const t = fakeTerros(TRIGGER)
    const d = fakeDocusign()
    const slow: DocusignDeps = {
      ...d.deps,
      fetch: (async (url: string, init: RequestInit) => {
        if (String(url).endsWith('/oauth/token')) t.stored.resident = { firstName: 'Pat', email }
        return d.deps.fetch(url as never, init)
      }) as typeof fetch,
    }
    const result = sendAccount(entering(webhook(TRIGGER), t), config, secrets, t.terros, slow)
    if (posts) await result
    else await expect(result).rejects.toThrow('Missing signer.email mapping')
    expect(d.attempts.posts).toBe(posts)
    if (posts) expect(d.envelopes[0]).toMatchObject({ templateRoles: [{ email: 'new@example.test' }] })
    else expect(t.record()).toMatch(new RegExp(`^released:${T0}:`))
  })

  // Intent: the fix changes when Send runs, not what it can map; dotted fields of the stored account stay readable.
  test('a mapping to another field of the stored account, such as the owner, still works', async () => {
    const t = fakeTerros(TRIGGER)
    t.stored.owner = { email: 'rep@example.test' }
    const d = fakeDocusign()
    await sendAccount(
      entering(webhook(TRIGGER), t),
      { ...config, ccRoleName: 'Rep', fieldMappings: { ...config.fieldMappings, 'owner.email': 'cc.email' } },
      secrets,
      t.terros,
      d.deps
    )
    expect(d.envelopes[0]).toMatchObject({ templateRoles: [{}, { roleName: 'Rep', email: 'rep@example.test' }] })
  })

  test('entering the trigger stage creates one envelope and records it', async () => {
    const t = fakeTerros(TRIGGER)
    const d = fakeDocusign()
    const result = await run(webhook(TRIGGER), t, d)
    expect(result).toEqual({ envelopeId: 'env-1', status: 'sent' })
    expect(d.envelopes).toHaveLength(1)
    expect(d.envelopes[0]).toMatchObject({
      templateId: 'template-example',
      customFields: {
        textCustomFields: expect.arrayContaining([
          expect.objectContaining({ name: 'terrosAccountId', value: accountId }),
        ]),
      },
    })
    expect(t.record()).toBe(`sent:${T0 + 0}:env-1`)
  })

  test('edits while the account stays in the trigger stage, including the echo of its own writes, send nothing', async () => {
    const t = fakeTerros(TRIGGER)
    const d = fakeDocusign()
    await run(webhook(TRIGGER), t, d)
    await run(webhook(TRIGGER), t, d)
    await run(webhook(TRIGGER), t, d)
    expect(d.envelopes).toHaveLength(1)
  })

  test('parallel deliveries of one entry create one envelope', async () => {
    const t = fakeTerros(TRIGGER)
    const d = fakeDocusign()
    await Promise.all([run(webhook(TRIGGER), t, d), run(webhook(TRIGGER), t, d), run(webhook(TRIGGER), t, d)])
    expect(d.envelopes).toHaveLength(1)
    expect(t.record()).toBe(`sent:${T0 + 0}:env-1`)
  })

  test('the stage move Docusign makes after sending creates nothing', async () => {
    const t = fakeTerros(TRIGGER)
    const d = fakeDocusign()
    await run(webhook(TRIGGER), t, d)
    t.moveTo(PENDING)
    await run(webhook(PENDING), t, d)
    expect(d.envelopes).toHaveLength(1)
    expect(t.record()).toBe(`sent:${T0 + 0}:env-1`)
  })

  test('entering the trigger stage again, such as after a decline, sends a new envelope', async () => {
    const t = fakeTerros(TRIGGER)
    const d = fakeDocusign()
    await run(webhook(TRIGGER), t, d)
    t.moveTo(PENDING)
    await run(webhook(PENDING), t, d)
    t.moveTo('S.declined')
    await run(webhook('S.declined'), t, d)
    t.moveTo(TRIGGER)
    await run(webhook(TRIGGER), t, d)
    expect(d.envelopes).toHaveLength(2)
    expect(t.record()).toBe(`sent:${T0 + 3}:env-2`)
  })

  test('a delivery older than the account neither sends nor empties a live record', async () => {
    const t = fakeTerros(TRIGGER, `sent:${T0 + 0}:env-1`)
    const d = fakeDocusign()
    await run(webhook(PENDING), t, d)
    expect(t.record()).toBe(`sent:${T0 + 0}:env-1`)
    t.moveTo(PENDING)
    t.stored.customFields = {}
    await run(webhook(TRIGGER), t, d)
    expect(d.envelopes).toEqual([])
  })

  test('a re-entry sends even when no delivery for the exit ever arrived to empty the record', async () => {
    const t = fakeTerros(TRIGGER)
    const d = fakeDocusign()
    await run(webhook(TRIGGER), t, d)
    t.moveTo(PENDING)
    t.moveTo(TRIGGER)
    await run(webhook(TRIGGER), t, d)
    expect(d.envelopes).toHaveLength(2)
    expect(t.record()).toBe(`sent:${T0 + 2}:env-2`)
    // The late exit delivery finds the account back in the stage and leaves its record alone.
    await run(webhook(PENDING), t, d)
    expect(t.record()).toBe(`sent:${T0 + 2}:env-2`)
  })

  test('a delivery that waits for Docusign sign-in does not overwrite what another delivery settled meanwhile', async () => {
    const t = fakeTerros(TRIGGER)
    const d = fakeDocusign()
    let other: Promise<unknown> | undefined
    const slow: DocusignDeps = {
      ...d.deps,
      fetch: (async (url: string, init: RequestInit) => {
        if (String(url).endsWith('/oauth/token') && !other) {
          other = run(webhook(TRIGGER), t, d)
          await other
        }
        return d.deps.fetch(url as never, init)
      }) as typeof fetch,
    }
    await sendAccount(entering(webhook(TRIGGER), t), config, secrets, t.terros, slow)
    expect(d.envelopes).toHaveLength(1)
    expect(t.record()).toBe(`sent:${T0 + 0}:env-1`)
  })

  test('the envelope names its attempt, and recovery points at that attempt rather than the account', async () => {
    const t = fakeTerros(TRIGGER)
    const ok = fakeDocusign()
    await run(webhook(TRIGGER), t, ok)
    expect(ok.envelopes[0]).toMatchObject({
      transactionId: `${accountId}:${T0}`,
      customFields: {
        textCustomFields: expect.arrayContaining([
          { name: 'terrosSendAttempt', value: `${accountId}:${T0}`, show: 'false' },
        ]),
      },
    })

    const lost = fakeDocusign('network')
    t.moveTo(PENDING)
    t.moveTo(TRIGGER)
    await expect(run(webhook(TRIGGER), t, lost)).rejects.toThrow(`custom field is ${accountId}:${T0 + 2}`)
  })

  // Intent: sales's findCurrentWorkflowStageEntry (stage.test.ts): an action that keeps the stage adds a history item
  // but does not start a new entry.
  test('an action that keeps the account in the trigger stage is not a new entry', async () => {
    const t = fakeTerros(TRIGGER)
    const d = fakeDocusign()
    await run(webhook(TRIGGER), t, d)
    t.moveTo(TRIGGER)
    t.moveTo(TRIGGER)
    await run(webhook(TRIGGER), t, d)
    expect(d.envelopes).toHaveLength(1)
    expect(t.record()).toBe(`sent:${T0 + 0}:env-1`)
  })

  test('a history a caller wrote cannot start a second send: an undo back into the stage keeps its entry', async () => {
    const t = fakeTerros(TRIGGER)
    const d = fakeDocusign()
    await run(webhook(TRIGGER), t, d)
    t.moveTo(PENDING)
    t.stored.workflowStageId = TRIGGER
    t.stored.workflowHistory = [{ stageId: TRIGGER, timestamp: T0 }]
    await run(webhook(TRIGGER), t, d)
    expect(d.envelopes).toHaveLength(1)
  })

  test.each([
    {
      name: 'a move backdated into the stage, so the history ends elsewhere',
      history: [
        [TRIGGER, T0 + 0],
        [TRIGGER, T0 + 1],
        [PENDING, T0 + 2],
      ],
    },
    { name: 'no history at all, as on the legacy status path', history: [] },
  ] as const)('an account whose entry cannot be told sends nothing: $name', async ({ history }) => {
    const t = fakeTerros(TRIGGER)
    t.stored.workflowHistory = history.map(([stageId, timestamp]) => ({ stageId, timestamp }))
    const d = fakeDocusign()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await run(webhook(TRIGGER), t, d)
    expect(d.envelopes).toEqual([])
    expect(t.writes).toEqual([])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`${accountId}: the agreement was NOT sent`))
  })

  test('a delivery that waited for Docusign sign-in while the account entered the stage again leaves the new entry to its own delivery', async () => {
    const t = fakeTerros(TRIGGER)
    const d = fakeDocusign()
    let second: Promise<unknown> | undefined
    const slow: DocusignDeps = {
      ...d.deps,
      fetch: (async (url: string, init: RequestInit) => {
        if (String(url).endsWith('/oauth/token') && !second) {
          t.moveTo(PENDING)
          t.moveTo(TRIGGER)
          second = run(webhook(TRIGGER), t, d)
          await second
        }
        return d.deps.fetch(url as never, init)
      }) as typeof fetch,
    }
    await sendAccount(entering(webhook(TRIGGER), t), config, secrets, t.terros, slow)
    expect(d.envelopes).toHaveLength(1)
    expect(t.record()).toBe(`sent:${T0 + 2}:env-1`)
  })

  test('a send that finishes after the account entered the stage again does not overwrite the newer claim', async () => {
    const t = fakeTerros(TRIGGER)
    const d = fakeDocusign()
    let newer: Promise<unknown> | undefined
    const slow: DocusignDeps = {
      ...d.deps,
      fetch: (async (url: string, init: RequestInit) => {
        const res = await d.deps.fetch(url as never, init)
        if (init.method === 'POST' && !String(url).endsWith('/oauth/token') && !newer) {
          t.moveTo(PENDING)
          t.moveTo(TRIGGER)
          newer = run(webhook(TRIGGER), t, d)
          await newer
        }
        return res
      }) as typeof fetch,
    }
    await sendAccount(entering(webhook(TRIGGER), t), config, secrets, t.terros, slow)
    expect(d.envelopes).toHaveLength(2)
    expect(t.record()).toBe(`sent:${T0 + 2}:env-2`)
  })

  test('an undo back to an earlier entry after two sends is never a fresh entry', async () => {
    const t = fakeTerros(TRIGGER)
    const d = fakeDocusign()
    await run(webhook(TRIGGER), t, d)
    t.moveTo(PENDING)
    t.moveTo(TRIGGER)
    await run(webhook(TRIGGER), t, d)
    expect(t.record()).toBe(`sent:${T0 + 2}:env-2`)
    t.moveTo(PENDING)
    // The web undo rewrites the history to its earlier form, which ends in the first entry again.
    t.stored.workflowHistory = [{ stageId: TRIGGER, timestamp: T0 }]
    t.stored.workflowStageId = TRIGGER
    await run(webhook(TRIGGER), t, d)
    expect(d.envelopes).toHaveLength(2)
    expect(t.record()).toBe(`sent:${T0 + 2}:env-2`)
  })

  test('a stale delivery that reaches the first read after a re-entry sends the stored account, not its old data', async () => {
    const t = fakeTerros(TRIGGER)
    t.stored.resident = { firstName: 'Quinn', email: 'new@example.test' }
    const d = fakeDocusign()
    const stale = { ...webhook(TRIGGER), resident: { firstName: 'Pat', email: 'old@example.test' } }
    await run(stale as AccountWebhookData, t, d)
    expect(d.envelopes).toHaveLength(1)
    expect(JSON.stringify(d.envelopes[0])).toContain('new@example.test')
    expect(JSON.stringify(d.envelopes[0])).not.toContain('old@example.test')
  })

  test('a claim whose read-back finds the account left or re-entered the stage is released and sends nothing', async () => {
    const t = fakeTerros(TRIGGER)
    const d = fakeDocusign()
    const api = t.terros as unknown as { account: { update: (input: never) => Promise<unknown> } }
    const update = api.account.update
    let moved = false
    api.account.update = async (input: never) => {
      const result = await update(input)
      if (!moved) {
        moved = true
        t.moveTo(PENDING)
        t.moveTo(TRIGGER)
      }
      return result
    }
    await run(webhook(TRIGGER), t, d)
    expect(d.envelopes).toEqual([])
    expect(t.record()).toMatch(new RegExp(`^released:${T0}:`))
    await run(webhook(TRIGGER), t, d)
    expect(d.envelopes).toHaveLength(1)
    expect(t.record()).toBe(`sent:${T0 + 2}:env-1`)
  })

  test.each([
    { name: 'an unknown 4xx answer', status: 'opaque404' },
    { name: 'a 2xx answer for an envelope that is not dispatched', status: 'unconfirmed' },
    { name: 'a 4xx with an error code Docusign does not document as a refusal', status: 'unknownCode' },
  ] as const)(
    '$name leaves the attempt unresolved and never tells anyone to overwrite a newer claim',
    async ({ status }) => {
      const t = fakeTerros(TRIGGER)
      const d = fakeDocusign(status)
      const error = await run(webhook(TRIGGER), t, d).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(PermanentError)
      expect(t.record()).toMatch(/^sending:/)
      expect((error as Error).message).toMatch(/onlyIfCustomField expecting sending:/)
      await run(webhook(TRIGGER), t, d)
      expect(d.attempts.posts).toBe(1)
    }
  )

  test('two deliveries that read the same empty field send exactly one envelope, and the loser never calls Docusign', async () => {
    const t = fakeTerros(TRIGGER)
    const d = fakeDocusign()
    // Both deliveries read the empty field before either saves: the first save to arrive waits for the second.
    const api = t.terros as unknown as { account: { update: (input: never) => Promise<unknown> } }
    const update = api.account.update
    let arrived = 0
    let release!: () => void
    const both = new Promise<void>((resolve) => (release = resolve))
    api.account.update = async (input: never) => {
      if ((input as { onlyIfCustomField?: unknown }).onlyIfCustomField && ++arrived <= 2) {
        if (arrived === 2) release()
        await both
      }
      return update(input)
    }
    await Promise.all([run(webhook(TRIGGER), t, d), run(webhook(TRIGGER), t, d)])
    expect(arrived).toBeGreaterThanOrEqual(2)
    expect(d.attempts.posts).toBe(1)
    expect(t.record()).toBe(`sent:${T0 + 0}:env-1`)
  })

  test('the claim and the settle save only while the field holds what they read', async () => {
    const t = fakeTerros(TRIGGER)
    const d = fakeDocusign()
    await run(webhook(TRIGGER), t, d)
    const conditions = (t.writes as { onlyIfCustomField?: { fieldId: string; value?: string } }[]).map(
      (w) => w.onlyIfCustomField
    )
    expect(conditions).toEqual([
      { fieldId: FIELD },
      { fieldId: FIELD, value: expect.stringMatching(new RegExp(`^sending:${T0}:`)) },
    ])
  })

  test.each([
    { name: 'the save landed', landed: true, sends: 1 },
    { name: 'the save did not land', landed: false, sends: 0 },
  ])(
    'an unknown answer to the claim save is not a claim until the field holds the own token ($name)',
    async ({ landed, sends }) => {
      const t = fakeTerros(TRIGGER)
      const d = fakeDocusign()
      const api = t.terros as unknown as { account: { update: (input: never) => Promise<unknown> } }
      const update = api.account.update
      api.account.update = async (input: never) => {
        if (landed) await update(input)
        throw new Error('socket hang up')
      }
      const result = run(webhook(TRIGGER), t, d)
      if (landed) await result
      else await expect(result).rejects.toThrow('socket hang up')
      expect(d.attempts.posts).toBe(sends)
    }
  )

  test('an envelope that may have been created is never retried and keeps the account claimed', async () => {
    for (const status of ['network', 502] as const) {
      const t = fakeTerros(TRIGGER)
      const d = fakeDocusign(status)
      await expect(run(webhook(TRIGGER), t, d)).rejects.toBeInstanceOf(PermanentError)
      expect(t.record()).toMatch(/^sending:/)
      await run(webhook(TRIGGER), t, d)
      expect(d.attempts.posts).toBe(1)
    }
  })

  test.each([
    { lookup: 'found', sends: 1, record: new RegExp(`^sent:${T0}:env-first$`), rejects: false },
    { lookup: 'empty', sends: 0, record: /^sending:/, rejects: true },
    { lookup: 'draft', sends: 0, record: /^sending:/, rejects: true },
    { lookup: 'processing', sends: 0, record: /^sending:/, rejects: true },
    { lookup: 'two', sends: 0, record: /^sending:/, rejects: true },
    { lookup: 'error', sends: 0, record: /^sending:/, rejects: true },
  ] as const)(
    'a reused transaction ID counts as sent only when Docusign lookup finds the envelope (lookup $lookup)',
    async ({ lookup, record, rejects }) => {
      const t = fakeTerros(TRIGGER)
      const seen: string[] = []
      let posts = 0
      const deps: DocusignDeps = {
        sleep: async () => {},
        fetch: (async (url: string, init: RequestInit) => {
          if (String(url).endsWith('/oauth/token')) return Response.json({ access_token: 'token-example' })
          seen.push(`${init.method ?? 'GET'} ${new URL(String(url)).search}`)
          if (init.method === 'POST') posts++
          if (init.method === 'POST') return new Response('{"errorCode":"TRANSACTION_ID_IN_USE"}', { status: 400 })
          if (lookup === 'error') return new Response('{}', { status: 500 })
          const listed = {
            found: [{ envelopeId: 'env-first', status: 'sent' }],
            draft: [{ envelopeId: 'env-first', status: 'created' }],
            processing: [{ envelopeId: 'env-first', status: 'processing' }],
            two: [
              { envelopeId: 'env-first', status: 'sent' },
              { envelopeId: 'env-other', status: 'sent' },
            ],
            empty: [],
          }
          const envelopes = listed[lookup as keyof typeof listed]
          return Response.json({ envelopes })
        }) as typeof fetch,
      }
      const result = sendAccount(entering(webhook(TRIGGER), t), config, secrets, t.terros, deps)
      if (rejects) {
        const error = await result.catch((e: unknown) => e)
        expect(error).toBeInstanceOf(PermanentError)
        expect((error as Error).message).not.toMatch(/move the account out/)
      } else await expect(result).resolves.toEqual({ envelopeId: 'env-first', status: 'sent' })
      expect(t.record()).toMatch(record)
      expect(posts).toBe(1)
      expect(seen[1]).toContain(`transaction_ids=${encodeURIComponent(`${accountId}:${T0}`)}`)
    }
  )

  test('a refused envelope is recorded as failed and sent again only after leaving and re-entering the stage', async () => {
    const t = fakeTerros(TRIGGER)
    const refused = fakeDocusign(400)
    await expect(run(webhook(TRIGGER), t, refused)).rejects.toBeInstanceOf(PermanentError)
    expect(t.record()).toMatch(/^failed:.*400/)
    await run(webhook(TRIGGER), t, refused)
    expect(refused.envelopes).toHaveLength(1)

    const fixed = fakeDocusign()
    t.moveTo(PENDING)
    await run(webhook(PENDING), t, fixed)
    t.moveTo(TRIGGER)
    await run(webhook(TRIGGER), t, fixed)
    expect(fixed.envelopes).toHaveLength(1)
  })

  test('a missing signer email creates nothing and leaves the account unclaimed', async () => {
    const t = fakeTerros(TRIGGER)
    const d = fakeDocusign()
    t.stored.resident = { firstName: 'Pat' }
    const noEmail = { ...webhook(TRIGGER), resident: { firstName: 'Pat' } } as AccountWebhookData
    await expect(run(noEmail, t, d)).rejects.toThrow('Missing signer.email mapping')
    expect(t.writes).toEqual([])
  })

  test.each([{ triggerStageId: '' }, { claimFieldId: '' }])('setting %o is required', async (blank) => {
    const t = fakeTerros(TRIGGER)
    const d = fakeDocusign()
    await expect(sendAccount(webhook(TRIGGER), { ...config, ...blank }, secrets, t.terros, d.deps)).rejects.toThrow(
      /is required/
    )
    expect(d.envelopes).toEqual([])
  })
})
