import { randomUUID } from 'node:crypto'
import {
  type AccountId,
  type AccountWebhook,
  type AccountWebhookData,
  IntegrationError,
  PermanentError,
  type TerrosClient,
  wrapConnectHandler,
} from '@terros-inc/sdk'

export type ScriptConfig = {
  triggerStages?: string
  pipeline?: string
  dealstage?: string
  dealPropertyMappings?: Record<string, string>
}

export type Secrets = { serviceKey?: string }

type Terros = Pick<TerrosClient, 'account'>

const HUBSPOT_API = 'https://api.hubapi.com'

export const handler = wrapConnectHandler<AccountWebhook, void, ScriptConfig>(async (input, client) => {
  const payload = input.context.payload
  if (payload.action === 'remove') {
    console.log('Skipping HubSpot Deal Sync for an Account remove: HubSpot deals are never deleted')
    return
  }
  await syncDeal(client, payload.data, input.context.config.scriptConfig, input.context.config.secrets as Secrets)
})

export async function syncDeal(
  terros: Terros,
  account: AccountWebhookData,
  config: ScriptConfig,
  secrets: Secrets
): Promise<void> {
  const triggerStages = splitList(config.triggerStages)
  const pipeline = text(config.pipeline)
  const dealstage = text(config.dealstage)
  const serviceKey = text(secrets.serviceKey)
  if (!triggerStages.length || !pipeline || !dealstage) {
    throw new IntegrationError('triggerStages, pipeline and dealstage are required in the HubSpot Deal Sync settings')
  }
  if (!serviceKey) throw new IntegrationError('HubSpot serviceKey is required in the install secrets')
  // fetch rejects a header holding whitespace or control characters with an error that quotes the header, key included.
  if (!/^[\x21-\x7e]+$/.test(serviceKey)) {
    throw new IntegrationError(
      'HubSpot serviceKey contains spaces, line breaks or other characters a Service Key never has. Copy the key ' +
        'from HubSpot again and paste it into the install secret on its own.'
    )
  }

  const stage = account.workflowState
  const inTriggerStage = [stage?.stageName, stage?.stageId].some(
    (value) => value && triggerStages.includes(value.trim().toLowerCase())
  )
  if (!inTriggerStage) {
    console.log(`Skipping account ${account.id}: its stage is not one of triggerStages`)
    return
  }
  if (account.externalLeadId && !isMarker(account.externalLeadId)) {
    console.log(`Skipping account ${account.id}: already linked as ${account.externalLeadId}`)
    return
  }
  // The webhook can be older than the account: a parallel delivery may have linked it, or a person cleared a marker.
  const { account: stored } = await terros.account.get({ accountId: account.id })
  if (stored.externalLeadId) {
    if (isFreshClaim(stored.externalLeadId, Date.now())) {
      console.log(`Skipping account ${account.id}: another delivery is creating its deal`)
      return
    }
    if (isMarker(stored.externalLeadId)) {
      throw new IntegrationError(
        `Account ${account.id} has externalLeadId ${stored.externalLeadId}, so its HubSpot deal may or may not ` +
          'exist. Check HubSpot for the deal, then set the account externalLeadId to its ID, or clear it to send ' +
          'the account again.'
      )
    }
    console.log(`Skipping account ${account.id}: already linked as ${stored.externalLeadId}`)
    return
  }

  const ownerId = await findOwnerId(serviceKey, account.owner?.email)
  const properties = toDealProperties(account, { pipeline, dealstage, ownerId }, config.dealPropertyMappings)
  const dealId = await createDeal(terros, account.id, properties, serviceKey)
  if (dealId === undefined) console.log(`Skipping account ${account.id}: another delivery is creating its deal`)
}

// Marks an account one delivery has claimed but not yet linked, so no other delivery creates a second deal.
const PENDING_PREFIX = 'pending:'
// Marks an account whose deal create may have succeeded without the script learning the deal ID.
const FAILED_PREFIX = 'failed:'
// A delivery finishes well within this, so an older claim was left by a crash or a lost release write.
const CLAIM_TTL_MS = 5 * 60_000

function isMarker(externalLeadId: string): boolean {
  return externalLeadId.startsWith(PENDING_PREFIX) || externalLeadId.startsWith(FAILED_PREFIX)
}

function isFreshClaim(externalLeadId: string, now: number): boolean {
  if (!externalLeadId.startsWith(PENDING_PREFIX)) return false
  const claimedAt = Number(externalLeadId.slice(PENDING_PREFIX.length).split('/')[0])
  return Number.isFinite(claimedAt) && now - claimedAt < CLAIM_TTL_MS
}

/**
 * Creates the deal once and saves its ID as the account's externalLeadId. The account is first claimed with a pending
 * externalLeadId only one delivery can set, so parallel or repeated stage moves never create a second deal. A HubSpot
 * 4xx means no deal was created, so the claim is released for a later update to try again; any other failure may have
 * created one, so it leaves a failed marker for a person to resolve. Returns undefined when another delivery holds the
 * claim.
 */
async function createDeal(
  terros: Terros,
  accountId: AccountId,
  properties: Record<string, string>,
  serviceKey: string
): Promise<string | undefined> {
  const claim = `${PENDING_PREFIX}${Date.now()}/${randomUUID().slice(0, 8)}`
  if (!(await claimAccount(terros, accountId, claim))) return undefined

  let body: unknown
  try {
    body = await hubSpotRequest(serviceKey, 'POST', '/crm/v3/objects/deals', { properties })
  } catch (error) {
    if (statusOf(error) < 500) {
      await releaseClaim(terros, accountId, claim)
      throw error
    }
    // hubSpotRequest builds every message it throws, so this holds no transport detail or credential.
    const reason = error instanceof Error ? error.message : 'unknown failure'
    await saveExternalLeadId(terros, accountId, `${FAILED_PREFIX}${reason.slice(0, 200)}`)
    throw new PermanentError(
      `HubSpot did not confirm a deal for account ${accountId}: ${reason}. Its externalLeadId now starts with ` +
        'failed: so no retry creates a second deal. Check HubSpot for the deal, then set the account externalLeadId ' +
        'to its ID, or clear it to send the account again.',
      { cause: error }
    )
  }

  const id = isRecord(body) && typeof body.id === 'string' && /^\d+$/.test(body.id) ? body.id : undefined
  if (!id) {
    await saveExternalLeadId(terros, accountId, `${FAILED_PREFIX}no deal ID in the HubSpot response`)
    throw new IntegrationError(
      `HubSpot created a deal for account ${accountId} but its response had no deal ID. Set the account ` +
        'externalLeadId to the deal ID from HubSpot.'
    )
  }
  await saveExternalLeadId(terros, accountId, id)
  console.log(`Created HubSpot deal ${id} for account ${accountId}`)
  return id
}

// Returns whether this delivery holds the claim. A claim write that failed in transit may still have been saved, so
// the stored account decides; the claim is unique per delivery for that comparison.
async function claimAccount(terros: Terros, accountId: AccountId, claim: string): Promise<boolean> {
  try {
    await terros.account.update({ account: { accountId, externalLeadId: claim }, onlyIfNoExternalLeadId: true })
    return true
  } catch (error) {
    const { account } = await terros.account.get({ accountId }).catch(() => {
      throw error
    })
    if (account.externalLeadId === claim) return true
    if (account.externalLeadId) return false
    // The claim only checks that the attribute exists, so a stored empty value would block every claim for good.
    if (account.externalLeadId === '') {
      throw new PermanentError(
        `Account ${accountId} has an empty externalLeadId that keeps HubSpot Deal Sync from claiming it, so it never ` +
          'gets a deal. Clear it (send null to /account/update) to send the account.'
      )
    }
    throw error
  }
}

// A lost write here would leave the claim in place and the deal unlinked, so it is retried before giving up.
async function saveExternalLeadId(terros: Terros, accountId: AccountId, externalLeadId: string): Promise<void> {
  await retryWrite(`Could not save externalLeadId ${externalLeadId} on account ${accountId}`, () =>
    terros.account.update({ account: { accountId, externalLeadId } })
  )
}

// Clears this delivery's claim. A clear that was saved but whose response was lost frees the account for another
// delivery, so each attempt rereads the account and never clears a claim or deal ID that is not this delivery's.
async function releaseClaim(terros: Terros, accountId: AccountId, claim: string): Promise<void> {
  await retryWrite(`Could not clear externalLeadId ${claim} on account ${accountId}`, async () => {
    const { account } = await terros.account.get({ accountId })
    if (account.externalLeadId === claim) {
      await terros.account.update({ account: { accountId, externalLeadId: null } })
    }
  })
}

async function retryWrite(failure: string, write: () => Promise<unknown>): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await write()
      return
    } catch (cause) {
      if (attempt === 3) throw new PermanentError(failure, { cause })
      await new Promise((resolve) => setTimeout(resolve, attempt * 1000))
    }
  }
}

/** The HubSpot owner whose user email matches the Terros account owner's, so the deal lands with the same rep. */
async function findOwnerId(serviceKey: string, email: string | undefined): Promise<string | undefined> {
  const wanted = text(email)
  if (!wanted) return undefined
  const body = await hubSpotRequest(serviceKey, 'GET', `/crm/v3/owners?email=${encodeURIComponent(wanted)}&limit=1`)
  const owner = isRecord(body) && Array.isArray(body.results) ? body.results[0] : undefined
  return isRecord(owner) && owner.id !== undefined ? String(owner.id) : undefined
}

export function toDealProperties(
  account: AccountWebhookData,
  deal: { pipeline: string; dealstage: string; ownerId: string | undefined },
  mappings: Record<string, string> | undefined
): Record<string, string> {
  const resident = account.resident ?? {}
  const personName = [text(resident.firstName), text(resident.lastName)].filter(Boolean).join(' ')
  const address = formatAddress(account.address)
  const owner = account.owner
  const ownerName = [text(owner?.firstName), text(owner?.lastName)].filter(Boolean).join(' ')
  const contact = [text(resident.name) ?? personName, text(resident.email), text(resident.phone)].filter(Boolean)
  const description = [
    address && `Address: ${address}`,
    owner && `Terros rep: ${[ownerName, text(owner.email)].filter(Boolean).join(', ')}`,
    contact.length && `Contact: ${contact.join(', ')}`,
    text(account.note) && `Notes: ${text(account.note)}`,
    `Terros account: ${account.id}`,
  ].filter(Boolean)

  const properties: Record<string, string | undefined> = {
    dealname:
      text(resident.businessName) ?? text(resident.name) ?? (personName || address) ?? `Terros account ${account.id}`,
    pipeline: deal.pipeline,
    dealstage: deal.dealstage,
    hubspot_owner_id: deal.ownerId,
    description: description.join('\n'),
  }
  // Mapped fields come last so an install can refine any property, these defaults included, without a code change.
  // Empty Terros values are left out rather than blanking the HubSpot property.
  for (const [terrosField, property] of Object.entries(mappings ?? {})) {
    const name = text(property)
    const value = readField(account, terrosField.trim())
    if (name && value !== undefined) properties[name] = value
  }
  return Object.fromEntries(Object.entries(properties).filter((entry): entry is [string, string] => !!entry[1]))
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
  return text(value)
}

/**
 * Sends one request and returns the parsed body. A rate limit or server error throws a plain Error so Connect retries
 * it; any other refusal needs the install or the data fixed. The Authorization header is never logged.
 */
async function hubSpotRequest(serviceKey: string, method: 'GET' | 'POST', path: string, body?: unknown) {
  const endpoint = `HubSpot ${method} ${path.split('?')[0]}`
  let response: Response
  try {
    response = await fetch(`${HUBSPOT_API}${path}`, {
      method,
      headers: { Authorization: `Bearer ${serviceKey}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  } catch (error) {
    // A transport error's message and cause can quote the request headers, so only a bare error code is kept.
    const code = isRecord(error) && isRecord(error.cause) ? error.cause.code : undefined
    throw new Error(`${endpoint} got no response${typeof code === 'string' && /^\w+$/.test(code) ? ` (${code})` : ''}`)
  }
  const raw = await response.text()
  let parsed: unknown
  try {
    parsed = raw ? JSON.parse(raw) : undefined
  } catch {
    parsed = undefined
  }
  if (response.ok) return parsed

  const reason = isRecord(parsed) ? text(parsed.message)?.slice(0, 300) : undefined
  const message = `${endpoint} failed with ${response.status}${reason ? `: ${reason}` : ''}`
  const Failure = response.status === 429 || response.status >= 500 ? Error : IntegrationError
  throw Object.assign(new Failure(message), { status: response.status })
}

/** The HTTP status of a HubSpot response error; a network failure, with no response, has none. */
function statusOf(error: unknown): number {
  return isRecord(error) && typeof error.status === 'number' ? error.status : Number.POSITIVE_INFINITY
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
