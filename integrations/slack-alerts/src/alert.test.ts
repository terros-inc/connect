import { IntegrationError, PermanentError, type AccountWebhookData } from '@terros-inc/sdk'
import { afterEach, beforeEach, vi } from 'vitest'
import { sendAlert } from './alert.ts'
import { fakeTerros, installSlack, WEBHOOK_URL } from './fakeSlack.ts'

const FIELD = 'CF.sentstages'
const secrets = { webhookUrl: WEBHOOK_URL }
const config = { triggerStages: 'Appointment Set, S.sold', sentStagesFieldId: FIELD }

// The Account webhook as Terros sends it, with synthetic values.
const webhook: AccountWebhookData = {
  createdAt: '2026-09-01T15:00:00.000Z',
  updatedAt: '2026-09-01T16:00:00.000Z',
  id: 'Account.example',
  accountStatus: 'Active',
  teamId: 'Team.example',
  workflowState: {
    workflowId: 'WF.example',
    stageId: 'S.set',
    stageName: 'Appointment Set',
    previousStageId: 'S.new',
    stageEnteredAt: '2026-09-01T16:00:00.000Z',
  },
  owner: { userId: 'U.example', firstName: 'Sam', lastName: 'Setter', email: 'setter@example.test' },
  address: {
    line1: '123 Example St',
    locality: 'Austin',
    countrySubd: 'TX',
    postal1: '78701',
    latlng: { latitude: 30.2672, longitude: -97.7431 },
  },
  resident: { businessName: 'Acme Corp', firstName: 'Pat', lastName: 'Example', phone: '+15555550100' },
  customFieldMap: { 'CF.roof': 'Tile' },
}

const enters = (stageId: `S.${string}`, stageName: string): AccountWebhookData => ({
  ...webhook,
  workflowState: { ...webhook.workflowState!, stageId, stageName },
})

const stored = (customFields?: Record<string, string>) => ({ accountId: webhook.id, customFields })

const failureOf = (run: Promise<unknown>) =>
  run.then(
    () => undefined,
    (error: unknown) => error as Error
  )

let logs: string[]
beforeEach(() => {
  logs = []
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => void logs.push(args.map(String).join(' ')))
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

// Prevents: alerts for stages the customer did not choose, or a stage given by ID or in another case being missed.
test.each<[`S.${string}`, string, boolean]>([
  ['S.new', 'New Lead', false],
  ['S.set', 'appointment SET', true],
  ['S.sold', 'Sold', true],
  ['S.other', 'Contract Sent', false],
])('stage %s (%s) posts: %s', async (stageId, stageName, posts) => {
  const requests = installSlack()
  const terros = fakeTerros(stored())

  await sendAlert(terros.client, enters(stageId, stageName), config, secrets)

  expect(requests).toHaveLength(posts ? 1 : 0)
})

// Prevents: a message for every edit a rep makes while the account sits in the stage (notes, phone, custom fields).
test('an update that did not enter the stage posts nothing', async () => {
  const requests = installSlack()
  const terros = fakeTerros(stored())
  const edit = { ...webhook, workflowState: { ...webhook.workflowState!, stageEnteredAt: undefined } }

  await sendAlert(terros.client, edit, config, secrets)

  expect(requests).toHaveLength(0)
  expect(terros.client.account.get).not.toHaveBeenCalled()
})

// The ask: "once per account and stage".
describe('once per account and stage', () => {
  // Prevents: Connect delivering the same stage entry twice, or the rep moving the account out and back in, repeating
  // the alert; and the second trigger stage being swallowed because the first one alerted.
  test('a stage alerts once however often the account enters it, and each stage alerts for itself', async () => {
    const requests = installSlack()
    const terros = fakeTerros(stored())

    await sendAlert(terros.client, webhook, config, secrets)
    await sendAlert(terros.client, webhook, config, secrets)
    await sendAlert(terros.client, enters('S.new', 'New Lead'), config, secrets)
    await sendAlert(terros.client, webhook, config, secrets)
    await sendAlert(terros.client, enters('S.sold', 'Sold'), config, secrets)

    expect(requests.map((request) => request.body.text)).toEqual([
      '*Acme Corp* reached *Appointment Set* (owner: Sam Setter)',
      '*Acme Corp* reached *Sold* (owner: Sam Setter)',
    ])
    expect(terros.accounts.get(webhook.id)?.customFields?.[FIELD]).toBe('S.set,S.sold')
  })

  // Prevents: two simultaneous deliveries both reading an empty ledger and both posting.
  test('parallel deliveries of one entry post once', async () => {
    const requests = installSlack()
    const terros = fakeTerros(stored())

    await Promise.all([
      sendAlert(terros.client, webhook, config, secrets),
      sendAlert(terros.client, webhook, config, secrets),
      sendAlert(terros.client, webhook, config, secrets),
    ])

    expect(requests).toHaveLength(1)
  })

  // Prevents: two stages entered at once, each delivery overwriting the other's ledger entry from a stale read.
  test('parallel entries into two stages both alert and both stay listed', async () => {
    const requests = installSlack()
    const terros = fakeTerros(stored())

    await Promise.all([
      sendAlert(terros.client, enters('S.set', 'Appointment Set'), config, secrets),
      sendAlert(terros.client, enters('S.sold', 'Sold'), config, secrets),
    ])

    expect(requests).toHaveLength(2)
    expect(terros.accounts.get(webhook.id)?.customFields?.[FIELD]?.split(',').sort()).toEqual(['S.set', 'S.sold'])
  })

  // Prevents: overwriting a field someone else uses (a note or a number) because the install pointed at the wrong one.
  test('a value in the field that is not a stage list is never overwritten', async () => {
    const requests = installSlack()
    const terros = fakeTerros(stored({ [FIELD]: 'Call back Tuesday' }))

    expect(await failureOf(sendAlert(terros.client, webhook, config, secrets))).toBeInstanceOf(IntegrationError)

    expect(requests).toHaveLength(0)
    expect(terros.accounts.get(webhook.id)?.customFields?.[FIELD]).toBe('Call back Tuesday')
  })
})

describe('when Slack does not take the message', () => {
  // Prevents: a Slack outage marking the stage as alerted, so the retry and every later entry stay silent.
  test('a server error fails the run for a retry, and the retry posts', async () => {
    installSlack(() => new Response('', { status: 503 }))
    const terros = fakeTerros(stored())

    const failure = await failureOf(sendAlert(terros.client, webhook, config, secrets))

    expect(failure).toBeInstanceOf(Error)
    expect(failure).not.toBeInstanceOf(PermanentError)
    expect(terros.accounts.get(webhook.id)?.customFields?.[FIELD]).toBeUndefined()

    vi.unstubAllGlobals()
    const requests = installSlack()
    await sendAlert(terros.client, webhook, config, secrets)
    expect(requests).toHaveLength(1)
  })

  // Prevents: a revoked webhook retrying forever, and Slack's reason being lost for the person fixing the install.
  test('a revoked webhook fails for good with the reason Slack gave and releases the stage', async () => {
    installSlack(() => new Response('no_service', { status: 404 }))
    const terros = fakeTerros(stored())

    const failure = await failureOf(sendAlert(terros.client, webhook, config, secrets))

    expect(failure).toBeInstanceOf(IntegrationError)
    expect(failure?.message).toBe('Slack webhook failed with 404: no_service')
    expect(terros.accounts.get(webhook.id)?.customFields?.[FIELD]).toBeUndefined()
  })

  // Prevents: the webhook URL, which is the credential, appearing in a run's error output when the network fails.
  test('a network failure keeps the webhook URL out of the error', async () => {
    stubNetworkFailure()
    const terros = fakeTerros(stored())

    const failure = await failureOf(sendAlert(terros.client, webhook, config, secrets))

    expect(failure?.message).toContain('Slack got no response (ECONNRESET)')
    expect(failure?.message).not.toContain(WEBHOOK_URL)
  })

  // Prevents: a lost reply releasing the stage, so the retry posts an alert Slack may already have shown (the ask is one
  // alert per account and stage).
  test('with no answer from Slack the stage stays marked and a retry posts nothing', async () => {
    stubNetworkFailure()
    const terros = fakeTerros(stored())

    const failure = await failureOf(sendAlert(terros.client, webhook, config, secrets))

    expect(failure).toBeInstanceOf(PermanentError)
    expect(terros.accounts.get(webhook.id)?.customFields?.[FIELD]).toBe('S.set')

    vi.unstubAllGlobals()
    const requests = installSlack()
    await sendAlert(terros.client, webhook, config, secrets)
    expect(requests).toHaveLength(0)
  })

  // Prevents: a stage silently staying marked as sent after Slack refused it, with nobody told how to alert it.
  test('a ledger that cannot be cleaned up says which stage to remove', async () => {
    installSlack(() => new Response('invalid_token', { status: 403 }))
    const terros = fakeTerros(stored())
    const update = vi.mocked(terros.client.account.update)
    const realUpdate = update.getMockImplementation()!
    update.mockImplementation(async (input) => {
      if (input.account.customFieldsPatch?.[FIELD] === null) throw new Error('timeout')
      return realUpdate(input)
    })

    const failure = await failureOf(sendAlert(terros.client, webhook, config, secrets))

    expect(failure).toBeInstanceOf(PermanentError)
    expect(failure?.message).toContain('Remove S.set from the field to alert it')
  })
})

function stubNetworkFailure(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw Object.assign(new TypeError(`fetch failed for ${WEBHOOK_URL}`), { cause: { code: 'ECONNRESET' } })
    })
  )
}

describe('the message', () => {
  // The ask: a message with rep, account, stage and optional fields that the customer can configure.
  test('a custom template and extra fields are filled from the account', async () => {
    const requests = installSlack()
    const terros = fakeTerros(stored())

    await sendAlert(
      terros.client,
      webhook,
      {
        ...config,
        messageTemplate: ':tada: {rep} got {account} to {stage} at {address}',
        extraFields: { 'CF.roof': 'Roof', 'resident.phone': 'Phone', 'CF.missing': 'Gate code' },
      },
      secrets
    )

    expect(requests).toEqual([
      {
        url: WEBHOOK_URL,
        method: 'POST',
        body: {
          text: ':tada: Sam Setter got Acme Corp to Appointment Set at 123 Example St, Austin, TX 78701\nRoof: Tile\nPhone: +15555550100',
        },
      },
    ])
  })

  // Prevents: a multi-select custom field (a list of choices) vanishing from the alert because only strings were read.
  test('a multi-select extra field shows all its choices', async () => {
    const requests = installSlack()
    const terros = fakeTerros(stored())
    const multi = {
      ...webhook,
      customFieldMap: { 'CF.roof': ['Tile', 'Metal'], 'CF.gate': [] },
    } as unknown as AccountWebhookData

    await sendAlert(
      terros.client,
      multi,
      { ...config, extraFields: { 'CF.roof': 'Roof', 'CF.gate': 'Gate code' } },
      secrets
    )

    expect(requests[0]?.body.text).toBe('*Acme Corp* reached *Appointment Set* (owner: Sam Setter)\nRoof: Tile, Metal')
  })

  // Prevents: a homeowner's name such as <!channel> pinging the whole channel, or a link posing as the account.
  test('values from the account cannot start a mention or a link', async () => {
    const requests = installSlack()
    const terros = fakeTerros(stored())
    const hostile = { ...webhook, resident: { businessName: '<!channel> <https://example.test|Pay now> & co' } }

    await sendAlert(terros.client, hostile, config, secrets)

    expect(requests[0]?.body.text).toBe(
      '*&lt;!channel&gt; &lt;https://example.test|Pay now&gt; &amp; co* reached *Appointment Set* (owner: Sam Setter)'
    )
  })

  // Prevents: "undefined" or an empty name in the channel when an account has no rep yet.
  test('an account without a rep says so', async () => {
    const requests = installSlack()
    const terros = fakeTerros(stored())

    await sendAlert(terros.client, { ...webhook, owner: undefined }, config, secrets)

    expect(requests[0]?.body.text).toBe('*Acme Corp* reached *Appointment Set* (owner: No rep)')
  })
})

// The ask: dryRun. Prevents: a test install posting to the real channel or marking stages as alerted.
test('dryRun logs the message and posts and saves nothing, with or without a webhook URL', async () => {
  const requests = installSlack()
  const terros = fakeTerros(stored())

  await sendAlert(terros.client, webhook, { ...config, dryRun: 'true' }, {})

  expect(requests).toHaveLength(0)
  expect(terros.client.account.update).not.toHaveBeenCalled()
  expect(logs.join('\n')).toContain('*Acme Corp* reached *Appointment Set* (owner: Sam Setter)')
})

describe('install settings', () => {
  // Prevents: account data going to a host other than Slack when the secret is mistyped.
  test.each(['https://example.test/services/T/B/x', 'http://hooks.slack.com/services/T/B/x', 'not a url'])(
    'webhook URL %s is refused before any post',
    async (webhookUrl) => {
      const requests = installSlack()
      const terros = fakeTerros(stored())

      expect(await failureOf(sendAlert(terros.client, webhook, config, { webhookUrl }))).toBeInstanceOf(
        IntegrationError
      )

      expect(requests).toHaveLength(0)
      expect(terros.client.account.update).not.toHaveBeenCalled()
    }
  )

  test.each([
    ['no webhook URL', config, {}],
    ['no trigger stages', { ...config, triggerStages: ' , ' }, secrets],
    ['no sent-stages field', { ...config, sentStagesFieldId: undefined }, secrets],
    ['a sent-stages field that is not a custom field ID', { ...config, sentStagesFieldId: 'sentstages' }, secrets],
  ])('%s fails with a message for the install owner', async (_name, scriptConfig, installSecrets) => {
    installSlack()
    const terros = fakeTerros(stored())

    expect(await failureOf(sendAlert(terros.client, webhook, scriptConfig, installSecrets))).toBeInstanceOf(
      IntegrationError
    )
  })

  // Prevents: a company without atomic custom field saves getting a post that can never be recorded.
  test('a refused ledger save posts nothing and names the setup to fix', async () => {
    const requests = installSlack()
    const terros = fakeTerros(stored())
    ;(terros.client.account.update as ReturnType<typeof vi.fn>).mockRejectedValue(
      Object.assign(new Error('Invalid request'), { code: 'InvalidRequest' })
    )

    const failure = await failureOf(sendAlert(terros.client, webhook, config, secrets))

    expect(failure).toBeInstanceOf(IntegrationError)
    expect(failure?.message).toContain('Feature:AccountUpdateAtomicPatch')
    expect(requests).toHaveLength(0)
  })
})
