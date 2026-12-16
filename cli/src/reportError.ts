import { resolveEnvironment } from '@terros-inc/connect-common'

export function reportError(error: unknown): void {
  let name: string
  try {
    name = resolveEnvironment().name
  } catch {
    name = 'prod'
  }
  if (isStructuredError(error)) {
    console.error(JSON.stringify(name === 'prod' ? error : { ...error, environment: name }, null, 2))
    return
  }
  if (name !== 'prod')
    console.error(`[${name}] ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
  else console.error(error)
}

function isStructuredError(error: unknown): error is { type: 'error'; code: string; message: string } {
  if (error === null || typeof error !== 'object') return false
  const value = error as Record<string, unknown>
  return value.type === 'error' && typeof value.code === 'string' && typeof value.message === 'string'
}
