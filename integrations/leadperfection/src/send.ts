import { randomUUID } from 'node:crypto'
import {
  type AccountData,
  type AccountWebhook,
  type AccountWebhookData,
  type CalendarEventDataWithDetails,
  type CustomFieldId,
  IntegrationError,
  PermanentError,
  type TerrosClient,
  type TinyUser,
  wrapConnectHandler,
} from '@terros-inc/sdk'
import { DateTime } from 'luxon'
import {
  LeadAddUncertainError,
  type LeadAddRequest,
  LeadPerfectionClient,
  lookup,
  readSecrets,
} from './leadperfection.ts'

export const LEADPERFECTION_SOURCE = 'LeadPerfection'

export type SendConfig = {
  sendStageIds?: string
  srs_id?: string
  sender?: string
  productID?: string
  productCustomFieldId?: string
  productCodes?: Record<string, string>
  brn_id?: string
  timeZone?: string
}

export const handler = wrapConnectHandler<AccountWebhook, void, SendConfig>(async (input, client) => {
  const payload = input.context.payload
  if (payload.action === 'remove') {
    console.log('Skipping LeadPerfection send for Account remove')
    return
  }
  const leadPerfection = new LeadPerfectionClient(readSecrets(input.context.config.secrets))
  await sendAccount(payload.data, input.context.config.scriptConfig, leadPerfection, client)
})

// Sends an account to LeadPerfection once, when it is in one of the configured stages, and saves the returned
// inbound lead ID as its externalLeadId. An account with an externalLeadId, or one that came from LeadPerfection,
// is never sent again. LeadPerfection does not dedupe leads, so before LeadAdd the account is claimed with a pending
// externalLeadId that only one delivery can set, and a LeadAdd that may have added the lead is never retried.
export async function sendAccount(
  account: AccountWebhookData,
  config: SendConfig,
  leadPerfection: Pick<LeadPerfectionClient, 'leadAdd'>,
  terros: Pick<TerrosClient, 'account' | 'calendar' | 'company'>
): Promise<void> {
  const stageIds = splitList(config.sendStageIds)
  if (stageIds.length === 0) throw new IntegrationError('sendStageIds is required: the Terros stage IDs that send')
  const srsId = Number(config.srs_id)
  if (!Number.isInteger(srsId) || srsId <= 0) {
    throw new IntegrationError('srs_id is required: the numeric LeadPerfection source sub ID for these leads')
  }

  const stageId = account.workflowState?.stageId
  if (!stageId || !stageIds.includes(stageId)) {
    console.log(`Skipping account ${account.id}: stage ${stageId} is not a send stage`)
    return
  }
  if (account.externalLeadId) {
    console.log(`Skipping account ${account.id}: already sent as LeadPerfection lead ${account.externalLeadId}`)
    return
  }

  // The webhook can be older than the account: a parallel delivery may have linked it since.
  const { account: stored } = await terros.account.get({ accountId: account.id })
  if (stored.externalLeadId) {
    console.log(`Skipping account ${account.id}: already sent as LeadPerfection lead ${stored.externalLeadId}`)
    return
  }
  if (stored.accountSource === LEADPERFECTION_SOURCE) {
    console.log(`Skipping account ${account.id}: it came from LeadPerfection`)
    return
  }

  const details = toLeadAdd(account, stored, config, srsId)
  if (!details) {
    console.log(`Skipping account ${account.id}: the resident needs a first and last name for LeadPerfection`)
    return
  }
  const appointment = await findAppointment(terros, account.id, stored.appointmentDate)
  const lead = {
    ...details,
    ...toAppointment(appointment.date, text(config.timeZone) ?? account.owner?.timeZone),
    pro_id: toProId(appointment.booker, account.owner),
  }

  const claim = `${PENDING_PREFIX}${new Date().toISOString()}/${randomUUID().slice(0, 8)}`
  if (!(await claimAccount(terros, account.id, claim))) {
    console.log(`Skipping account ${account.id}: another delivery claimed it first`)
    return
  }

  let leadId: number
  try {
    leadId = await addLead(leadPerfection, lead)
  } catch (error) {
    if (error instanceof LeadAddUncertainError) {
      throw new PermanentError(
        `LeadPerfection may have added account ${account.id} as a lead (${error.message}), so it is not sent again ` +
          `and its externalLeadId stays ${claim}. Look for lognumber ${account.id} in LeadPerfection: set the ` +
          'account externalLeadId to that lead ID, or clear it to send the account again.',
        { cause: error }
      )
    }
    // Nothing was added, but clearing the claim is itself an account change, which Connect sends back to Send: a
    // refusal that keeps happening, such as a wrong srs_id, would then call LeadAdd on every echo without end.
    const reason = error instanceof Error ? error.message : String(error)
    const failed = `${FAILED_PREFIX}${new Date().toISOString()}:${reason.slice(0, 200)}`
    await updateAfterClaim(
      terros,
      account.id,
      failed,
      `LeadPerfection did not add account ${account.id} (${reason}), but replacing its pending externalLeadId ` +
        `${claim} failed. Fix the cause, then clear it by hand to send the account again.`
    )
    const Failure = error instanceof IntegrationError ? IntegrationError : PermanentError
    throw new Failure(
      `LeadPerfection did not add account ${account.id}: ${reason}. Its externalLeadId is now ${failed}: fix the ` +
        'cause, then clear it to send the account again.',
      { cause: error }
    )
  }
  console.log(`Sent account ${account.id} to LeadPerfection as inbound lead ${leadId}`)
  await updateAfterClaim(
    terros,
    account.id,
    String(leadId),
    `LeadPerfection lead ${leadId} was created for account ${account.id}, but saving it as the account ` +
      `externalLeadId failed. Replace ${claim} with ${leadId} by hand.`
  )
}

// Clients save a calendar booking and the stage change in separate requests, so the booking can land just after the
// delivery. One look again, before the claim, sends it without risking a second LeadAdd and leaves LeadAdd room in the
// script's minute.
const APPOINTMENT_RETRY_MS = 8_000
const HOUR_MS = 60 * 60 * 1000
const APPOINTMENT_WINDOW_MS = 60 * 24 * HOUR_MS

type Appointment = { date?: number; booker?: Pick<TinyUser, 'clientUserId'> }

async function findAppointment(
  terros: Pick<TerrosClient, 'account' | 'calendar' | 'company'>,
  accountId: AccountWebhookData['id'],
  appointmentDate: number | undefined
): Promise<Appointment> {
  const found = await findConsultation(terros, accountId)
  if (found) return { date: found.eventDate, booker: found.owner }
  if (appointmentDate) return { date: appointmentDate }
  console.log(`Account ${accountId} has no appointment yet: looking again in ${APPOINTMENT_RETRY_MS / 1000} seconds`)
  await new Promise((resolve) => setTimeout(resolve, APPOINTMENT_RETRY_MS))
  const { account: stored } = await terros.account.get({ accountId })
  const later = await findConsultation(terros, accountId)
  return later ? { date: later.eventDate, booker: later.owner } : { date: stored.appointmentDate }
}

// Booking on the Terros calendar saves a Consultation event and leaves the account's appointmentDate empty, so the
// account's next Consultation is its appointment. The list has no account filter, and without a companyId it holds
// only the caller's own events. A lookup that fails, such as on an install without event:read, must not stop the send.
// The event's owner is the user who booked it, listed with their external user ID.
async function findConsultation(
  terros: Pick<TerrosClient, 'calendar' | 'company'>,
  accountId: AccountWebhookData['id']
): Promise<CalendarEventDataWithDetails | undefined> {
  const now = Date.now()
  const from = now - HOUR_MS
  try {
    const { company } = await terros.company.get({})
    const { events } = await terros.calendar.event.list({
      companyId: company.companyId,
      startTime: from,
      endTime: now + APPOINTMENT_WINDOW_MS,
      eventType: 'Consultation',
    })
    return events
      .filter((event) => event.accountId === accountId && event.eventType === 'Consultation' && event.eventDate >= from)
      .sort((a, b) => a.eventDate - b.eventDate)[0]
  } catch (error) {
    console.log(
      `Could not read account ${accountId}'s calendar events, so Send falls back to its appointmentDate: ` +
        (error instanceof Error ? error.message : String(error))
    )
    return undefined
  }
}

// Marks an account a delivery has claimed but not yet sent. Every other delivery sees an externalLeadId and skips it.
const PENDING_PREFIX = 'pending:'
// Marks an account LeadPerfection did not add, which waits for a person to fix the cause and clear it.
const FAILED_PREFIX = 'failed:'
const LEAD_ADD_ATTEMPTS = 3

// A rate limit or a failure before the request went out added nothing, and this delivery holds the claim, so it
// retries here: the queue cannot, since a redelivery would see the claim and skip the account.
async function addLead(leadPerfection: Pick<LeadPerfectionClient, 'leadAdd'>, lead: LeadAddRequest): Promise<number> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await leadPerfection.leadAdd(lead)
    } catch (error) {
      const final = error instanceof PermanentError || error instanceof LeadAddUncertainError
      if (final || attempt === LEAD_ADD_ATTEMPTS) throw error
      await new Promise((resolve) => setTimeout(resolve, attempt * 10_000))
    }
  }
}

// Returns whether this delivery holds the claim. A claim write that failed in transit may still have been saved, and
// a redelivery would then skip the account for good, so the stored account decides. The claim is unique per delivery
// for that comparison.
async function claimAccount(
  terros: Pick<TerrosClient, 'account'>,
  accountId: AccountWebhookData['id'],
  claim: string
): Promise<boolean> {
  try {
    await terros.account.update({ account: { accountId, externalLeadId: claim }, onlyIfNoExternalLeadId: true })
    return true
  } catch (error) {
    if (isConflict(error)) {
      // The save only checks that the attribute exists, so a stored empty value would block every claim for good.
      const { account } = await terros.account.get({ accountId })
      if (account.externalLeadId) return false
      throw new PermanentError(
        `Account ${accountId} has an empty externalLeadId that keeps Send from claiming it, so it is never sent. ` +
          'Clear it (send null to /account/update) to send the account.'
      )
    }
    const { account } = await terros.account.get({ accountId }).catch(() => {
      throw error
    })
    if (account.externalLeadId === claim) return true
    if (account.externalLeadId) return false
    throw error
  }
}

function isConflict(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'Conflict'
}

// A redelivery would see the claim and skip the account for good, so a failed write is retried here and then
// reported as permanent for someone to fix by hand.
async function updateAfterClaim(
  terros: Pick<TerrosClient, 'account'>,
  accountId: AccountWebhookData['id'],
  externalLeadId: string | null,
  failure: string
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await terros.account.update({ account: { accountId, externalLeadId } })
      return
    } catch (cause) {
      if (attempt === 3) throw new PermanentError(failure, { cause })
      await new Promise((resolve) => setTimeout(resolve, attempt * 1000))
    }
  }
}

export function toLeadAdd(
  account: AccountWebhookData,
  stored: Pick<AccountData, 'customFields'>,
  config: SendConfig,
  srsId: number
): LeadAddRequest | undefined {
  const resident = account.resident ?? {}
  const firstname = text(resident.firstName)
  const lastname = text(resident.lastName)
  if (!firstname || !lastname) return undefined

  const address = account.address
  return {
    firstname,
    lastname,
    address1: address?.line1 ? toPascalCase(address.line1).slice(0, 40) : undefined,
    city: address?.locality ? toPascalCase(address.locality) : undefined,
    state: toState(address?.countrySubd),
    zip: toZip(address?.postal1),
    phone: text(resident.phone),
    email: text(resident.email),
    user1: account.owner?.email,
    user2: account.closer?.email,
    notes: account.note,
    lognumber: account.id,
    sender: text(config.sender),
    srs_id: srsId,
    productID: toProductId(account, stored, config),
    brn_id: text(config.brn_id),
  }
}

// The account's product custom field value, mapped to a LeadPerfection product code, wins over the install's single
// productID. The stored account is read first because the webhook can be older than it.
function toProductId(
  account: AccountWebhookData,
  stored: Pick<AccountData, 'customFields'>,
  config: SendConfig
): string | undefined {
  const fieldId = text(config.productCustomFieldId) as CustomFieldId | undefined
  const value = fieldId ? (stored.customFields?.[fieldId] ?? account.customFieldMap?.[fieldId]) : undefined
  const mapped =
    typeof value === 'string' || typeof value === 'number' ? lookup(config.productCodes, String(value)) : undefined
  return mapped ?? text(config.productID)
}

export function toPascalCase(value: string): string {
  return value.toLowerCase().replace(/\b([a-z])/g, (_, char: string) => char.toUpperCase())
}

// LeadPerfection takes a two-letter state or province; cutting a longer name would send a wrong one.
function toState(value: string | undefined): string | undefined {
  const state = value?.trim().toUpperCase()
  return state && /^[A-Z]{2}$/.test(state) ? state : undefined
}

// Five characters for a US ZIP (so ZIP+4 loses its suffix), up to seven for a Canadian postal code.
export function toZip(value: string | undefined): string | undefined {
  const zip = value?.trim()
  if (!zip) return undefined
  return /^\d{5}/.test(zip) ? zip.slice(0, 5) : zip.toUpperCase().slice(0, 7)
}

// pro_id is the LeadPerfection employee ID of the lead's promoter: the user who booked the appointment, else the
// account owner. Customers set it as the user's Terros external user ID, and one that is not a number is not an ID.
function toProId(...users: (Pick<TinyUser, 'clientUserId'> | undefined)[]): number | undefined {
  const id = users.map((user) => user?.clientUserId?.trim()).find((value) => value && /^\d+$/.test(value))
  return id ? Number(id) : undefined
}

// LeadPerfection wants both appointment fields or neither, as local wall-clock time.
function toAppointment(
  appointmentDate: number | undefined,
  zone: string | undefined
): Pick<LeadAddRequest, 'apptdate' | 'appttime'> {
  if (!appointmentDate) return {}
  const date = zone ? DateTime.fromMillis(appointmentDate, { zone }) : undefined
  if (!date?.isValid) {
    console.log('Sending no appointment: set timeZone, or give the owner a time zone, to send its local time')
    return {}
  }
  return { apptdate: date.toFormat('MM/dd/yyyy'), appttime: date.toFormat('hh:mma') }
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

export function splitList(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}
