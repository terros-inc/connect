import {
  type AccountData,
  type AccountId,
  type CustomFieldId,
  IntegrationError,
  type TerrosClient,
  wrapConnectHandler,
} from '@terros-inc/sdk'
import { isCreateLink, isOn, text } from './outgoing.ts'

export type WebhookConfig = {
  slug: string
  orderLinkFieldId: string
  orderIdFieldId: string
  gaiiaAccountIdFieldId: string
  accountLinkFieldId: string
  statusFieldId: string
  stageMappings?: Record<string, string>
  dryRun?: boolean | string
}

// Gaiia's webhook envelope; the order or account the event is about is objectId.
export type GaiiaEvent = {
  id?: string
  eventName?: string
  objectId?: string
  createdAt?: string
  payload?: { newStatus?: unknown; orderId?: string }
}

export type GaiiaOrder = {
  id: string
  status?: string
  resumeUrl?: string
  terrosAccountId?: string
  account?: { id: string; readableId?: number | string }
}

export type GaiiaReader = {
  order(id: string): Promise<GaiiaOrder | undefined>
  accountStatus(id: string): Promise<string | undefined>
}

type Terros = Pick<TerrosClient, 'account'>

export const handler = wrapConnectHandler<GaiiaEvent, void, WebhookConfig>(async (input, client) => {
  const apiKey = text(input.context.config.secrets?.apiKey)
  if (!apiKey) throw new IntegrationError('Gaiia apiKey install secret is required to read orders')
  await receiveEvent(input.context.payload, input.context.config.scriptConfig, gaiiaApi(apiKey), client)
})

// Terros has already verified X-Gaiia-Webhook-Signature (incomingAuth), so the body is Gaiia's. Its order metadata is
// still typed in by an agent: it only picks which account in this company to update, and grants nothing.
export async function receiveEvent(
  event: GaiiaEvent,
  config: WebhookConfig,
  gaiia: GaiiaReader,
  terros: Terros
): Promise<void> {
  const fields = checkConfig(config)
  const objectId = text(event.objectId) ?? text(event.payload?.orderId)
  console.log(`Gaiia event ${event.eventName} ${event.id ?? ''} for ${objectId ?? '(no object)'}`)
  if (!objectId) return

  switch (event.eventName) {
    case 'order.created':
    case 'order.abandoned':
      return syncOrder(event.eventName, objectId, config, fields, gaiia, terros)
    case 'order.status_updated':
      if (event.payload?.newStatus !== 'INITIALIZED')
        return console.log(`Ignoring order status ${event.payload?.newStatus}`)
      return syncOrder('INITIALIZED', objectId, config, fields, gaiia, terros)
    case 'account.status_updated':
      return syncAccountStatus(objectId, config, fields, gaiia, terros)
    default:
      console.log(`Ignoring Gaiia event ${event.eventName}`)
  }
}

type Fields = Record<'link' | 'orderId' | 'gaiiaAccountId' | 'accountLink' | 'status', CustomFieldId>

function checkConfig(config: WebhookConfig): Fields {
  const slug = text(config.slug)
  if (!slug || !/^[A-Za-z0-9_-]+$/.test(slug)) {
    throw new IntegrationError('Gaiia slug is required and must be the short name after app.gaiia.com/')
  }
  const field = (name: keyof WebhookConfig): CustomFieldId => {
    const id = text(config[name])
    if (!id?.startsWith('CF.')) throw new IntegrationError(`${name} must be a Terros account custom field ID (CF.*)`)
    return id as CustomFieldId
  }
  return {
    link: field('orderLinkFieldId'),
    orderId: field('orderIdFieldId'),
    gaiiaAccountId: field('gaiiaAccountIdFieldId'),
    accountLink: field('accountLinkFieldId'),
    status: field('statusFieldId'),
  }
}

type OrderEvent = 'order.created' | 'order.abandoned' | 'INITIALIZED'

async function syncOrder(
  kind: OrderEvent,
  orderId: string,
  config: WebhookConfig,
  fields: Fields,
  gaiia: GaiiaReader,
  terros: Terros
): Promise<void> {
  // The webhook carries no order metadata, so the order is read back for the Terros account ID.
  const order = await gaiia.order(orderId)
  if (!order) return console.log(`Skipping: Gaiia order ${orderId} was not found`)
  if (!order.terrosAccountId?.startsWith('Account.')) {
    return console.log(`Skipping: Gaiia order ${orderId} has no terros_account_id in its metadata`)
  }
  const account = await getAccount(terros, order.terrosAccountId as AccountId)
  if (!account) return console.log(`Skipping: no Terros account matches Gaiia order ${orderId}`)

  const stored = (field: CustomFieldId): string | undefined => text(account.customFields?.[field])
  const storedOrderId = stored(fields.orderId)
  // The first order stored wins: a retried or late event for another order (the accepted double-click window) must
  // not swap the agent's link to a different order.
  if (storedOrderId && storedOrderId !== order.id) {
    return console.log(
      `Skipping: account ${account.accountId} already holds Gaiia order ${storedOrderId}, not ${order.id}`
    )
  }
  const resumeUrl =
    text(order.resumeUrl) ?? `https://app.gaiia.com/${config.slug.trim()}/orders/active/${order.id}/resume`
  const patch: Patch = { [fields.orderId]: order.id }

  if (kind === 'INITIALIZED') {
    if (!order.account) throw Error(`Gaiia order ${orderId} is INITIALIZED but has no account yet`)
    const storedGaiiaAccount = stored(fields.gaiiaAccountId)
    // Once the Gaiia account is linked, account.status_updated owns the status; a duplicate or late INITIALIZED
    // would otherwise downgrade it.
    if (storedGaiiaAccount) {
      return console.log(
        `Skipping: account ${account.accountId} is already linked to Gaiia account ${storedGaiiaAccount}`
      )
    }
    patch[fields.gaiiaAccountId] = order.account.id
    patch[fields.accountLink] =
      `https://app.gaiia.com/${config.slug.trim()}/accounts/${order.account.readableId ?? order.account.id}/overview`
    patch[fields.status] = 'INITIALIZED'
  } else if (kind === 'order.created') {
    patch[fields.link] = resumeUrl
  } else {
    // An abandoned order can still be resumed, so its resume link and IDs stay. Once the order has a Gaiia account it
    // was submitted, so a late abandoned event changes nothing.
    if (order.account || stored(fields.gaiiaAccountId)) {
      return console.log(`Skipping: Gaiia order ${orderId} was submitted, so it is no longer abandoned`)
    }
    patch[fields.status] = 'ABANDONED'
  }
  // Any order event fills an empty link or replaces a create link, so the link resumes this order even when
  // order.created arrives late.
  const link = stored(fields.link)
  if (!patch[fields.link] && (!link || isCreateLink(link))) patch[fields.link] = resumeUrl

  await apply(account, patch, fields.status, config, terros)
}

async function syncAccountStatus(
  gaiiaAccountId: string,
  config: WebhookConfig,
  fields: Fields,
  gaiia: GaiiaReader,
  terros: Terros
): Promise<void> {
  const { accounts } = await terros.account.list({
    searchInput: { customFields: { [fields.gaiiaAccountId]: { type: 'multipleChoice', values: [gaiiaAccountId] } } },
    size: 10,
  })
  if (!accounts.length) return console.log(`Skipping: no Terros account is linked to Gaiia account ${gaiiaAccountId}`)
  // The current status is read back instead of taken from the event, so a duplicate or out-of-order delivery
  // finds nothing to change and can never move the account back to an older status.
  const status = await gaiia.accountStatus(gaiiaAccountId)
  if (!status) return console.log(`Skipping: Gaiia account ${gaiiaAccountId} has no status`)

  await Promise.all(
    accounts.map(async (listed) => {
      // The search index can lag, so the match and the stored status are checked on a consistent read.
      const account = await getAccount(terros, listed.accountId)
      if (!account || text(account.customFields?.[fields.gaiiaAccountId]) !== gaiiaAccountId) return
      await apply(account, { [fields.status]: status }, fields.status, config, terros)
    })
  )
}

type Patch = Record<CustomFieldId, string>

// Writes only the fields that differ, so a duplicate event changes nothing, and moves the stage only when the
// status field changes.
async function apply(
  account: AccountData,
  patch: Patch,
  statusField: CustomFieldId,
  config: WebhookConfig,
  terros: Terros
): Promise<void> {
  const accountId = account.accountId
  const changed = Object.fromEntries(
    Object.entries(patch).filter(([field, value]) => text(account.customFields?.[field as CustomFieldId]) !== value)
  ) as Patch
  if (!Object.keys(changed).length) return console.log(`Account ${accountId} is already up to date`)
  const status = changed[statusField]
  const stage = status ? stageFor(status, config.stageMappings) : undefined
  if (status && !stage) console.log(`Gaiia status ${status} has no stage mapping; the stage is unchanged`)

  if (isOn(config.dryRun)) {
    console.log(`Dry run: would set ${Object.keys(changed).join(', ')} on account ${accountId}`)
    if (stage) console.log(`Dry run: would move account ${accountId} to ${stage}`)
    return
  }
  // The stage goes first: if the field write then fails, the retry still sees a changed status and moves it again.
  if (stage) {
    await terros.account.upsert({ requestType: 'update', account: { accountId, workflowTarget: stage } })
    console.log(`Moved account ${accountId} to ${stage} for Gaiia status ${status}`)
  }
  await terros.account.update({ account: { accountId, customFieldsPatch: changed } })
  console.log(`Set ${Object.keys(changed).join(', ')} on account ${accountId}`)
}

function stageFor(status: string, mappings: Record<string, string> | undefined): string | undefined {
  const entry = Object.entries(mappings ?? {}).find(([key]) => key.trim().toUpperCase() === status)
  return text(entry?.[1])
}

async function getAccount(terros: Terros, accountId: AccountId): Promise<AccountData | undefined> {
  try {
    return (await terros.account.get({ accountId, consistentRead: true })).account
  } catch (error) {
    // Typed-in metadata can name an account this install cannot reach, such as another company's; that is a skip.
    if (error instanceof Error && 'code' in error && (error.code === 'NotFound' || error.code === 'NotAuthorized')) {
      return undefined
    }
    throw error
  }
}

const ORDER_QUERY = `query GaiiaOrder($id: GlobalID!) {
  order(id: $id) { id status resumeUrl orderMetadata(first: 50) { nodes { key value } } account { id readableId } }
}`
const ACCOUNT_QUERY = `query GaiiaAccount($id: GlobalID!) { account(id: $id) { id status { type } } }`

export function gaiiaApi(apiKey: string): GaiiaReader {
  async function query<T>(document: string, id: string): Promise<T> {
    const response = await fetch('https://api.gaiia.com/api/v1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Gaiia-Api-Key': apiKey },
      body: JSON.stringify({ query: document, variables: { id } }),
    })
    const body = (await response.json().catch(() => ({}))) as {
      data?: T
      errors?: { message?: string; extensions?: { code?: string } }[]
    }
    const error = body.errors?.[0]
    if (error?.extensions?.code === 'UNAUTHENTICATED')
      throw new IntegrationError('Gaiia rejected the apiKey install secret')
    if (!response.ok || error || !body.data) {
      throw Error(`Gaiia API request failed (${response.status}): ${error?.message ?? 'no data'}`)
    }
    return body.data
  }

  return {
    async order(id) {
      type Node = { key: string; value: unknown }
      const { order } = await query<{
        order: (Omit<GaiiaOrder, 'terrosAccountId'> & { orderMetadata?: { nodes?: Node[] } }) | null
      }>(ORDER_QUERY, id)
      if (!order) return undefined
      const { orderMetadata, ...rest } = order
      const value = orderMetadata?.nodes?.find((node) => node.key === 'terros_account_id')?.value
      return { ...rest, terrosAccountId: typeof value === 'string' ? value.trim() : undefined }
    },
    async accountStatus(id) {
      const { account } = await query<{ account: { status?: { type?: string } } | null }>(ACCOUNT_QUERY, id)
      return text(account?.status?.type)
    },
  }
}
