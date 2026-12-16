import { wrapConnectHandler } from '@terros-inc/sdk'
import { parseConfig, parseSecrets, type RawConfig } from './config.ts'
import { PermanentError } from './errors.ts'
import { ServiceTitanClient } from './servicetitan.ts'
import { skipReason, sync, type CalendarEventWebhook, type Outcome } from './sync.ts'

const hasCode = (error: unknown, code: string) => error instanceof Error && 'code' in error && error.code === code

const log = (level: 'info' | 'warn' | 'error', message: string): void => console[level](message)

export const handler = wrapConnectHandler<CalendarEventWebhook, void, RawConfig>(async (input, client) => {
  const payload = input.context.payload
  const reason = skipReason(payload)
  if (reason) {
    console.info(`ServiceTitan sync skipped: ${reason}`)
    return
  }
  let outcome: Outcome
  try {
    const config = parseConfig(input.context.config.scriptConfig)
    const api = new ServiceTitanClient(parseSecrets(input.context.config.secrets))
    outcome = await sync(payload, config, api, {
      readAccount: async (accountId) => (await client.account.get({ accountId })).account,
      writeAccountCustomField: async (accountId, fieldId, value) => {
        // A patch changes only this key, so fields the token cannot view or another writer just set are kept.
        await client.account.update({ account: { accountId, customFieldsPatch: { [fieldId]: value } } })
      },
      claimJobLink: async (accountId, fieldId, expected, claim) => {
        try {
          await client.account.update({
            account: { accountId, customFieldsPatch: { [fieldId]: claim } },
            onlyIfCustomField: { fieldId, value: expected },
          })
          return 'claimed'
        } catch (error) {
          if (hasCode(error, 'Conflict')) return 'lost'
          // Refused before anything is written, whatever the message, when the company's per-key save is off.
          // Thrown, not skipped, so the run fails visibly; sales does not retry a script that throws.
          if (hasCode(error, 'InvalidRequest')) {
            const message = `SERVICETITAN_CLAIM_UNAVAILABLE account=${accountId}: the company's per-key custom field save is off, so no job was created; ask Terros to turn it on`
            log('error', message)
            throw new Error(message, { cause: error })
          }
          if (hasCode(error, 'NotAuthorized')) {
            const message = `SERVICETITAN_CLAIM_UNAUTHORIZED account=${accountId}: the install's key cannot view or write ${fieldId}, so no job was created`
            log('error', message)
            // Thrown, not skipped, so the run fails visibly; sales does not retry a script that throws.
            throw new Error(message, { cause: error })
          }
          // Any other failure leaves the claim unproven, so it propagates and nothing is created.
          throw error
        }
      },
      releaseJobClaim: async (accountId, fieldId, claim, restore) => {
        await client.account.update({
          account: { accountId, customFieldsPatch: { [fieldId]: restore } },
          onlyIfCustomField: { fieldId, value: claim },
        })
      },
      saveClaimedJobLink: async (accountId, fieldId, value, claim) => {
        await client.account.update({
          account: { accountId, customFieldsPatch: { [fieldId]: value } },
          onlyIfCustomField: { fieldId, value: claim },
        })
      },
      writeEventSourceId: async (eventId, sourceId) => {
        await client.calendar.event.update({ event: { eventId, sourceId } })
      },
      log,
    })
  } catch (error) {
    // Terminal: the same input fails the same way, so it is logged and acknowledged rather than rethrown.
    if (error instanceof PermanentError) {
      console.error(`ServiceTitan sync failed permanently: ${error.message}`)
      return
    }
    throw error
  }
  if (outcome.kind === 'skipped') console.info(`ServiceTitan sync skipped: ${outcome.reason}`)
  else if (outcome.kind === 'unchanged') console.info('ServiceTitan sync no-op: unchanged')
  else console.info(`ServiceTitan sync wrote changes: ${JSON.stringify(outcome)}`)
})
