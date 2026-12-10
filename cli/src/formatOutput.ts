import { DateTime } from 'luxon'

export function formatOutput(value: unknown): string | undefined {
  return JSON.stringify(withLocalDates(value), null, 2)
}

export function withEndpointOutputFields(path: string, value: unknown): unknown {
  if (path !== '/program/user/list' || value === null || typeof value !== 'object') return value
  const users = Reflect.get(value, 'users')
  if (!Array.isArray(users)) return value

  return {
    ...value,
    users: users.map((enrollment) => {
      if (enrollment === null || typeof enrollment !== 'object' || Object.hasOwn(enrollment, 'archived')) {
        return enrollment
      }
      const user = Reflect.get(enrollment, 'user')
      if (user === null || typeof user !== 'object') return enrollment
      return { ...enrollment, archived: Reflect.get(user, 'isDeleted') === true }
    }),
  }
}

function withLocalDates(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withLocalDates)
  if (value === null || typeof value !== 'object') return value

  const entries: [string, unknown][] = []
  for (const [key, field] of Object.entries(value)) {
    entries.push([key, withLocalDates(field)])
    const sibling = `${key}Local`
    if (
      (key === 'timestamp' || key === 'firstAccess' || key === 'lastAccess' || key.endsWith('At')) &&
      typeof field === 'number' &&
      Number.isSafeInteger(field) &&
      !Object.hasOwn(value, sibling)
    ) {
      const date = DateTime.fromMillis(field)
      if (date.isValid) entries.push([sibling, { iso: date.toISO(), timeZone: date.zoneName }])
    }
  }
  return Object.fromEntries(entries)
}
