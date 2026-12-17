import { randomUUID } from 'node:crypto'
import {
  type AccountId,
  type AccountWebhook,
  type CustomFieldMap,
  IntegrationError,
  PermanentError,
  type SmallAddress,
  type TerrosClient,
  type TinyResidentData,
  wrapConnectHandler,
} from '@terros-inc/sdk'
import {
  builderPrimeRequest,
  describeShape,
  extractClientOpportunityId,
  isOn,
  isRecord,
  requireSecret,
  type ScriptConfig,
  type Secrets,
  text,
  toBaseUrl,
  toId,
} from './builderprime.ts'

type Person = { firstName?: string; lastName?: string; email?: string }

/** An account in the Account webhook's shape, which the Event script rebuilds from the stored account. */
export type LeadSource = {
  accountId: AccountId
  stageName?: string
  resident?: TinyResidentData
  address?: Partial<SmallAddress>
  owner?: Person
  closer?: Person
  note?: string
  customFieldMap?: CustomFieldMap
}

type Terros = Pick<TerrosClient, 'account'>

export const handler = wrapConnectHandler<AccountWebhook, void, ScriptConfig>(async (input, client) => {
  const payload = input.context.payload
  const config = input.context.config.scriptConfig
  if (payload.action === 'remove') {
    console.log('Skipping Builder Prime Lead Sync for an Account remove: Builder Prime leads are never deleted')
    return
  }
  const { data } = payload
  await syncLead(
    client,
    {
      accountId: data.id,
      stageName: data.workflowState?.stageName,
      resident: data.resident,
      address: data.address,
      owner: data.owner,
      closer: data.closer,
      note: data.note,
      customFieldMap: data.customFieldMap,
    },
    data.externalLeadId,
    config,
    input.context.config.secrets as Secrets
  )
})

export async function syncLead(
  terros: Terros,
  source: LeadSource,
  webhookExternalLeadId: string | undefined,
  config: ScriptConfig,
  secrets: Secrets
): Promise<void> {
  if (isOn(config.disabled)) {
    console.log(`Builder Prime Lead Sync is disabled, skipping account ${source.accountId}`)
    return
  }
  const baseUrl = toBaseUrl(config.subdomain)
  const stages = splitList(config.leadStages)
  if (stages.length && !stages.includes(source.stageName?.trim().toLowerCase() ?? '')) {
    console.log(`Skipping account ${source.accountId}: its stage is not one of leadStages`)
    return
  }
  if (webhookExternalLeadId) {
    console.log(`Skipping account ${source.accountId}: already linked as ${webhookExternalLeadId}`)
    return
  }
  // The webhook can be older than the account: a parallel delivery may have linked it since.
  const { account: stored } = await terros.account.get({ accountId: source.accountId })
  if (stored.externalLeadId) {
    console.log(`Skipping account ${source.accountId}: already linked as ${stored.externalLeadId}`)
    return
  }
  const lead = toLead(source, config)
  if (!lead) {
    console.log(`Skipping account ${source.accountId}: the resident has no name to send`)
    return
  }
  if (isOn(config.dryRun)) {
    logDryRun(source.accountId, lead)
    return
  }
  const id = await createLead(terros, source.accountId, lead, config, secrets, baseUrl)
  if (id === undefined) console.log(`Skipping account ${source.accountId}: another delivery is creating its lead`)
}

/** The Builder Prime clientOpportunityId saved on the account, creating the lead first when it has none (not in dry run). */
export async function ensureLead(
  terros: Terros,
  source: LeadSource,
  storedExternalLeadId: string | undefined,
  config: ScriptConfig,
  secrets: Secrets,
  baseUrl: string
): Promise<number | undefined> {
  const linked = toId(storedExternalLeadId)
  if (linked !== undefined) return linked
  if (storedExternalLeadId) {
    if (isFreshClaim(storedExternalLeadId, Date.now())) {
      // A plain Error keeps the run retryable: the other delivery will have saved the ID by then.
      throw new Error(`Account ${source.accountId}'s Builder Prime lead is being created; retrying later`)
    }
    throw new IntegrationError(
      `Account ${source.accountId} has externalLeadId ${storedExternalLeadId}, which is not a Builder Prime ` +
        'clientOpportunityId. Set it to the lead ID, or clear it to create the lead again.'
    )
  }
  const lead = toLead(source, config)
  if (!lead) {
    throw new IntegrationError(
      `Account ${source.accountId} has no Builder Prime lead and no resident name to create one. Add the name, then ` +
        'save the appointment again.'
    )
  }
  if (isOn(config.dryRun)) {
    logDryRun(source.accountId, lead)
    return undefined
  }
  const id = await createLead(terros, source.accountId, lead, config, secrets, baseUrl)
  if (id === undefined) {
    throw new Error(`Account ${source.accountId}'s Builder Prime lead is being created by another run; retrying later`)
  }
  return id
}

function logDryRun(accountId: AccountId, lead: Record<string, unknown>): void {
  console.log(
    `DRY RUN: would create a Builder Prime lead for account ${accountId} with ${Object.keys(lead).join(', ')}`
  )
}

// Marks an account one delivery has claimed but not yet linked, so no other delivery creates a second lead.
const PENDING_PREFIX = 'pending:'
// Marks an account whose lead create failed or may have created a lead without returning its ID.
const FAILED_PREFIX = 'failed:'
const CLAIM_TTL_MS = 5 * 60_000

function isFreshClaim(externalLeadId: string, now: number): boolean {
  if (!externalLeadId.startsWith(PENDING_PREFIX)) return false
  const claimedAt = Number(externalLeadId.slice(PENDING_PREFIX.length).split('/')[0])
  return Number.isFinite(claimedAt) && now - claimedAt < CLAIM_TTL_MS
}

/**
 * Creates the lead once and saves its ID as the account's externalLeadId. Builder Prime has no lead lookup or update,
 * so the account is first claimed with a pending externalLeadId only one delivery can set, and a failed create leaves
 * a failed marker for a person to clear rather than letting a retry send the lead twice. Returns undefined when
 * another delivery holds the claim.
 */
async function createLead(
  terros: Terros,
  accountId: AccountId,
  lead: Record<string, unknown>,
  config: ScriptConfig,
  secrets: Secrets,
  baseUrl: string
): Promise<number | undefined> {
  const secretKey = requireSecret(secrets, 'leadsSecretKey')
  const claim = `${PENDING_PREFIX}${Date.now()}/${randomUUID().slice(0, 8)}`
  if (!(await claimAccount(terros, accountId, claim))) return undefined

  let body: unknown
  try {
    body = await builderPrimeRequest(baseUrl, '/api/clients/v1', { ...lead, secretKey })
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    await saveExternalLeadId(terros, accountId, `${FAILED_PREFIX}${reason.slice(0, 200)}`)
    const Failure = error instanceof IntegrationError ? IntegrationError : PermanentError
    throw new Failure(
      `Builder Prime did not confirm a lead for account ${accountId}: ${reason}. Its externalLeadId now ` +
        'starts with failed: so no retry sends it twice. Check Builder Prime for the lead, then set the account ' +
        'externalLeadId to its ID, or clear it to send the account again.',
      { cause: error }
    )
  }

  const id = extractClientOpportunityId(body, config.clientIdResponsePath)
  if (id === undefined) {
    const shape = describeShape(body)
    await saveExternalLeadId(terros, accountId, `${FAILED_PREFIX}no lead ID in a response with ${shape}`)
    throw new IntegrationError(
      `Builder Prime created a lead for account ${accountId} but its response had no recognizable ` +
        `clientOpportunityId (${shape}). Set clientIdResponsePath to the ID's dot-delimited path, then set the ` +
        'account externalLeadId to the lead ID from Builder Prime.'
    )
  }
  await saveExternalLeadId(terros, accountId, String(id))
  console.log(`Created Builder Prime lead ${id} for account ${accountId}`)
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
    throw error
  }
}

// A lost write here would leave the claim in place and the lead unlinked, so it is retried before giving up.
async function saveExternalLeadId(terros: Terros, accountId: AccountId, externalLeadId: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await terros.account.update({ account: { accountId, externalLeadId } })
      return
    } catch (cause) {
      if (attempt === 3) {
        throw new PermanentError(`Could not save externalLeadId ${externalLeadId} on account ${accountId}`, { cause })
      }
      await new Promise((resolve) => setTimeout(resolve, attempt * 1000))
    }
  }
}

type CustomField = { customFieldName: string; customFieldValue: string }

export function toLead(source: LeadSource, config: ScriptConfig): Record<string, unknown> | undefined {
  const resident = source.resident ?? {}
  const [nameFirst, ...nameRest] = (text(resident.name) ?? '').split(/\s+/)
  const firstName = text(resident.firstName) ?? text(nameFirst)
  const lastName = text(resident.lastName) ?? text(nameRest.join(' '))
  if (!firstName && !lastName) return undefined

  const address = source.address ?? {}
  const customFields = toCustomFields(source, config.customFieldMappings)
  const lead: Record<string, unknown> = {
    firstName,
    lastName,
    email: text(resident.email),
    mobilePhone: text(resident.phone),
    addressLine1: text(address.line1),
    addressLine2: text(address.line2) ?? text(address.unitNbr),
    city: text(address.locality),
    state: text(address.countrySubd),
    zip: text(address.postal1),
    notes: text(source.note),
    leadStatusName: lookup(config.leadStatusMappings, source.stageName) ?? text(config.defaultLeadStatusName),
    leadSourceName: text(config.defaultLeadSourceName),
    salesPersonFirstName: text(source.closer?.firstName),
    salesPersonLastName: text(source.closer?.lastName),
    leadSetterFirstName: text(source.owner?.firstName),
    leadSetterLastName: text(source.owner?.lastName),
    className: text(config.defaultClassName),
    projectTypeName: text(config.defaultProjectTypeName),
    externalId: source.accountId,
    customFields: customFields.length ? customFields : undefined,
  }
  return Object.fromEntries(Object.entries(lead).filter(([, value]) => value !== undefined))
}

// Keys are a Terros custom field ID (CF.…) or a path into the account webhook such as resident.email; values are the
// Builder Prime custom field names. Empty Terros values are left out rather than clearing the Builder Prime field.
function toCustomFields(source: LeadSource, mappings: Record<string, string> | undefined): CustomField[] {
  const fields: CustomField[] = []
  for (const [terrosField, customFieldName] of Object.entries(mappings ?? {})) {
    const name = text(customFieldName)
    const value = readField(source, terrosField.trim())
    if (!name || value === undefined) continue
    fields.push({ customFieldName: name, customFieldValue: value })
  }
  return fields
}

function readField(source: LeadSource, field: string): string | undefined {
  let value: unknown
  if (field.startsWith('CF.')) {
    value = source.customFieldMap?.[field as keyof CustomFieldMap]
  } else {
    value = source
    for (const key of field.replace(/^account\./, '').split('.')) value = isRecord(value) ? value[key] : undefined
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return text(value)
}

export function lookup(mappings: Record<string, string> | undefined, key: string | undefined): string | undefined {
  const wanted = key?.trim().toLowerCase()
  if (!wanted) return undefined
  const found = Object.entries(mappings ?? {}).find(([candidate]) => candidate.trim().toLowerCase() === wanted)
  return text(found?.[1])
}

function splitList(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean)
}
