import { randomUUID } from 'node:crypto'
import {
  type AccountWebhook,
  type AccountWebhookData,
  type CalendarEventDataWithDetails,
  IntegrationError,
  PermanentError,
  type TerrosClient,
  wrapConnectHandler,
} from '@terros-inc/sdk'
import { DateTime } from 'luxon'
import { FIELDROUTES_ZONE, FieldRoutesClient, readSecrets, RequestRefused, toPacificDate } from './fieldroutes.ts'

export const FIELDROUTES_SOURCE = 'FieldRoutes'

export type SendConfig = {
  sendStageIds?: string
  serviceTypeId?: string | number
  routeIds?: string
  dryRun?: boolean | string
}

type FieldRoutes = Pick<
  FieldRoutesClient,
  'searchCustomerByLink' | 'createCustomer' | 'searchBookedAppointments' | 'searchSpots' | 'createAppointment'
>
type Terros = Pick<TerrosClient, 'account' | 'calendar' | 'company'>

export const handler = wrapConnectHandler<AccountWebhook, void, SendConfig>(async (input, client) => {
  const payload = input.context.payload
  if (payload.action === 'remove') {
    console.log('Skipping FieldRoutes send for Account remove')
    return
  }
  const fieldRoutes = new FieldRoutesClient(readSecrets(input.context.config.secrets))
  await sendAccount(payload.data, input.context.config.scriptConfig, fieldRoutes, client)
})

// Marks an account a delivery has claimed but not yet linked. Every other delivery sees an externalLeadId and skips it.
const PENDING_PREFIX = 'pending:'
// Marks an account FieldRoutes refused, which waits for a person to fix the cause and clear it.
const FAILED_PREFIX = 'failed:'
// Spots the Send tries for one appointment before it gives up until the next delivery.
const SPOT_TRIES = 5
const APPOINTMENT_WINDOW_MS = 60 * 24 * 60 * 60 * 1000

// Sends an account to FieldRoutes when it is in one of the configured stages: first as a customer, once, whose ID is
// saved as the account's externalLeadId, then as one appointment of the configured service type once the account has
// an appointment date.
//
// FieldRoutes has no idempotency key, and a booking and the stage change reach Send in separate deliveries, so before
// the customer is created the account is claimed with a pending externalLeadId that only one delivery can set. The
// account ID is also the customer's customerLink, so once a person clears a pending marker that a dead delivery left,
// the customer it created is found again instead of created twice.
export async function sendAccount(
  account: AccountWebhookData,
  config: SendConfig,
  fieldRoutes: FieldRoutes,
  terros: Terros
): Promise<void> {
  const stageIds = splitList(config.sendStageIds)
  if (stageIds.length === 0) throw new IntegrationError('sendStageIds is required: the Terros stage IDs that send')
  const serviceTypeId = Number(config.serviceTypeId)
  if (!Number.isInteger(serviceTypeId) || serviceTypeId <= 0) {
    throw new IntegrationError('serviceTypeId is required: the numeric FieldRoutes service type of the appointment')
  }
  const routeIds = splitList(config.routeIds).map(Number)
  if (routeIds.some((id) => !Number.isInteger(id) || id <= 0)) {
    throw new IntegrationError('routeIds must be comma-separated numeric FieldRoutes route IDs')
  }
  const dryRun = config.dryRun === true || config.dryRun === 'true'

  const stageId = account.workflowState?.stageId
  if (!stageId || !stageIds.includes(stageId)) {
    console.log(`Skipping account ${account.id}: stage ${stageId} is not a send stage`)
    return
  }

  // The webhook can be older than the account: a parallel delivery may have linked it since.
  const { account: stored } = await terros.account.get({ accountId: account.id })
  if (stored.accountSource === FIELDROUTES_SOURCE) {
    console.log(`Skipping account ${account.id}: it came from FieldRoutes`)
    return
  }
  const linked = stored.externalLeadId
  // A pending or failed marker, or an ID another system saved, is not a customer ID to book an appointment for.
  if (linked && !/^\d+$/.test(linked)) {
    console.log(`Skipping account ${account.id}: its externalLeadId ${linked} is not a FieldRoutes customer ID`)
    return
  }

  const customerId = linked || (await linkCustomer(account, fieldRoutes, terros, dryRun))
  if (!customerId) return

  const appointmentDate = await findAppointmentDate(terros, account.id, stored.appointmentDate)
  if (!appointmentDate) {
    console.log(
      `Account ${account.id} has no appointment date yet, so FieldRoutes customer ${customerId} gets no appointment`
    )
    return
  }
  await sendAppointment(account, customerId, appointmentDate, { serviceTypeId, routeIds, dryRun }, fieldRoutes)
}

async function linkCustomer(
  account: AccountWebhookData,
  fieldRoutes: FieldRoutes,
  terros: Pick<TerrosClient, 'account'>,
  dryRun: boolean
): Promise<string | undefined> {
  const customer = toCustomer(account)
  if (!customer) {
    console.log(`Skipping account ${account.id}: the resident needs a first and last name, or a business name`)
    return undefined
  }
  // Read before the claim: a failure here has changed nothing, so the delivery can simply be retried.
  const existing = await fieldRoutes.searchCustomerByLink(account.id)
  if (dryRun) {
    console.log(
      existing
        ? `Dry run: account ${account.id} is already FieldRoutes customer ${existing}`
        : `Dry run: would create a FieldRoutes customer for account ${account.id} with ${Object.keys(customer).join(', ')}`
    )
    return undefined
  }

  const claim = `${PENDING_PREFIX}${new Date().toISOString()}/${randomUUID().slice(0, 8)}`
  if (!(await claimAccount(terros, account.id, claim))) {
    console.log(`Skipping account ${account.id}: another delivery claimed it first`)
    return undefined
  }

  let customerId: string
  try {
    customerId = existing ?? (await fieldRoutes.createCustomer(customer))
  } catch (error) {
    // A refused create added nothing. Clearing the claim is itself an account change that Connect sends back to Send,
    // so a refusal that keeps happening would call FieldRoutes on every echo: the account is marked failed instead.
    if (error instanceof RequestRefused || error instanceof IntegrationError) {
      const failed = `${FAILED_PREFIX}${new Date().toISOString()}:${error.message.slice(0, 200)}`
      await updateAfterClaim(
        terros,
        account.id,
        failed,
        `FieldRoutes refused account ${account.id} (${error.message}), but replacing its pending externalLeadId ` +
          `${claim} failed. Fix the cause, then clear it by hand to send the account again.`
      )
      const Failure = error instanceof IntegrationError ? IntegrationError : PermanentError
      throw new Failure(
        `FieldRoutes refused account ${account.id}: ${error.message}. Its externalLeadId is now ${failed}: fix the ` +
          'cause, then clear it to send the account again.',
        { cause: error }
      )
    }
    // The request may have created the customer before it failed. The claim stays so no second one is created.
    throw new PermanentError(
      `FieldRoutes may have created a customer for account ${account.id} (${error instanceof Error ? error.message : String(error)}), ` +
        `so it is not sent again and its externalLeadId stays ${claim}. Look for customerLink ${account.id} in ` +
        'FieldRoutes: set the account externalLeadId to that customer ID, or clear it to send the account again.',
      { cause: error }
    )
  }
  console.log(`Account ${account.id} is FieldRoutes customer ${customerId}`)
  await updateAfterClaim(
    terros,
    account.id,
    customerId,
    `FieldRoutes customer ${customerId} exists for account ${account.id}, but saving it as the account ` +
      `externalLeadId failed. Replace ${claim} with ${customerId} by hand.`
  )
  return customerId
}

// A pending or completed appointment of the service type means Send already made it, or the office did.
async function sendAppointment(
  account: AccountWebhookData,
  customerId: string,
  appointmentDate: number,
  options: { serviceTypeId: number; routeIds: number[]; dryRun: boolean },
  fieldRoutes: FieldRoutes
): Promise<void> {
  const existing = await fieldRoutes.searchBookedAppointments(customerId, options.serviceTypeId)
  if (existing.length > 0) {
    console.log(`Customer ${customerId} already has appointment ${existing[0]}; account ${account.id} is done`)
    return
  }

  const date = toPacificDate(appointmentDate)
  const spots = (await fieldRoutes.searchSpots(date, options.routeIds)).slice(0, SPOT_TRIES)
  if (spots.length === 0) {
    throw new Error(`FieldRoutes has no spot open to the API on ${date} for account ${account.id}`)
  }
  const notes = `Terros appointment ${toLocalText(appointmentDate, account.owner?.timeZone)} for account ${account.id}`
  if (options.dryRun) {
    console.log(
      `Dry run: would create a type ${options.serviceTypeId} appointment for customer ${customerId} on ${date}`
    )
    return
  }

  // A spot already taken by another appointment is refused, which only means the next spot is tried.
  let lastRefusal: unknown
  for (const spotId of spots) {
    try {
      const appointmentId = await fieldRoutes.createAppointment({
        customerID: Number(customerId),
        type: options.serviceTypeId,
        spotID: Number(spotId),
        rejectOccupiedSpots: 1,
        notes,
      })
      console.log(`Created FieldRoutes appointment ${appointmentId} for customer ${customerId} on spot ${spotId}`)
      return
    } catch (error) {
      if (!(error instanceof RequestRefused) || !/spot|occupied/i.test(error.message)) throw error
      lastRefusal = error
    }
  }
  throw new Error(
    `FieldRoutes refused the first ${spots.length} spots on ${date} for account ${account.id}: ` +
      (lastRefusal instanceof Error ? lastRefusal.message : String(lastRefusal))
  )
}

// Booking on the Terros calendar saves a Consultation event and leaves the account's appointmentDate empty, so the
// account's next Consultation is its appointment. The list has no account filter, and without a companyId it holds
// only the caller's own events. A lookup that fails, such as on an install without event:read, must not stop the send.
async function findAppointmentDate(
  terros: Pick<TerrosClient, 'calendar' | 'company'>,
  accountId: AccountWebhookData['id'],
  appointmentDate: number | undefined
): Promise<number | undefined> {
  const now = Date.now()
  const from = now - 60 * 60 * 1000
  try {
    const { company } = await terros.company.get({})
    const { events } = await terros.calendar.event.list({
      companyId: company.companyId,
      startTime: from,
      endTime: now + APPOINTMENT_WINDOW_MS,
      eventType: 'Consultation',
    })
    const next = events
      .filter(
        (event: CalendarEventDataWithDetails) =>
          event.accountId === accountId && event.eventType === 'Consultation' && event.eventDate >= from
      )
      .sort((a, b) => a.eventDate - b.eventDate)[0]
    if (next) return next.eventDate
  } catch (error) {
    console.log(
      `Could not read account ${accountId}'s calendar events, so Send falls back to its appointmentDate: ` +
        (error instanceof Error ? error.message : String(error))
    )
  }
  return appointmentDate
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
  externalLeadId: string,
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

export function toCustomer(account: AccountWebhookData): Record<string, string | number> | undefined {
  const resident = account.resident ?? {}
  const fname = text(resident.firstName)
  const lname = text(resident.lastName)
  const companyName = text(resident.businessName)
  if (!companyName && (!fname || !lname)) return undefined

  const address = account.address
  return defined({
    fname,
    lname,
    companyName,
    commercialAccount: companyName ? 1 : undefined,
    address: text(address?.line1),
    city: text(address?.locality),
    state: toState(address?.countrySubd),
    zip: toZip(address?.postal1),
    lat: address?.latlng?.latitude,
    lng: address?.latlng?.longitude,
    phone1: toPhone(resident.phone),
    email: text(resident.email),
    notes: text(account.note),
    status: 1,
    // The account ID travels with the customer, so a customer whose ID never reached the account is found again.
    customerLink: account.id,
  })
}

// FieldRoutes filters and stores a phone as ten digits.
function toPhone(value: unknown): string | undefined {
  const digits = typeof value === 'string' ? value.replace(/\D/g, '') : ''
  return digits.length >= 10 ? digits.slice(-10) : undefined
}

function toState(value: string | undefined): string | undefined {
  const state = value?.trim().toUpperCase()
  return state && /^[A-Z]{2}$/.test(state) ? state : undefined
}

function toZip(value: string | undefined): string | undefined {
  const zip = value?.trim()
  return zip ? zip.slice(0, 5) : undefined
}

function toLocalText(millis: number, zone: string | undefined): string {
  const date = DateTime.fromMillis(millis, { zone: zone || FIELDROUTES_ZONE })
  const local = date.isValid ? date : DateTime.fromMillis(millis, { zone: FIELDROUTES_ZONE })
  return `${local.toFormat("ccc LLL d yyyy 'at' h:mm a")} ${local.zoneName}`
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function defined<T extends Record<string, unknown>>(values: T): Record<string, string | number> {
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)) as Record<
    string,
    string | number
  >
}

export function splitList(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}
