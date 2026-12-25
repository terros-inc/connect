import {
  type AccountData,
  type AccountWebhook,
  type CustomFieldId,
  IntegrationError,
  type TerrosClient,
  type TinyResidentData,
  wrapConnectHandler,
} from '@terros-inc/sdk'

export type ScriptConfig = {
  slug: string
  orderLinkFieldId: string
  accountType?: string
  language?: string
  productTypes?: string
  products?: string
  dryRun?: boolean | string
}

export const handler = wrapConnectHandler<AccountWebhook, void, ScriptConfig>((input, client) =>
  syncOrderLink(input.context.payload, input.context.config.scriptConfig, client)
)

export async function syncOrderLink(
  payload: AccountWebhook,
  config: ScriptConfig,
  client: Pick<TerrosClient, 'account'>
): Promise<void> {
  if (payload.action === 'remove') return
  const slug = text(config.slug)
  if (!slug || !/^[A-Za-z0-9_-]+$/.test(slug)) {
    throw new IntegrationError('Gaiia slug is required and must be the short name after app.gaiia.com/')
  }
  const fieldId = text(config.orderLinkFieldId)
  if (!fieldId?.startsWith('CF.')) {
    throw new IntegrationError('orderLinkFieldId must be a Terros account custom field ID (CF.*)')
  }

  // The webhook carries no homeowner and may be older than the stored link, so build from the stored account.
  const accountId = payload.data.id
  const { account } = await client.account.get({ accountId, consistentRead: true })
  const raw = account.customFields?.[fieldId as CustomFieldId]
  const stored = text(raw)
  // Only an empty field or a create link is replaced: once Gaiia has an order, the field holds its resume link, and a
  // fresh create link would start a second order.
  if (stored && !isCreateLink(stored)) {
    console.log(`Account ${accountId} already has a Gaiia order link that is not a create link; keeping it`)
    return
  }

  const link = buildOrderLink(slug, account, config)
  // Our own write triggers another update, which must end here.
  if (link === stored) return
  if (isOn(config.dryRun)) {
    console.log(`Dry run: would set the Gaiia order link on account ${accountId} to ${link}`)
    return
  }
  try {
    // Conditional on the value read above: the webhook may store a resume link in between, and it must win.
    await client.account.update({
      account: { accountId, customFieldsPatch: { [fieldId as CustomFieldId]: link } },
      onlyIfCustomField: {
        fieldId: fieldId as CustomFieldId,
        ...(raw === undefined || raw === null || raw === '' ? {} : { value: raw }),
      },
    })
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'Conflict')) throw error
    console.log(`The Gaiia order link on account ${accountId} changed while this ran; keeping the new value`)
    return
  }
  console.log(`Set the Gaiia order link on account ${accountId}`)
}

export function isCreateLink(value: string): boolean {
  return /^https:\/\/app\.gaiia\.com\/[^/]+\/orders\/active\/create(\?|$)/.test(value)
}

type LinkAccount = Pick<AccountData, 'accountId' | 'resident' | 'homeowner' | 'location'>
type LinkDefaults = Pick<ScriptConfig, 'accountType' | 'language' | 'productTypes' | 'products'>

// Gaiia skips a value it cannot use, so anything missing is left out rather than failing the run. Payment details,
// government IDs and dates of birth must never be added: Gaiia logs link parameters.
export function buildOrderLink(slug: string, account: LinkAccount, defaults: LinkDefaults): string {
  const contact = pickContact(account.resident, account.homeowner)
  const params: [string, string | undefined][] = [
    ['email', text(contact.email)],
    ['first-name', text(contact.firstName)],
    ['last-name', text(contact.lastName)],
    ['mobile-phone', toPhone(text(contact.phone))],
    ['address', toAddress(account.location)],
    ['metadata', JSON.stringify({ terros_account_id: account.accountId })],
    ['account-type', text(defaults.accountType)],
    ['language', text(defaults.language)],
    ['product-types', text(defaults.productTypes)],
    ['products', text(defaults.products)],
  ]
  // encodeURIComponent, unlike URLSearchParams, sends a space as %20 and + as %2B, as Gaiia expects.
  const query = params
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .map(([name, value]) => `${name}=${encodeURIComponent(value)}`)
    .join('&')
  return `https://app.gaiia.com/${encodeURIComponent(slug)}/orders/active/create?${query}`
}

// Falls back as a whole person, so a resident's name is never sent with the homeowner's email.
function pickContact(resident?: TinyResidentData, homeowner?: TinyResidentData): TinyResidentData {
  const hasContact = (person?: TinyResidentData): boolean =>
    Boolean(person && ['email', 'firstName', 'lastName', 'phone'].some((key) => text(person[key])))
  if (hasContact(resident)) return resident!
  return hasContact(homeowner) ? homeowner! : {}
}

function toPhone(phone: string | undefined): string | undefined {
  if (!phone) return
  const digits = phone.replace(/\D/g, '')
  if (phone.startsWith('+')) return `+${digits}`
  if (digits.length === 10) return `+1${digits}`
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`
  return phone
}

function toAddress(location: AccountData['location']): string | undefined {
  if (!location) return
  const line1 = text(location.line1)
  const street = line1?.match(/^(\d+)\s+(.+)$/)
  const latitude = location.latlng?.latitude
  const longitude = location.latlng?.longitude
  const hasPoint = Number.isFinite(latitude) && Number.isFinite(longitude) && !(latitude === 0 && longitude === 0)
  const address = {
    premise: street?.[1],
    thoroughfare: street ? street[2] : line1,
    line2: text(location.line2) ?? text(location.unitNbr),
    locality: text(location.locality),
    region: text(location.countrySubd),
    postalCode: text(location.postal1),
    latitude: hasPoint ? latitude : undefined,
    longitude: hasPoint ? longitude : undefined,
  }
  const present = Object.entries(address).filter(([, value]) => value !== undefined)
  return present.length ? JSON.stringify(Object.fromEntries(present)) : undefined
}

export function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

export function isOn(value: boolean | string | undefined): boolean {
  return value === true || value === 'true'
}
