import { createSign } from 'node:crypto'
import {
  type AccountData,
  type AccountWebhook,
  type AccountWebhookData,
  type CustomFieldMap,
  IntegrationError,
  PermanentError,
  wrapConnectHandler,
} from '@terros-inc/sdk'
import { attemptKey, claim as claimAccount, enter, readTrigger, release, settle, type Terros } from './claim.ts'

type EnvelopeResult = { envelopeId: string; status: string }

type DocusignScriptConfig = {
  ccRoleName?: string
  dsAccountId?: string
  dsAuthServer?: string
  dsBaseUri?: string
  fieldMappings?: Record<string, string>
  repRoleName?: string
  signerRoleName?: string
  templateId?: string
  triggerStageId?: string
  claimFieldId?: string
}

export type DocusignDeps = { fetch: typeof fetch; sleep: (ms: number) => Promise<void> }

const realDeps: DocusignDeps = {
  fetch: (...args) => fetch(...args),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
}

export const handler = wrapConnectHandler<AccountWebhook, EnvelopeResult | void, DocusignScriptConfig>(
  async (input, client) => {
    const payload = input.context.payload
    if (payload.action === 'remove') {
      console.log('Skipping Docusign send for Account remove')
      return
    }
    return sendAccount(payload.data, input.context.config.scriptConfig, input.context.config.secrets || {}, client)
  }
)

// Creates one envelope when an account enters the trigger stage. Edits while it stays there, parallel deliveries (one
// conditional save claims the entry) and the stage moves this app makes itself send nothing, which needs a trigger stage
// that Docusign's own callbacks (the incoming webhook's stage mappings) never move accounts into; leaving the stage and
// entering it again sends a new one. An envelope request that may have been created is never retried.
export async function sendAccount(
  account: AccountWebhookData | undefined,
  scriptConfig: DocusignScriptConfig,
  secrets: Record<string, string>,
  terros: Terros,
  deps: DocusignDeps = realDeps
): Promise<EnvelopeResult | void> {
  if (!account) {
    console.log('Missing account payload data')
    throw Error('Missing account data')
  }
  const accountId = String(account.id || '')
  if (!accountId) throw Error('Missing account id')

  const trigger = readTrigger(scriptConfig)
  const entry = await enter(terros, account.id, account.workflowState, trigger)
  if ('skip' in entry) {
    if (entry.notSent) console.warn(`Account ${accountId}: ${entry.skip}`)
    else console.log(`Skipping account ${accountId}: ${entry.skip}`)
    return
  }

  // Recipients and tab values come from the stored account, never from the delivery: a delivery that waited in the
  // queue holds the data of an earlier save. The audit times (createdAt, updatedAt) are the exception, taken from the
  // verified triggering delivery below.
  const { dsIntegrationKey, dsUserId, dsPrivateKey } = secrets
  if (!dsIntegrationKey) throw new IntegrationError('Missing Docusign auth secret: dsIntegrationKey')
  if (!dsUserId) throw new IntegrationError('Missing Docusign auth secret: dsUserId')
  if (!dsPrivateKey) throw new IntegrationError('Missing Docusign auth secret: dsPrivateKey')

  const { dsAuthServer, dsBaseUri, dsAccountId, templateId, signerRoleName } = scriptConfig
  if (!dsAuthServer) throw Error('Missing Docusign script config: dsAuthServer')
  if (!dsBaseUri) throw Error('Missing Docusign script config: dsBaseUri')
  if (!dsAccountId) throw Error('Missing Docusign script config: dsAccountId')
  if (!templateId) throw Error('Missing Docusign script config: templateId')
  if (!signerRoleName) throw Error('Missing Docusign script config: signerRoleName')

  // Built once now so a missing signer fails before any token or claim, and again from the account read back after the
  // claim, which is what the envelope carries: a value corrected or removed while signing in is not sent stale.
  // The audit times are the triggering delivery's, which the stage entry verified: the claim's own save stamps a new
  // updatedAt, so reading it after the claim would put the reservation time, possibly another date, on the agreement.
  const audit = {
    createdAt: account.createdAt ?? auditText(entry.account.createdAt),
    updatedAt: account.updatedAt ?? auditText(entry.account.updatedAt),
  }
  const buildRoles = (stored: AccountData) => {
    const shaped = { ...webhookShape(account.id, stored), ...audit } as AccountWebhookData
    const recipient: Record<string, string | undefined> = {}
    const textTabs: { tabLabel: string; value: string; locked: string }[] = []
    for (const [fieldRef, target] of Object.entries(scriptConfig.fieldMappings ?? {})) {
      assertMappable(shaped, fieldRef)
      const value = resolveField(shaped, fieldRef)
      if (target.startsWith('signer.') || target.startsWith('cc.') || target.startsWith('rep.')) {
        recipient[target] = value
      } else {
        textTabs.push({ tabLabel: target, value: value || '', locked: 'true' })
      }
    }
    const signerEmail = recipient['signer.email']
    if (!signerEmail) {
      console.log(`Missing signer.email mapping for account ${accountId}`)
      throw Error('Missing signer.email mapping')
    }
    const roles: Record<string, unknown>[] = [
      {
        roleName: signerRoleName,
        email: signerEmail,
        name: recipient['signer.name'] || signerRoleName,
        tabs: { textTabs },
      },
    ]
    const ccEmail = recipient['cc.email']
    if (scriptConfig.ccRoleName && ccEmail) {
      roles.push({
        roleName: scriptConfig.ccRoleName,
        email: ccEmail,
        name: recipient['cc.name'] || scriptConfig.ccRoleName,
      })
    }
    const repEmail = recipient['rep.email']
    if (scriptConfig.repRoleName && repEmail) {
      roles.push({
        roleName: scriptConfig.repRoleName,
        email: repEmail,
        name: recipient['rep.name'] || scriptConfig.repRoleName,
      })
    }
    return roles
  }
  buildRoles(entry.account)

  // Getting a token creates nothing, so it can fail and be retried before the account is claimed.
  const assertion = buildJwt(dsAuthServer, dsIntegrationKey, dsUserId, dsPrivateKey)
  const tokenUrl = `https://${dsAuthServer.replace(/\/+$/, '')}/oauth/token`
  const tokenBody = new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion })

  const tokenRes = await deps.fetch(tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: tokenBody,
  })
  if (!tokenRes.ok) {
    const text = await tokenRes.text()
    console.log(`Docusign auth failed: ${tokenRes.status} ${tokenRes.statusText} ${text}`)
    throw Error('Docusign auth failed')
  }
  const { access_token } = (await tokenRes.json()) as { access_token: string }

  const claim = await claimAccount(terros, account.id, trigger, entry.entry, deps.sleep)
  if ('skip' in claim) {
    // A failed run, which Connect may deliver again; the claim was recorded as unsent, so a retry may send.
    if (claim.retryable) throw new Error(`Account ${accountId}: ${claim.skip}`)
    if (claim.notSent) console.warn(`Account ${accountId}: ${claim.skip}`)
    else console.log(`Skipping account ${accountId}: ${claim.skip}`)
    return
  }
  const { token } = claim
  let templateRoles: Record<string, unknown>[]
  try {
    templateRoles = buildRoles(claim.account)
  } catch (error) {
    await release(terros, account.id, trigger, token, entry.entry)
    throw error
  }
  const claimedEntry = entry.entry
  const attempt = attemptKey(account.id, claimedEntry)

  let outcome: { envelope: EnvelopeResult } | { refused: string } | { uncertain: string }
  try {
    const envRes = await deps.fetch(`${dsBaseUri.replace(/\/+$/, '')}/restapi/v2.1/accounts/${dsAccountId}/envelopes`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${access_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        templateId,
        status: 'sent',
        // Names this attempt: a second envelope for the same account is a different attempt. Docusign keeps
        // transactionId for 7 days and lists envelopes by it; the custom field stays on the envelope.
        transactionId: attempt,
        customFields: {
          textCustomFields: [
            { name: 'terrosAccountId', value: accountId, show: 'false' },
            { name: 'terrosSendAttempt', value: attempt, show: 'false' },
          ],
        },
        templateRoles,
      }),
    })
    if (envRes.ok) {
      const envelope = (await envRes.json().catch(() => undefined)) as Partial<EnvelopeResult> | undefined
      // An envelope that exists is not an envelope that went out: a draft or one still processing has reached no one.
      outcome = !envelope?.envelopeId
        ? { uncertain: `Docusign answered ${envRes.status} without an envelope ID` }
        : DISPATCHED.has(String(envelope.status).toLowerCase())
          ? { envelope: { envelopeId: envelope.envelopeId, status: String(envelope.status) } }
          : {
              uncertain: `Docusign answered ${envRes.status} with envelope ${envelope.envelopeId} in status ${envelope.status}, which does not show it was sent`,
            }
    } else {
      const text = await envRes.text().catch(() => '')
      console.log(`Docusign envelope create failed: ${envRes.status} ${envRes.statusText} ${text}`)
      const reason = `${envRes.status} ${envRes.statusText}`
      if (envRes.status >= 400 && envRes.status < 500 && envRes.status !== 408) {
        // Docusign's reference does not say what a reused transactionId answers. An error that names one may mean a
        // parallel delivery already created this attempt's envelope, which counts as sent only if Docusign's own
        // lookup finds it; nothing else is known, so the attempt stays uncertain.
        if (/transaction/i.test(text)) {
          const found = await findEnvelope(deps, dsBaseUri, dsAccountId, access_token, attempt)
          outcome = found
            ? { envelope: found }
            : {
                uncertain: `Docusign answered ${reason} naming the transaction ID, and its lookup did not confirm an envelope`,
              }
        } else if (isStructuredRefusal(text) && envRes.status !== 429) {
          // A documented rejection code on a 4xx says the request was refused before it created anything.
          outcome = { refused: reason }
        } else {
          // Any other 4xx, such as a gateway's page, an empty body or an unrecognized code, is not a documented refusal.
          outcome = { uncertain: `Docusign answered ${reason} with an answer that does not say nothing was created` }
        }
      } else {
        // A 5xx may have created it anyway.
        outcome = { uncertain: `Docusign answered ${reason}` }
      }
    }
  } catch (error) {
    outcome = { uncertain: error instanceof Error ? error.message : String(error) }
  }

  if ('uncertain' in outcome) {
    throw new PermanentError(
      `Docusign may have created an envelope for account ${accountId} (${outcome.uncertain}), so it is not sent ` +
        `again and the account's send record stays ${token}. Look in Docusign for an envelope whose transaction ID or ` +
        `terrosSendAttempt custom field is ${attempt} (an earlier agreement for the account has another one). If you find ` +
        `one that was sent, replace the record with sent:${claimedEntry}:<its envelope ID> using a conditional save (account update's ` +
        `onlyIfCustomField expecting ${token}), so a newer entry's record is never overwritten. The attempt stays ` +
        'unresolved until someone confirms the outcome in Docusign: a search that finds nothing does not prove nothing ' +
        'was created, since Docusign keeps transaction IDs for only 7 days.'
    )
  }
  if ('refused' in outcome) {
    const failed = `failed:${claimedEntry}:${new Date().toISOString()}:${outcome.refused}`
    await settle(
      terros,
      account.id,
      trigger,
      token,
      failed,
      `Docusign did not create an envelope for account ${accountId} (${outcome.refused}), but replacing its send ` +
        `record ${token} failed. Replace it only with a conditional save (onlyIfCustomField expecting ${token}).`,
      deps.sleep
    )
    throw new PermanentError(
      `Docusign did not create an envelope for account ${accountId}: ${outcome.refused}. Fix the cause, then move ` +
        'the account out of the trigger stage and back in to send it again.'
    )
  }

  const { envelope } = outcome
  console.log(`Created Docusign envelope ${envelope.envelopeId} for account ${accountId}`)
  await settle(
    terros,
    account.id,
    trigger,
    token,
    `sent:${claimedEntry}:${envelope.envelopeId}`,
    `Docusign envelope ${envelope.envelopeId} was created for account ${accountId}, but saving it as the account's ` +
      `send record failed. Replace the record with sent:${claimedEntry}:${envelope.envelopeId} by hand, only with a conditional save (onlyIfCustomField expecting ${token}).`,
    deps.sleep
  )
  return envelope
}

const DISPATCHED = new Set(['sent', 'delivered', 'signed', 'completed', 'declined', 'voided'])

async function findEnvelope(
  deps: DocusignDeps,
  baseUri: string,
  dsAccountId: string,
  accessToken: string,
  transactionId: string
): Promise<EnvelopeResult | undefined> {
  try {
    const fromDate = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString()
    const query = new URLSearchParams({ from_date: fromDate, transaction_ids: transactionId })
    const res = await deps.fetch(
      `${baseUri.replace(/\/+$/, '')}/restapi/v2.1/accounts/${dsAccountId}/envelopes?${query}`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    )
    if (!res.ok) return undefined
    const { envelopes } = (await res.json()) as { envelopes?: { envelopeId?: string; status?: string }[] }
    // The list also returns drafts and envelopes still processing, which no one has been sent. Only one envelope
    // whose status says it was dispatched confirms the attempt; anything else leaves it unresolved.
    const [only, ...more] = envelopes ?? []
    const dispatched = only?.envelopeId && DISPATCHED.has(String(only.status).toLowerCase())
    return more.length === 0 && dispatched ? { envelopeId: only.envelopeId!, status: String(only.status) } : undefined
  } catch {
    return undefined
  }
}

// Error codes Docusign documents for a request it rejected before creating anything. Any other code, or an answer
// that is not Docusign's error object, does not say nothing was created.
const REFUSAL_CODES = new Set([
  'INVALID_EMAIL_ADDRESS_FOR_RECIPIENT',
  'USER_AUTHENTICATION_FAILED',
  'AUTHORIZATION_INVALID_TOKEN',
  'USER_LACKS_PERMISSIONS',
  'ACCOUNT_LACKS_PERMISSIONS',
])

function isStructuredRefusal(body: string): boolean {
  try {
    const { errorCode } = JSON.parse(body) as { errorCode?: unknown }
    return typeof errorCode === 'string' && REFUSAL_CODES.has(errorCode)
  } catch {
    return false
  }
}

// ISO text with the America/Los_Angeles offset and millisecond precision, as the webhook writes its audit times. A
// locked tab shows this text, and the UTC form can fall on another calendar date.
function auditText(ms: number | undefined): string | undefined {
  return ms === undefined ? undefined : pacificIso(ms)
}

function pacificIso(ms: number): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
      .formatToParts(new Date(ms))
      .map((part) => [part.type, part.value])
  )
  const local = Date.UTC(+parts.year!, +parts.month! - 1, +parts.day!, +parts.hour!, +parts.minute!, +parts.second!)
  const offsetMinutes = Math.round((local - Math.floor(ms / 1000) * 1000) / 60000)
  const sign = offsetMinutes < 0 ? '-' : '+'
  const abs = Math.abs(offsetMinutes)
  const pad = (n: number) => String(n).padStart(2, '0')
  const millis = String(((ms % 1000) + 1000) % 1000).padStart(3, '0')
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}.${millis}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
}

// The account as the webhook shapes it, from the stored account alone: nothing of the delivery is mixed in, so a
// value cleared since the delivery stays cleared. The stored account's own fields (owner, closer and the rest) stay
// readable under their names, and the webhook's names for the resident, address and custom fields are laid over them.
function webhookShape(accountId: AccountData['accountId'], stored: AccountData): AccountWebhookData {
  return {
    ...stored,
    id: accountId,
    // The webhook's owner and closer carry their user ID, which the stored account keeps beside them even when the
    // optional profile details are absent.
    owner: stored.owner || stored.ownerId ? { ...stored.owner, userId: stored.ownerId } : undefined,
    closer: stored.closer || stored.closerId ? { ...stored.closer, userId: stored.closerId } : undefined,
    resident: stored.resident,
    address: stored.location as AccountWebhookData['address'],
    customFieldMap: stored.customFields,
    workflowState: {
      workflowId: stored.workflowId,
      stageId: stored.workflowStageId,
      stageName: stored.workflowStageName,
      actionId: stored.workflowActionId,
      actionName: stored.workflowActionName,
    },
  } as unknown as AccountWebhookData
}

// Top-level names a mapping can read: the webhook's own, which the stored account is shaped to, and the stored
// account's fields. Anything else is not available after the claim, so it is refused before any claim rather than
// sent as a blank tab or a missing recipient.
const WEBHOOK_ROOTS = ['id', 'resident', 'address', 'customFieldMap', 'workflowState', 'owner', 'closer', 'teamId']

// The workflowState names the stored account can fill. Others the old webhook carried (such as sourceStage) have no
// current equivalent, so a mapping on one is refused rather than sent as a blank tab or a missing copy recipient.
const WORKFLOW_STATE_KEYS = ['workflowId', 'stageId', 'stageName', 'actionId', 'actionName']

function assertMappable(shaped: AccountWebhookData, ref: string): void {
  const parts = removePayloadPrefix(String(ref).trim()).split('.')
  const root = parts[0] ?? ''
  if (String(ref).trim().startsWith('CF.')) return
  if (root === 'workflowState') {
    if (parts.length === 2 && WORKFLOW_STATE_KEYS.includes(parts[1] ?? '')) return
  } else if ((root === 'owner' || root === 'closer') && parts[1] === 'memberOf') {
    // The stored account does not carry the webhook's team memberships for a user.
  } else if (WEBHOOK_ROOTS.includes(root) || root in shaped) return
  throw new PermanentError(
    `The mapping ${ref} is not available from the stored account, so Send cannot fill it and sends nothing. Map a ` +
      'stored account field (resident.*, address.*, workflowState.*, owner.*, CF.*) instead.'
  )
}

function resolveField(account: AccountWebhookData, ref: string): string | undefined {
  if (!ref) return undefined
  const key = String(ref).trim()
  if (!key) return undefined
  if (key.startsWith('CF.')) {
    const customFields = account.customFieldMap
    const value = customFields?.[key as keyof CustomFieldMap]
    return value === null || value === undefined ? undefined : String(value)
  }
  const path = removePayloadPrefix(key)
  return path.split('.').reduce<unknown>((value, k) => {
    if (!value) return undefined
    return (value as Record<string, unknown>)[k]
  }, account) as string | undefined
}

function removePayloadPrefix(source: string): string {
  if (source.startsWith('account.')) return source.slice('account.'.length)
  if (source.startsWith('payload.')) return source.slice('payload.'.length)
  if (source.startsWith('data.')) return source.slice('data.'.length)
  return source
}

function buildJwt(dsAuthServer: string, dsIntegrationKey: string, dsUserId: string, dsPrivateKey: string): string {
  const b64url = (b: Buffer): string => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  const now = Math.floor(Date.now() / 1000)
  const head = b64url(Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })))
  const claims = b64url(
    Buffer.from(
      JSON.stringify({
        iss: dsIntegrationKey,
        sub: dsUserId,
        aud: dsAuthServer.replace(/\/+$/, ''),
        iat: now,
        exp: now + 3600,
        scope: 'signature impersonation',
      })
    )
  )
  const s = createSign('RSA-SHA256')
  s.update(`${head}.${claims}`)
  const pem = normalizePem(dsPrivateKey)
  return `${head}.${claims}.${b64url(s.sign(pem))}`
}

function normalizePem(key: string): string {
  if (!key) throw Error('Missing dsPrivateKey secret')
  let str = String(key).trim()
  if (str.startsWith('"') && str.endsWith('"')) str = str.slice(1, -1)
  str = str.replace(/\\n/g, '\n')
  return str
}
