import { generateKeyPairSync } from 'node:crypto'
import { type AccountId, type AccountWebhookData, PermanentError } from '@terros-inc/sdk'
import { sendAccount, type DocusignDeps } from './outgoing.ts'

// Intent: TECH-9189 — an envelope is sent only when the account enters the trigger stage, once.
const accountId = 'Account.example1' as AccountId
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
  const stored = { accountId, workflowStageId: stageId, customFields: record ? { [FIELD]: record } : {} } as Record<
    string,
    any
  >
  const writes: unknown[] = []
  return {
    stored,
    writes,
    moveTo: (stage: string) => (stored.workflowStageId = stage),
    record: () => stored.customFields[FIELD] as string | undefined,
    terros: {
      account: {
        get: async () => {
          await Promise.resolve()
          return { type: 'success', account: structuredClone(stored) }
        },
        update: async (input: { account: { customFieldsPatch: Record<string, string | null> } }) => {
          await Promise.resolve()
          writes.push(input)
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

function fakeDocusign(envelopeStatus: 'ok' | number | 'network' = 'ok') {
  const envelopes: unknown[] = []
  const deps: DocusignDeps = {
    sleep: async () => {},
    fetch: (async (url: string, init: RequestInit) => {
      if (String(url).endsWith('/oauth/token')) return Response.json({ access_token: 'token-example' })
      if (envelopeStatus === 'network') throw new TypeError('fetch failed')
      envelopes.push(JSON.parse(String(init.body)))
      if (envelopeStatus === 'ok') return Response.json({ envelopeId: `env-${envelopes.length}`, status: 'sent' })
      return new Response('{}', { status: envelopeStatus })
    }) as typeof fetch,
  }
  return { envelopes, deps }
}

const run = (data: AccountWebhookData, t: ReturnType<typeof fakeTerros>, d: ReturnType<typeof fakeDocusign>) =>
  sendAccount(data, config, secrets, t.terros, d.deps)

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

  test('entering the trigger stage creates one envelope and records it', async () => {
    const t = fakeTerros(TRIGGER)
    const d = fakeDocusign()
    const result = await run(webhook(TRIGGER), t, d)
    expect(result).toEqual({ envelopeId: 'env-1', status: 'sent' })
    expect(d.envelopes).toHaveLength(1)
    expect(d.envelopes[0]).toMatchObject({
      templateId: 'template-example',
      customFields: { textCustomFields: [{ name: 'terrosAccountId', value: accountId }] },
    })
    expect(t.record()).toBe('sent:env-1')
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
    expect(t.record()).toBe('sent:env-1')
  })

  test('the stage move Docusign makes after sending creates nothing and empties the record', async () => {
    const t = fakeTerros(TRIGGER)
    const d = fakeDocusign()
    await run(webhook(TRIGGER), t, d)
    t.moveTo(PENDING)
    await run(webhook(PENDING), t, d)
    expect(d.envelopes).toHaveLength(1)
    expect(t.record()).toBeUndefined()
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
    expect(t.record()).toBe('sent:env-2')
  })

  test('a delivery older than the account neither sends nor empties a live record', async () => {
    const t = fakeTerros(TRIGGER, 'sent:env-1')
    const d = fakeDocusign()
    await run(webhook(PENDING), t, d)
    expect(t.record()).toBe('sent:env-1')
    t.moveTo(PENDING)
    t.stored.customFields = {}
    await run(webhook(TRIGGER), t, d)
    expect(d.envelopes).toEqual([])
  })

  test('an envelope that may have been created is never retried and keeps the account claimed', async () => {
    for (const status of ['network', 502] as const) {
      const t = fakeTerros(TRIGGER)
      const d = fakeDocusign(status)
      await expect(run(webhook(TRIGGER), t, d)).rejects.toBeInstanceOf(PermanentError)
      expect(t.record()).toMatch(/^sending:/)
      await run(webhook(TRIGGER), t, d)
      expect(d.envelopes.length).toBe(status === 'network' ? 0 : 1)
    }
  })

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
