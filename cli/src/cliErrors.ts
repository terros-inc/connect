import { TerrosApiError } from '@terros-inc/connect-common'
import { reportError } from './reportError'

export type CliErrorCode = 'usage' | 'validation' | 'not_found' | 'forbidden' | 'api_error' | 'internal_error'

const EXIT_CODES: Record<CliErrorCode, number> = {
  internal_error: 1,
  usage: 2,
  validation: 3,
  not_found: 4,
  forbidden: 5,
  api_error: 6,
}

type CliErrorOutput = { type: 'error'; code: CliErrorCode; message: string }

/** Turn the API's error vocabulary into the stable CLI contract used by scripts. */
export function classifyCliError(error: unknown): { output: CliErrorOutput; exitCode: number } {
  if (error instanceof TerrosApiError) {
    const code = apiErrorCode(error.code)
    const detail = error.response.message ?? fallbackMessage(code)
    const message = code === 'forbidden' ? `Not permitted for this user: ${detail}` : detail
    return { output: { type: 'error', code, message }, exitCode: EXIT_CODES[code] }
  }

  const status = httpStatus(error)
  if (status !== undefined) {
    const code =
      status === 400 || status === 422
        ? 'validation'
        : status === 404
          ? 'not_found'
          : status === 403
            ? 'forbidden'
            : 'api_error'
    const detail = error instanceof Error ? error.message : fallbackMessage(code)
    const message = code === 'forbidden' ? `Not permitted for this user: ${detail}` : detail
    return { output: { type: 'error', code, message }, exitCode: EXIT_CODES[code] }
  }

  const message = error instanceof Error ? error.message : String(error)
  return { output: { type: 'error', code: 'internal_error', message }, exitCode: EXIT_CODES.internal_error }
}

export function reportCliError(error: unknown): void {
  const failure = classifyCliError(error)
  reportError(failure.output)
  process.exitCode = failure.exitCode
}

export function reportValidationError(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error)
  reportError({ type: 'error', code: 'validation', message })
  process.exitCode = EXIT_CODES.validation
}

export function reportUsageError(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error)
  reportError({ type: 'error', code: 'usage', message })
  process.exitCode = EXIT_CODES.usage
}

export function reportDomainError(code: Extract<CliErrorCode, 'forbidden'>, message: string): void {
  reportError({ type: 'error', code, message })
  process.exitCode = EXIT_CODES[code]
}

function apiErrorCode(code: string): CliErrorCode {
  if (code === 'InvalidRequest') return 'validation'
  if (code === 'NotFound') return 'not_found'
  if (code === 'NotAuthorized' || code === 'Forbidden') return 'forbidden'
  return 'api_error'
}

function httpStatus(error: unknown): number | undefined {
  if (error === null || typeof error !== 'object') return undefined
  const status = (error as { status?: unknown }).status
  return typeof status === 'number' ? status : undefined
}

function fallbackMessage(code: CliErrorCode): string {
  if (code === 'usage') return 'The command input is invalid.'
  if (code === 'validation') return 'The request is invalid.'
  if (code === 'not_found') return 'The requested resource was not found.'
  if (code === 'forbidden') return 'The operation is not allowed.'
  return 'The API request failed.'
}
