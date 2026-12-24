import {
  type AccountId,
  type AccountWebhook,
  type AccountWebhookData,
  type CustomFieldId,
  IntegrationError,
  PermanentError,
  type TerrosClient,
  wrapConnectHandler,
} from '@terros-inc/sdk'

export type ScriptConfig = {
  triggerStages?: string
  sentStagesFieldId?: string
  messageTemplate?: string
  extraFields?: Record<string, string>
  dryRun?: boolean | string
}

export type Secrets = { webhookUrl?: string }

type Terros = Pick<TerrosClient, 'account'>

// The webhook names the account's owner, not who moved it, so the default credits only what it knows.
const DEFAULT_TEMPLATE = '*{account}* reached *{stage}* (owner: {rep})'
// An incoming webhook URL is its own credential. Refusing other hosts keeps account data from going anywhere else if
// the secret is mistyped or replaced.
const WEBHOOK_PREFIX = 'https://hooks.slack.com/'
const CLAIM_ATTEMPTS = 3

export const handler = wrapConnectHandler<AccountWebhook, void, ScriptConfig>(async (input, client) => {
  const payload = input.context.payload
  if (payload.action === 'remove') {
    console.log('Skipping Slack Stage Alert for an Account remove')
    return
  }
  await sendAlert(client, payload.data, input.context.config.scriptConfig, input.context.config.secrets as Secrets)
})

export async function sendAlert(
  terros: Terros,
  account: AccountWebhookData,
  config: ScriptConfig,
  secrets: Secrets
): Promise<void> {
  const triggerStages = splitList(config.triggerStages)
  const fieldId = text(config.sentStagesFieldId)
  if (!triggerStages.length || !fieldId) {
    throw new IntegrationError('triggerStages and sentStagesFieldId are required in the Slack Stage Alert settings')
  }
  if (!/^CF\.\S+$/.test(fieldId)) {
    throw new IntegrationError('sentStagesFieldId must be a Terros custom field ID starting with CF.')
  }
  const dryRun = isOn(config.dryRun)
  const webhookUrl = text(secrets.webhookUrl)
  if (!dryRun) {
    if (!webhookUrl) throw new IntegrationError('Slack webhookUrl is required in the install secrets')
    if (!webhookUrl.startsWith(WEBHOOK_PREFIX) || /\s/.test(webhookUrl)) {
      throw new IntegrationError(`Slack webhookUrl must be an incoming webhook URL starting with ${WEBHOOK_PREFIX}`)
    }
  }

  const stage = account.workflowState
  if (!stage || !isTriggerStage(stage, triggerStages)) {
    console.log(`Skipping account ${account.id}: its stage is not one of triggerStages`)
    return
  }
  // Terros sets stageEnteredAt only on the save that entered the stage, so an edit made while the account sits in the
  // stage, an undo or a rollback never alerts.
  if (!stage.stageEnteredAt) {
    console.log(`Skipping account ${account.id}: this update did not enter the stage`)
    return
  }
  const message = buildMessage(account, config)
  if (dryRun) {
    console.log(`Dry run: would post to Slack for account ${account.id} entering ${stage.stageId}:\n${message}`)
    return
  }

  const fieldIdTyped = fieldId as CustomFieldId
  if (!(await claimStage(terros, account.id, fieldIdTyped, stage.stageId))) {
    console.log(`Skipping account ${account.id}: stage ${stage.stageId} was already alerted`)
    return
  }
  try {
    await postToSlack(webhookUrl!, message)
  } catch (error) {
    // With no answer from Slack the post may have landed, so the stage stays marked: a retry would risk a second alert.
    if (error instanceof NoAnswerError) throw error
    // Slack refused the message, so the stage goes back to unalerted for the retry or the next entry.
    await releaseStage(terros, account.id, fieldIdTyped, stage.stageId, error)
    throw error
  }
  console.log(`Posted Slack alert for account ${account.id} entering ${stage.stageId}`)
}

function isTriggerStage(stage: NonNullable<AccountWebhookData['workflowState']>, triggerStages: string[]): boolean {
  return [stage.stageName, stage.stageId].some((value) => value && triggerStages.includes(value.trim().toLowerCase()))
}

/**
 * Adds the stage to the ledger, a comma-separated list of stage IDs in the custom field, with a save that applies only
 * while the field still holds what was read. Returns false when the stage is already listed, so a repeated delivery or
 * a second entry into a stage that already alerted posts nothing. A Conflict means another delivery changed the list
 * first, so it is read again.
 */
async function claimStage(terros: Terros, accountId: AccountId, fieldId: CustomFieldId, stageId: string) {
  for (let attempt = 1; ; attempt++) {
    const stages = await readLedger(terros, accountId, fieldId)
    if (stages.list.includes(stageId)) return false
    try {
      await terros.account.update({
        account: { accountId, customFieldsPatch: { [fieldId]: [...stages.list, stageId].join(',') } },
        onlyIfCustomField: { fieldId, ...(stages.raw ? { value: stages.raw } : {}) },
      })
      return true
    } catch (error) {
      if (codeOf(error) === 'Conflict' && attempt < CLAIM_ATTEMPTS) continue
      throw ledgerError(error, accountId)
    }
  }
}

async function releaseStage(
  terros: Terros,
  accountId: AccountId,
  fieldId: CustomFieldId,
  stageId: string,
  slackError: unknown
): Promise<void> {
  try {
    for (let attempt = 1; ; attempt++) {
      const stages = await readLedger(terros, accountId, fieldId)
      if (!stages.list.includes(stageId)) return
      const rest = stages.list.filter((id) => id !== stageId).join(',')
      try {
        await terros.account.update({
          account: { accountId, customFieldsPatch: { [fieldId]: rest || null } },
          onlyIfCustomField: { fieldId, value: stages.raw },
        })
        return
      } catch (error) {
        if (codeOf(error) === 'Conflict' && attempt < CLAIM_ATTEMPTS) continue
        throw error
      }
    }
  } catch (cause) {
    const reason = slackError instanceof Error ? slackError.message : 'unknown failure'
    throw new PermanentError(
      `Slack did not take the alert for account ${accountId} (${reason}), and stage ${stageId} could not be taken ` +
        `back out of the sent-stages field ${fieldId}, so that stage will not alert again. Remove ${stageId} from the ` +
        'field to alert it.',
      { cause }
    )
  }
}

async function readLedger(terros: Terros, accountId: AccountId, fieldId: CustomFieldId) {
  const { account } = await terros.account.get({ accountId, consistentRead: true })
  const value = account.customFields?.[fieldId]
  if (value === undefined || value === null || value === '') return { raw: '', list: [] as string[] }
  // The field is reserved for this script, so anything else in it is a person's value and is never overwritten.
  if (typeof value !== 'string' || !/^S\.[^,\s]+(,S\.[^,\s]+)*$/.test(value)) {
    throw new IntegrationError(
      `Account ${accountId} has a value in ${fieldId} that is not a list of stage IDs, so Slack Stage Alert will not ` +
        'write to it. Clear it or choose a field only this script uses.'
    )
  }
  return { raw: value, list: value.split(',') }
}

// Saving the field fails with these before anything is compared or written, so they come from the install's setup.
function ledgerError(error: unknown, accountId: AccountId): unknown {
  const code = codeOf(error)
  if (code === 'InvalidRequest' || code === 'NotAuthorized') {
    return new IntegrationError(
      `Slack Stage Alert could not save the sent-stages field on account ${accountId} (${code}), so nothing was ` +
        'posted. The install needs write access to that text field, and the company needs Feature:AccountUpdateAtomicPatch on.',
      { cause: error }
    )
  }
  return error
}

export function buildMessage(account: AccountWebhookData, config: ScriptConfig): string {
  const resident = account.resident ?? {}
  const personName = [text(resident.firstName), text(resident.lastName)].filter(Boolean).join(' ')
  const address = formatAddress(account.address)
  const owner = account.owner
  const ownerName = [text(owner?.firstName), text(owner?.lastName)].filter(Boolean).join(' ')
  const values: Record<string, string> = {
    rep: ownerName || text(owner?.email) || 'No rep',
    account:
      text(resident.businessName) ?? text(resident.name) ?? (personName || address) ?? `Terros account ${account.id}`,
    stage: account.workflowState?.stageName ?? account.workflowState?.stageId ?? '',
    address: address ?? '',
  }
  // The template is the install owner's own Slack markup, so it passes through; account data is escaped so a resident's
  // name cannot start a mention or a link.
  const lines = [
    (text(config.messageTemplate) ?? DEFAULT_TEMPLATE).replace(/\{(\w+)\}/g, (match, name: string) =>
      name in values ? escapeSlack(values[name]!) : match
    ),
  ]
  for (const [terrosField, label] of Object.entries(config.extraFields ?? {})) {
    const name = text(label)
    const value = readField(account, terrosField.trim())
    if (name && value !== undefined) lines.push(`${name}: ${escapeSlack(value)}`)
  }
  return lines.join('\n')
}

function escapeSlack(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function formatAddress(address: AccountWebhookData['address']): string | undefined {
  if (!address) return undefined
  const oneLine = text(address.oneLine)
  if (oneLine) return oneLine
  const street = [text(address.line1), text(address.line2) ?? text(address.unitNbr)].filter(Boolean).join(' ')
  const region = [text(address.countrySubd), text(address.postal1)].filter(Boolean).join(' ')
  return [street, text(address.locality), region].filter(Boolean).join(', ') || undefined
}

// A key is a Terros custom field ID (CF.…) or a path into the account webhook such as address.postal1.
function readField(account: AccountWebhookData, field: string): string | undefined {
  let value: unknown
  if (field.startsWith('CF.')) {
    value = (account.customFieldMap as Record<string, unknown> | undefined)?.[field]
  } else {
    value = account
    for (const key of field.replace(/^account\./, '').split('.')) value = isRecord(value) ? value[key] : undefined
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  // A multi-select custom field arrives as a list of choices.
  if (Array.isArray(value)) return value.map(text).filter(Boolean).join(', ') || undefined
  return text(value)
}

// Permanent so Connect does not retry it: a retry would find the stage marked and skip it anyway, and a run that
// shows as failed tells the install owner the alert may be missing.
class NoAnswerError extends PermanentError {
  constructor(reason: string) {
    super(`${reason}; the alert may or may not have been posted, so its stage stays marked as sent.`)
  }
}

/**
 * Posts the message. Slack answers 200 `ok` on success. A rate limit or server error throws a plain Error so Connect
 * retries it, and a missing answer throws a NoAnswerError; any other refusal (a revoked webhook, an archived channel) needs the install fixed. The URL is a
 * credential and is never logged or put in a message.
 */
async function postToSlack(webhookUrl: string, message: string): Promise<void> {
  let response: Response
  try {
    response = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: message }),
    })
  } catch (error) {
    // A transport error's message can quote the request URL, so only a bare error code is kept.
    const code = isRecord(error) && isRecord(error.cause) ? error.cause.code : undefined
    const detail = typeof code === 'string' && /^\w+$/.test(code) ? ` (${code})` : ''
    throw new NoAnswerError(`Slack got no response${detail}`)
  }
  const raw = (await response.text()).trim()
  if (response.ok) return

  const reason = /^[\w .-]{1,100}$/.test(raw) ? `: ${raw}` : ''
  const failure = `Slack webhook failed with ${response.status}${reason}`
  throw response.status === 429 || response.status >= 500 ? new Error(failure) : new IntegrationError(failure)
}

function codeOf(error: unknown): unknown {
  return isRecord(error) ? error.code : undefined
}

function isOn(value: boolean | string | undefined): boolean {
  return (
    value === true ||
    String(value ?? '')
      .trim()
      .toLowerCase() === 'true'
  )
}

function splitList(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean)
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
