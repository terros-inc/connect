import { type Clock, limiterForKey, type RateLimiter, systemClock } from './rateLimit.ts'

// AccuLynx API v2, https://apidocs.acculynx.com. Every call authenticates with one location's API key.
const baseUrl: string = 'https://api.acculynx.com/api/v2'

// The source name written on AccuLynx job external references, so a job can be traced back to its Terros account.
export const externalReferenceSource = 'Terros'

const maxAttempts = 3
const maxRetryWaitMs = 5000
const searchPageSize = 25
const maxSearchPages = 4
const listPageSize = 25
const dayMs = 24 * 60 * 60 * 1000

function toUtcCalendarDate(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(0, 10)
}

export type AccuLynxCreated = { id?: string; _link?: string }
export type AccuLynxExternalReference = { jobId?: string; source?: string; projectId?: string }
export type AccuLynxAddress = {
  street1?: string
  street2?: string
  city?: string
  zipCode?: string
  state?: { abbreviation?: string }
  country?: { abbreviation?: string }
}
export type AccuLynxContact = {
  id?: string
  firstName?: string
  lastName?: string
  companyName?: string
  crossReference?: string
  contactTypeIds?: string[]
  mailingAddress?: AccuLynxAddress
}
export type AccuLynxEmailAddress = { address?: string }
export type AccuLynxPhoneNumber = { number?: string }
export type AccuLynxContactType = { id?: string; name?: string; isDefault?: boolean }
export type AccuLynxCompanySettings = {
  companyId?: string
  name?: string
  timeZoneInfo?: unknown
  hasInsurance?: boolean
}
export type AccuLynxMilestone = {
  name?: string
  duration?: { startDate?: string }
  statuses?: { name?: string; isCurrent?: boolean; duration?: { startDate?: string } }[]
}
export type AccuLynxCompanyRepresentative = { user?: { id?: string } }
export type AccuLynxUser = { id?: string; email?: string }
export type AccuLynxJob = {
  id?: string
  locationAddress?: AccuLynxAddress
  leadSource?: { id?: string }
  contacts?: {
    isPrimary?: boolean
    contact?: AccuLynxContact
  }[]
}

export class AccuLynxError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message)
  }
}

type ClientOptions = {
  fetch?: typeof fetch
  clock?: Clock
  limiter?: RateLimiter
  diagnostics?: boolean
}

export class AccuLynxClient {
  private readonly fetch: typeof fetch
  private readonly clock: Clock
  private readonly limiter: RateLimiter
  private readonly diagnostics: boolean

  constructor(
    private readonly apiKey: string,
    options: ClientOptions = {}
  ) {
    this.fetch = options.fetch ?? fetch
    this.clock = options.clock ?? systemClock
    this.limiter = options.limiter ?? limiterForKey(apiKey)
    this.diagnostics = options.diagnostics ?? false
  }

  getCompanySettings(): Promise<AccuLynxCompanySettings> {
    return this.request('GET', '/company-settings') as Promise<AccuLynxCompanySettings>
  }

  async listContactTypes(): Promise<AccuLynxContactType[]> {
    const contactTypes: AccuLynxContactType[] = []
    for (let pageStartIndex = 0; ; pageStartIndex++) {
      const query = new URLSearchParams({ pageSize: String(listPageSize), pageStartIndex: String(pageStartIndex) })
      const page = await this.listContactTypesPage(query)
      contactTypes.push(...page)
      if (page.length < listPageSize) return contactTypes
    }
  }

  safeLogValue(value: unknown): string {
    return JSON.stringify(value).split(this.apiKey).join('[REDACTED]')
  }

  // AccuLynx answers 416, not an empty list, for a page past the end.
  private async listContactTypesPage(query: URLSearchParams): Promise<AccuLynxContactType[]> {
    try {
      const result = (await this.request('GET', `/contacts/contact-types?${query}`)) as {
        items?: AccuLynxContactType[]
      }
      return result?.items ?? []
    } catch (error) {
      if (error instanceof AccuLynxError && error.status === 416) return []
      throw error
    }
  }

  createContact(contact: Record<string, unknown>): Promise<AccuLynxCreated> {
    return this.request('POST', '/contacts', contact) as Promise<AccuLynxCreated>
  }

  async getContactEmailAddresses(contactId: string): Promise<AccuLynxEmailAddress[]> {
    const result = (await this.request('GET', `/contacts/${encodeURIComponent(contactId)}/email-addresses`)) as {
      items?: AccuLynxEmailAddress[]
    }
    return result.items ?? []
  }

  async getContactPhoneNumbers(contactId: string): Promise<AccuLynxPhoneNumber[]> {
    const result = (await this.request('GET', `/contacts/${encodeURIComponent(contactId)}/phone-numbers`)) as {
      items?: AccuLynxPhoneNumber[]
    }
    return result.items ?? []
  }

  async createContactEmailAddress(contactId: string, address: string): Promise<void> {
    await this.request('POST', `/contacts/${encodeURIComponent(contactId)}/email-addresses`, {
      address,
      type: 'Personal',
    })
  }

  async createContactPhoneNumber(contactId: string, number: string): Promise<void> {
    await this.request('POST', `/contacts/${encodeURIComponent(contactId)}/phone-numbers`, {
      number,
      type: 'Home',
    })
  }

  async createContactNote(contactId: string, note: string): Promise<void> {
    await this.request('POST', `/contacts/${encodeURIComponent(contactId)}/notes`, { note })
  }

  createJob(job: Record<string, unknown>): Promise<AccuLynxCreated> {
    return this.request('POST', '/jobs', job) as Promise<AccuLynxCreated>
  }

  async listUsers(): Promise<AccuLynxUser[]> {
    const users: AccuLynxUser[] = []
    for (let pageStartIndex = 0; ;) {
      const query = new URLSearchParams({ pageSize: String(listPageSize), pageStartIndex: String(pageStartIndex) })
      const page = await this.listUsersPage(query)
      users.push(...page)
      if (page.length < listPageSize) return users
      pageStartIndex += page.length
    }
  }

  // AccuLynx answers 416, not an empty list, for a page past the end.
  private async listUsersPage(query: URLSearchParams): Promise<AccuLynxUser[]> {
    try {
      const result = (await this.request('GET', `/users?${query}`)) as { items?: AccuLynxUser[] }
      return result?.items ?? []
    } catch (error) {
      if (error instanceof AccuLynxError && error.status === 416) return []
      throw error
    }
  }

  async assignJobCompanyRepresentative(jobId: string, userId: string): Promise<void> {
    await this.request('POST', `/jobs/${encodeURIComponent(jobId)}/representatives/company`, { id: userId })
  }

  async updateJobLeadSource(jobId: string, leadSourceId: string): Promise<void> {
    await this.request('PUT', `/jobs/${encodeURIComponent(jobId)}/lead-source`, { id: leadSourceId })
  }

  async createJobMessage(jobId: string, message: string): Promise<void> {
    await this.request('POST', `/jobs/${encodeURIComponent(jobId)}/messages`, { message })
  }

  async createJobExternalReference(jobId: string, projectId: string): Promise<void> {
    await this.request('POST', '/jobs/external-references', { jobId, source: externalReferenceSource, projectId })
  }

  // A contact created by AccuLynx Send carries the Terros account ID as its crossReference. AccuLynx cannot look a
  // contact up by crossReference, so this searches contacts created since the account was, newest first, by name.
  async findContactByCrossReference(
    crossReference: string,
    searchTerm: string | undefined,
    createdSince: number
  ): Promise<AccuLynxContact | undefined> {
    const body = {
      ...(searchTerm ? { searchTerm } : {}),
      startDate: toUtcCalendarDate(createdSince),
      endDate: toUtcCalendarDate(this.clock.now() + dayMs),
      sort: { sortColumn: 'CreatedDate', sortDirection: 'Descending' },
    }
    for (let page = 0; page < maxSearchPages; page++) {
      const query = new URLSearchParams({ pageSize: String(searchPageSize), pageStartIndex: String(page) })
      const items = await this.searchContactsPage(query, body)
      const match = items.find((contact) => contact.crossReference === crossReference)
      if (match) return match
      if (items.length < searchPageSize) return undefined
    }
    return undefined
  }

  // AccuLynx answers 416, not an empty list, for a page past the end.
  private async searchContactsPage(query: URLSearchParams, body: unknown): Promise<AccuLynxContact[]> {
    try {
      const result = (await this.request('POST', `/contacts/search?${query}`, body)) as { items?: AccuLynxContact[] }
      return result?.items ?? []
    } catch (error) {
      if (error instanceof AccuLynxError && error.status === 416) return []
      throw error
    }
  }

  async getContactJobIds(contactId: string): Promise<string[]> {
    const result = (await this.request('GET', `/contacts/${encodeURIComponent(contactId)}/jobs`)) as {
      items?: { id?: string }[]
    }
    return (result?.items ?? []).map((job) => job.id).filter((id): id is string => !!id)
  }

  async getContact(contactId: string): Promise<AccuLynxContact | undefined> {
    try {
      return (await this.request('GET', `/contacts/${encodeURIComponent(contactId)}`)) as AccuLynxContact
    } catch (error) {
      if (error instanceof AccuLynxError && error.status === 404) return undefined
      throw error
    }
  }

  // Undefined when this key cannot see the job: it is in another location, does not exist, or is not returned.
  async getCurrentJobMilestone(jobId: string): Promise<AccuLynxMilestone | undefined> {
    try {
      return (await this.request(
        'GET',
        `/jobs/${encodeURIComponent(jobId)}/milestones/current?includes=status`
      )) as AccuLynxMilestone
    } catch (error) {
      if (error instanceof AccuLynxError && error.status === 404) return undefined
      throw error
    }
  }

  async getJobCompanyRepresentative(jobId: string): Promise<AccuLynxCompanyRepresentative | undefined> {
    try {
      return (await this.request(
        'GET',
        `/jobs/${encodeURIComponent(jobId)}/representatives/company`
      )) as AccuLynxCompanyRepresentative
    } catch (error) {
      if (error instanceof AccuLynxError && error.status === 404) return undefined
      throw error
    }
  }

  async getUser(userId: string): Promise<AccuLynxUser | undefined> {
    try {
      return (await this.request('GET', `/users/${encodeURIComponent(userId)}`)) as AccuLynxUser
    } catch (error) {
      if (error instanceof AccuLynxError && error.status === 404) return undefined
      throw error
    }
  }

  // AccuLynx answers 404, not an empty list, for a job with no reference from this source.
  async getJobExternalReferences(jobId: string): Promise<AccuLynxExternalReference[]> {
    const query = new URLSearchParams({ jobId, source: externalReferenceSource })
    try {
      const references = await this.request('GET', `/jobs/external-references?${query}`)
      return Array.isArray(references) ? (references as AccuLynxExternalReference[]) : []
    } catch (error) {
      if (error instanceof AccuLynxError && error.status === 404) return []
      throw error
    }
  }

  // AccuLynx does not return unassigned jobs (new jobs start unassigned), so a missing job is not an error here.
  async getJob(jobId: string): Promise<AccuLynxJob | undefined> {
    try {
      return (await this.request('GET', `/jobs/${encodeURIComponent(jobId)}?includes=contact`)) as AccuLynxJob
    } catch (error) {
      if (error instanceof AccuLynxError && error.status === 404) return undefined
      throw error
    }
  }

  private async request(method: string, path: string, body?: unknown): Promise<unknown> {
    for (let attempt = 1; ; attempt++) {
      await this.limiter.acquire()
      const response = await this.fetch(`${baseUrl}${path}`, {
        method,
        headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })

      const text = await response.text()
      const summary = summarizeBody(text, this.apiKey)
      if (this.diagnostics) {
        console.log(`AccuLynx ${method} ${path} -> ${response.status}; body: ${summary}`)
      }

      if (response.status === 429 && attempt < maxAttempts) {
        const waitMs = getRetryWaitMs(response.headers)
        console.log(`AccuLynx ${method} ${path} was rate limited; retrying in ${waitMs}ms`)
        await this.clock.sleep(waitMs)
        continue
      }

      if (!response.ok) {
        throw new AccuLynxError(
          `AccuLynx ${method} ${path} failed: ${response.status} ${response.statusText}; body: ${summary}`,
          response.status
        )
      }

      return text ? JSON.parse(text) : undefined
    }
  }
}

function summarizeBody(text: string, apiKey: string): string {
  if (!text) return '<empty>'
  const redacted = text.split(apiKey).join('[REDACTED]')
  return redacted.length > 300 ? `${redacted.slice(0, 300)}…` : redacted
}

function getRetryWaitMs(headers: Headers): number {
  const seconds = Number(headers.get('Retry-After') ?? headers.get('RateLimit-Reset'))
  if (!Number.isFinite(seconds) || seconds <= 0) return 1000
  return Math.min(seconds * 1000, maxRetryWaitMs)
}
