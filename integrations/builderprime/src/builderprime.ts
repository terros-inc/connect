import { IntegrationError } from '@terros-inc/sdk'

export type Secrets = {
  leadsSecretKey?: string
  meetingsApiKey?: string
}

/** Install settings shared by both scripts; terros.json declares the same keys for each. */
export type ScriptConfig = {
  subdomain: string
  disabled?: boolean | string
  dryRun?: boolean | string
  clientIdResponsePath?: string
  leadStages?: string
  leadStatusMappings?: Record<string, string>
  defaultLeadStatusName?: string
  defaultLeadSourceName?: string
  defaultClassName?: string
  defaultProjectTypeName?: string
  defaultMeetingTypeId?: number | string
  employeeMappings?: Record<string, string>
  customFieldMappings?: Record<string, string>
}

export function isOn(value: boolean | string | undefined): boolean {
  return (
    value === true ||
    String(value ?? '')
      .trim()
      .toLowerCase() === 'true'
  )
}

export function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

/** Accepts `acme`, `acme.builderprime.com` or `https://acme.builderprime.com/`, so a pasted URL still works. */
export function toBaseUrl(subdomain: string | undefined): string {
  const host = (subdomain ?? '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^\/+/, '')
    .replace(/\/.*$/, '')
    .replace(/\.builderprime\.com$/, '')
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(host)) {
    throw new IntegrationError('subdomain is required: the part before .builderprime.com, for example acme')
  }
  return `https://${host}.builderprime.com`
}

export function requireSecret(secrets: Secrets, name: keyof Secrets): string {
  const value = text(secrets[name])
  if (!value) throw new IntegrationError(`Builder Prime ${name} is required in the install secrets`)
  return value
}

/**
 * Sends one POST and returns the parsed body. Builder Prime reports a refusal either as a non-2xx status or as
 * `success: false` with `errors[]`; both throw with each error's code and message. The request body is never logged
 * because the lead endpoint takes its secret key there.
 */
export async function builderPrimeRequest(
  baseUrl: string,
  path: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {}
): Promise<unknown> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
  const raw = await response.text()
  let parsed: unknown
  try {
    parsed = raw ? JSON.parse(raw) : undefined
  } catch {
    parsed = undefined
  }
  if (response.ok && !(isRecord(parsed) && parsed.success === false)) return parsed

  const errors = describeErrors(parsed)
  const message = `Builder Prime POST ${path} failed with ${response.status}${errors ? `: ${errors}` : ''}`
  // A rate limit or server error may pass on a later run; anything else needs the install or the data fixed.
  if (response.status === 429 || response.status >= 500) throw new Error(message)
  throw new IntegrationError(message)
}

function describeErrors(body: unknown): string | undefined {
  if (!isRecord(body) || !Array.isArray(body.errors)) return undefined
  const described = body.errors
    .filter(isRecord)
    .map((error) => [text(error.code), text(error.message)?.slice(0, 200)].filter(Boolean).join(': '))
    .filter(Boolean)
  return described.length ? described.join('; ') : undefined
}

// The lead endpoint's documentation does not give its response shape, so these are tried in order after any
// configured clientIdResponsePath.
const CLIENT_ID_PATHS = [
  'clientOpportunityId',
  'id',
  'clientId',
  'data.clientOpportunityId',
  'data.id',
  'data.clientId',
]

export function extractClientOpportunityId(body: unknown, configuredPath?: string): number | undefined {
  const custom = text(configuredPath)
  for (const path of custom ? [custom, ...CLIENT_ID_PATHS] : CLIENT_ID_PATHS) {
    const id = toId(readPath(body, path))
    if (id !== undefined) return id
  }
  return undefined
}

export function toId(value: unknown): number | undefined {
  const id = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : value
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? id : undefined
}

function readPath(body: unknown, path: string): unknown {
  let value = body
  for (const key of path.split('.')) {
    if (!isRecord(value)) return undefined
    value = value[key]
  }
  return value
}

/** Key names only, never values: the response can echo the lead's contact details. */
export function describeShape(body: unknown): string {
  if (body === undefined || body === null || body === '') return 'an empty body'
  if (Array.isArray(body)) return 'an array'
  if (!isRecord(body)) return `a ${typeof body}`
  const keys = `top-level keys [${Object.keys(body).join(', ')}]`
  return isRecord(body.data) ? `${keys}, data keys [${Object.keys(body.data).join(', ')}]` : keys
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
