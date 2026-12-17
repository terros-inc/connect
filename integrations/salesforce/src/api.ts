import { IntegrationError } from '@terros-inc/sdk'
import type { SalesforceError, SalesforceLeadAddRequest, SalesforceLeadAddResponse } from './model'

export type SalesforceApiConfig = {
  clientId: string
  clientSecret: string
  url: string
}

const tokenCache = new Map<string, { accessToken: string; expiresAt: number }>()

export async function addLead(
  config: SalesforceApiConfig,
  request: SalesforceLeadAddRequest
): Promise<SalesforceLeadAddResponse> {
  const accessToken = await getAccessToken(config)

  const response = await fetch(`${config.url}/services/data/v62.0/sobjects/Lead`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(request),
  })

  if (response.status === 401) {
    console.log('Salesforce rejected the cached access token, clearing cache')
    tokenCache.delete(config.clientId)
  }

  const jsonResponse = (await response.json()) as SalesforceLeadAddResponse
  // A unique Spotio_ID__c refuses the second of two overlapping runs, which both searched before either lead existed.
  if (!response.ok && request.Spotio_ID__c && isDuplicateValue(jsonResponse)) {
    const existing = await findLeadId(config, request.Spotio_ID__c)
    if (existing) return { id: existing, success: true, errors: [] }
  }
  if (!response.ok || !jsonResponse.success) {
    console.error(`Salesforce lead creation failed: ${response.status} ${response.statusText}`)
    throw new Error(`Error adding lead to salesforce: ${JSON.stringify(jsonResponse)}`)
  }
  return jsonResponse
}

// The oldest lead that carries this Terros account ID, so every run picks the same one. A query reads saved records, so
// it sees a lead whose create answer never arrived.
export async function findLeadId(config: SalesforceApiConfig, accountId: string): Promise<string | undefined> {
  const accessToken = await getAccessToken(config)
  const value = accountId.replace(/[\\']/g, '\\$&')
  const soql = `SELECT Id, Spotio_ID__c FROM Lead WHERE Spotio_ID__c = '${value}' ORDER BY CreatedDate, Id`
  const response = await fetch(`${config.url}/services/data/v62.0/query?q=${encodeURIComponent(soql)}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  })
  if (response.status === 401) tokenCache.delete(config.clientId)
  if (!response.ok) throw new Error(`Error searching Salesforce leads: ${response.status} ${await response.text()}`)
  const { records } = (await response.json()) as { records: { Id: string; Spotio_ID__c: string }[] }
  // Salesforce compares text without case unless the field is unique and case-sensitive; Terros IDs differ by case.
  const matches = records.filter((lead) => lead.Spotio_ID__c === accountId)
  if (matches.length > 1)
    console.warn(`Account ${accountId} has ${matches.length} Salesforce leads: ${matches.map((lead) => lead.Id)}`)
  return matches[0]?.Id
}

// A refused create answers with a list of errors, not the success shape.
function isDuplicateValue(body: unknown): boolean {
  return Array.isArray(body) && body.some((error: SalesforceError) => error.errorCode === 'DUPLICATE_VALUE')
}

async function getAccessToken(config: SalesforceApiConfig): Promise<string> {
  const cached = tokenCache.get(config.clientId)
  if (cached && cached.expiresAt > Date.now()) return cached.accessToken

  const response = await fetch(`${config.url}/services/oauth2/token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: config.clientId,
      client_secret: config.clientSecret,
    }),
  })

  if (!response.ok) throw await accessTokenError(response)

  const data = (await response.json()) as { access_token?: string; expires_in?: number }
  if (!data.access_token) throw new Error('Error getting access token: ' + JSON.stringify(data))

  const ttlMs = ((data.expires_in ?? 900) - 30) * 1000
  tokenCache.set(config.clientId, { accessToken: data.access_token, expiresAt: Date.now() + ttlMs })
  return data.access_token
}

// A refusal (a 4xx other than a timeout or rate limit) is about this install's client credentials, url or connected app,
// which only the customer can fix: Terros sends the same request for every install, so a Terros bug would fail them all
// at once. Even the codes that sound like a malformed request (invalid_request, unsupported_grant_type) also come back
// for a missing value or a connected app without the client credentials flow. Salesforce's code is kept in the message
// to say which. A timeout, a rate limit or a 5xx may pass on its own, so it is not the customer's.
async function accessTokenError(response: Response): Promise<Error> {
  const { error, description } = await readOAuthError(response)
  const reason = [error, description].filter(Boolean).join(': ')
  const message =
    `Error getting access token: ${response.status} ${response.statusText}`.trim() + (reason ? ` (${reason})` : '')

  if (!isRejectedRequest(response.status)) return new Error(`${message}. Salesforce did not issue a token; retry later`)
  return new IntegrationError(
    `${message}. Salesforce rejected this install's credentials or config: the customer must check the clientId, ` +
      'clientSecret and url secrets, and that their connected app enables the client credentials flow with a run-as user'
  )
}

// Only Salesforce's own error code and description are kept: never the raw body, which on a wrong url can be any page.
async function readOAuthError(response: Response): Promise<{ error?: string; description?: string }> {
  try {
    const body: unknown = JSON.parse(await response.text())
    if (typeof body !== 'object' || body === null) return {}
    const { error, error_description } = body as Record<string, unknown>
    return { error: shortString(error), description: shortString(error_description) }
  } catch {
    return {}
  }
}

function shortString(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value.slice(0, 200) : undefined
}

function isRejectedRequest(status: number): boolean {
  return status >= 400 && status < 500 && status !== 408 && status !== 429
}
