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
  actionReasonId?: number | string
  employeeId?: string
  sourceCode?: number | string
  branchId?: number | string
}

export type Secrets = { apiKey?: string }

type Terros = Pick<TerrosClient, 'account'>

export const REAL_GREEN_API = 'https://saapi.realgreen.com'

export const handler = wrapConnectHandler<AccountWebhook, void, ScriptConfig>(async (input, client) => {
  const payload = input.context.payload
  if (payload.action === 'remove') {
    console.log('Skipping Real Green Lead Sync for an Account remove: Real Green leads are never deleted')
    return
  }
  await syncLead(client, payload.data, input.context.config.scriptConfig, input.context.config.secrets as Secrets)
})

export async function syncLead(
  terros: Terros,
  account: AccountWebhookData,
  config: ScriptConfig,
  secrets: Secrets
): Promise<void> {
  const triggerStages = splitList(config.triggerStages)
  const actionReasonId = integer(config.actionReasonId)
  const employeeId = text(config.employeeId)
  const apiKey = text(secrets.apiKey)
  if (!triggerStages.length || actionReasonId === undefined || !employeeId) {
    throw new IntegrationError(
      'triggerStages, actionReasonId and employeeId are required in the Real Green Lead Sync settings'
    )
  }
  if (!apiKey) throw new IntegrationError('Real Green apiKey is required in the install secrets')
  // fetch rejects a header holding whitespace or control characters with an error that quotes the header, key included.
  if (!/^[\x21-\x7e]+$/.test(apiKey)) {
    throw new IntegrationError(
      'Real Green apiKey contains spaces, line breaks or other characters an API key never has. Copy the key again ' +
        'and paste it into the install secret on its own.'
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
  // Real Green keys a customer by its zip, so a lead without one is refused; failing here keeps the account unclaimed.
  if (!text(account.address?.postal1)) {
    throw new IntegrationError(`Account ${account.id} has no zip code, which Real Green requires for a lead`)
  }
  // The webhook can be older than the account: a parallel delivery may have linked it, or a person cleared a marker.
  const { account: stored } = await terros.account.get({ accountId: account.id })
  if (stored.externalLeadId) {
    if (isFreshClaim(stored.externalLeadId, Date.now())) {
      console.log(`Skipping account ${account.id}: another delivery is sending its lead`)
      return
    }
    if (isMarker(stored.externalLeadId)) {
      throw new IntegrationError(
        `Account ${account.id} has externalLeadId ${stored.externalLeadId}, so its Real Green lead may or may not ` +
          'exist. Check Real Green for the customer, then set the account externalLeadId to its customer number, ' +
          'or clear it to send the account again.'
      )
    }
    console.log(`Skipping account ${account.id}: already linked as ${stored.externalLeadId}`)
    return
  }

  const repEmployeeId = (await findEmployeeId(apiKey, account.owner?.email)) ?? employeeId
  const lead = toLeadForm(account, {
    actionReasonId,
    employeeId: repEmployeeId,
    sourceCode: integer(config.sourceCode),
    branchId: integer(config.branchId),
  })
  const custNo = await submitLead(terros, account.id, lead, apiKey)
  if (custNo === undefined) console.log(`Skipping account ${account.id}: another delivery is sending its lead`)
}

// Marks an account one delivery has claimed but not yet linked, so no other delivery submits a second lead.
const PENDING_PREFIX = 'pending:'
// Marks an account whose lead submit may have succeeded without the script learning the customer number.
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
 * Submits the lead once and saves Real Green's customer number as the account's externalLeadId. The account is first
 * claimed with a pending externalLeadId only one delivery can set, so parallel or repeated stage moves never submit a
 * second lead. A Real Green 4xx, or an answer with success false, means nothing was saved, so the claim is released for
 * a later update to try again; any other failure may have saved the lead, so it leaves a failed marker for a person to
 * resolve. Returns undefined when another delivery holds the claim.
 */
async function submitLead(
  terros: Terros,
  accountId: AccountId,
  lead: LeadForm,
  apiKey: string
): Promise<number | undefined> {
  const claim = `${PENDING_PREFIX}${Date.now()}/${randomUUID().slice(0, 8)}`
  if (!(await claimAccount(terros, accountId, claim))) return undefined

  let body: unknown
  try {
    body = await realGreenRequest(apiKey, 'POST', '/LeadForm/Submit', lead)
  } catch (error) {
    if (statusOf(error) < 500) {
      await releaseClaim(terros, accountId, claim)
      throw error
    }
    // realGreenRequest builds every message it throws, so this holds no transport detail or credential.
    const reason = error instanceof Error ? error.message : 'unknown failure'
    await saveExternalLeadId(terros, accountId, `${FAILED_PREFIX}${reason.slice(0, 200)}`)
    throw new PermanentError(
      `Real Green did not confirm a lead for account ${accountId}: ${reason}. Its externalLeadId now starts with ` +
        'failed: so no retry submits a second lead. Check Real Green for the customer, then set the account ' +
        'externalLeadId to its customer number, or clear it to send the account again.',
      { cause: error }
    )
  }

  // The lead form answers 200 with success false when it refuses a lead, for example an unknown call reason.
  if (isRecord(body) && body.success === false) {
    await releaseClaim(terros, accountId, claim)
    const reason = text(body.responseMessage)?.slice(0, 300)
    throw new IntegrationError(`Real Green refused the lead for account ${accountId}${reason ? `: ${reason}` : ''}`)
  }
  const custNo = isRecord(body) && Number.isInteger(body.custNo) && Number(body.custNo) > 0 ? Number(body.custNo) : 0
  if (!custNo) {
    await saveExternalLeadId(terros, accountId, `${FAILED_PREFIX}no customer number in the Real Green response`)
    throw new IntegrationError(
      `Real Green accepted the lead for account ${accountId} but its response had no customer number. Set the ` +
        'account externalLeadId to the customer number from Real Green.'
    )
  }
  await saveExternalLeadId(terros, accountId, String(custNo))
  console.log(`Sent account ${accountId} to Real Green as customer ${custNo}`)
  return custNo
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
        `Account ${accountId} has an empty externalLeadId that keeps Real Green Lead Sync from claiming it, so it ` +
          'never gets a lead. Clear it (send null to /account/update) to send the account.'
      )
    }
    throw error
  }
}

// A lost write here would leave the claim in place and the lead unlinked, so it is retried before giving up.
async function saveExternalLeadId(terros: Terros, accountId: AccountId, externalLeadId: string): Promise<void> {
  await retryWrite(`Could not save externalLeadId ${externalLeadId} on account ${accountId}`, () =>
    terros.account.update({ account: { accountId, externalLeadId } })
  )
}

// Clears this delivery's claim. A clear that was saved but whose response was lost frees the account for another
// delivery, so each attempt rereads the account and never clears a claim or customer number that is not this one's.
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

/**
 * The active Real Green employee whose email matches the Terros account owner's, so the lead lands with the same rep.
 * Real Green answers an unknown email with a 400 or 404, which only means there is no match; any other failure, such
 * as a rate limit, is thrown so the lead is not entered under the fallback employee by mistake.
 */
async function findEmployeeId(apiKey: string, email: string | undefined): Promise<string | undefined> {
  const wanted = text(email)
  if (!wanted) return undefined
  let body: unknown
  try {
    body = await realGreenRequest(apiKey, 'GET', `/Employee/Email/${encodeURIComponent(wanted)}`)
  } catch (error) {
    if (statusOf(error) === 400 || statusOf(error) === 404) return undefined
    throw error
  }
  if (!isRecord(body) || body.active === false) return undefined
  return text(body.id)
}

/** The `LeadForm` body of `POST /LeadForm/Submit`, as Real Green's Swagger document describes it. */
export type LeadForm = {
  firstName?: string
  lastName?: string
  name?: string
  emailAddress?: string
  cellPhoneNumber?: string
  streetNumberAndName?: string
  zipcode?: string
  formattedAddress?: {
    addressLine1?: string
    addressLine2?: string
    city?: string
    state?: string
    zip?: string
    countryCode?: string
    latitude?: number
    longitude?: number
  }
  sourceCode?: number
  branchID?: number
  actionReasonID: number
  employeeId: string
  callLogNotes: string
}

export function toLeadForm(
  account: AccountWebhookData,
  settings: { actionReasonId: number; employeeId: string; sourceCode?: number; branchId?: number }
): LeadForm {
  const resident = account.resident ?? {}
  const address = account.address
  const owner = account.owner
  const ownerName = [text(owner?.firstName), text(owner?.lastName)].filter(Boolean).join(' ')
  const street = [text(address?.line1), text(address?.line2) ?? text(address?.unitNbr)].filter(Boolean).join(' ')
  const [firstName, lastName] = splitName(resident)
  const callLogNotes = [
    'Sent from Terros.',
    owner && `Terros rep: ${[ownerName, text(owner.email)].filter(Boolean).join(', ')}`,
    account.workflowState?.stageName && `Terros stage: ${account.workflowState.stageName}`,
    text(account.note) && `Notes: ${text(account.note)}`,
    `Terros account: ${account.id}`,
  ].filter(Boolean)

  const lead: LeadForm = {
    firstName,
    lastName,
    name:
      text(resident.name) ??
      ([text(resident.firstName), text(resident.lastName)].filter(Boolean).join(' ') || text(resident.businessName)),
    emailAddress: text(resident.email),
    cellPhoneNumber: phoneDigits(resident.phone),
    streetNumberAndName: street || undefined,
    zipcode: text(address?.postal1),
    formattedAddress: address && {
      addressLine1: text(address.line1),
      addressLine2: text(address.line2) ?? text(address.unitNbr),
      city: text(address.locality),
      state: text(address.countrySubd),
      zip: text(address.postal1),
      countryCode: address.country,
      latitude: address.latlng?.latitude,
      longitude: address.latlng?.longitude,
    },
    sourceCode: settings.sourceCode,
    branchID: settings.branchId,
    actionReasonID: settings.actionReasonId,
    employeeId: settings.employeeId,
    // Real Green's call log note holds at most 7000 characters.
    callLogNotes: callLogNotes.join('\n').slice(0, 7000),
  }
  return JSON.parse(JSON.stringify(lead)) as LeadForm
}

// Real Green needs a first and last name on every customer, so a single-word or business-only name still fills both.
function splitName(resident: NonNullable<AccountWebhookData['resident']>): [string, string] {
  const first = text(resident.firstName)
  const last = text(resident.lastName)
  if (first || last) return [first ?? '', last ?? first ?? '']
  const words = (text(resident.name) ?? text(resident.businessName) ?? 'Terros Lead').split(/\s+/)
  return words.length > 1 ? [words.slice(0, -1).join(' '), words.at(-1)!] : [words[0]!, words[0]!]
}

// Real Green stores phone numbers as 10 digits, so a US number in E.164 loses its country code.
function phoneDigits(phone: unknown): string | undefined {
  const digits = typeof phone === 'string' ? phone.replace(/\D/g, '') : ''
  if (digits.length === 11 && digits.startsWith('1')) return digits.slice(1)
  return digits || undefined
}

/**
 * Sends one request and returns the parsed body. A rate limit or server error throws a plain Error so Connect retries
 * it; any other refusal needs the install or the data fixed. The apiKey header is never logged.
 */
async function realGreenRequest(
  apiKey: string,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown
): Promise<unknown> {
  const endpoint = `Real Green ${method} ${path.startsWith('/Employee/Email/') ? '/Employee/Email' : path}`
  let response: Response
  try {
    response = await fetch(`${REAL_GREEN_API}${path}`, {
      method,
      headers: { apiKey, Accept: 'application/json', 'Content-Type': 'application/json' },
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
  // The lead form answers a refused lead with 400 and the same body as a success, which the caller reads.
  if (path === '/LeadForm/Submit' && isRecord(parsed) && parsed.success === false) return parsed

  const reason = isRecord(parsed) ? (text(parsed.message) ?? text(parsed.summary))?.slice(0, 300) : undefined
  const message = `${endpoint} failed with ${response.status}${reason ? `: ${reason}` : ''}`
  const Failure = response.status === 429 || response.status >= 500 ? Error : IntegrationError
  throw Object.assign(new Failure(message), { status: response.status })
}

/** The HTTP status of a Real Green response error; a network failure, with no response, has none. */
function statusOf(error: unknown): number {
  return isRecord(error) && typeof error.status === 'number' ? error.status : Number.POSITIVE_INFINITY
}

function splitList(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean)
}

function integer(value: unknown): number | undefined {
  const parsed = typeof value === 'string' && value.trim() ? Number(value) : value
  return typeof parsed === 'number' && Number.isInteger(parsed) ? parsed : undefined
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
