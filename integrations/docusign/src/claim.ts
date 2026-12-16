import { randomUUID } from 'node:crypto'
import {
  type AccountData,
  type AccountId,
  type CustomFieldId,
  IntegrationError,
  PermanentError,
  type TerrosClient,
} from '@terros-inc/sdk'

export type Terros = Pick<TerrosClient, 'account'>

// The send-once record lives in one custom field, never in externalLeadId: one CONNECT webhook serves every Connect
// app in a company and other apps own that attribute. The field holds a state while an account sits in the trigger
// stage and is emptied once it leaves, so entering the stage again can send again.
//   sending:<time>/<id>  a delivery claimed the account and is creating the envelope
//   sent:<envelopeId>    the envelope exists
//   failed:<time>:<why>  DocuSign refused the envelope; nothing was created
const STATES = ['sending:', 'sent:', 'failed:']

export const isRecord = (value: unknown): value is string =>
  typeof value === 'string' && STATES.some((state) => value.startsWith(state))

export type Trigger = { stageId: string; claimFieldId: CustomFieldId }

export function readTrigger(config: { triggerStageId?: string; claimFieldId?: string }): Trigger {
  const stageId = config.triggerStageId?.trim()
  const claimFieldId = config.claimFieldId?.trim()
  if (!stageId) throw new IntegrationError('triggerStageId is required: the stage that sends an envelope')
  if (!claimFieldId || !claimFieldId.startsWith('CF.')) {
    throw new IntegrationError('claimFieldId is required: the ID (CF.*) of a text custom field reserved for Send')
  }
  return { stageId, claimFieldId: claimFieldId as CustomFieldId }
}

async function readStored(terros: Terros, accountId: AccountId, trigger: Trigger) {
  const { account } = await terros.account.get({ accountId })
  const record = account.customFields?.[trigger.claimFieldId]
  return {
    account,
    inStage: account.workflowStageId === trigger.stageId,
    record: typeof record === 'string' ? record : '',
  }
}

function writeRecord(terros: Terros, accountId: AccountId, trigger: Trigger, value: string | null) {
  return terros.account.update({ account: { accountId, customFieldsPatch: { [trigger.claimFieldId]: value } } })
}

// Decides whether this delivery may send. The webhook can be older than the account, so the stored account decides:
// it must be in the trigger stage now and carry no record. Outside the trigger stage the record is emptied, and an
// echo of that write finds nothing left to do.
export async function enter(
  terros: Terros,
  accountId: AccountId,
  payloadStageId: string | undefined,
  trigger: Trigger
): Promise<{ skip: string } | { stored: AccountData }> {
  const stored = await readStored(terros, accountId, trigger)
  if (!stored.inStage) {
    if (isRecord(stored.record)) {
      await writeRecord(terros, accountId, trigger, null)
      console.log(`Account ${accountId} left the trigger stage: cleared its send record ${stored.record}`)
    }
    return { skip: `stage ${payloadStageId} is not the trigger stage` }
  }
  if (payloadStageId !== trigger.stageId)
    return { skip: 'the delivery is older than the account: it was not in the trigger stage' }
  if (stored.record) return { skip: `already handled (${stored.record})` }
  return { stored: stored.account }
}

// Two deliveries can both see no record, and the API has no conditional save on a custom field. Each writes its own
// token and reads it back: the one whose token is not the stored value stands down. A read between another's write
// and read can still let two through, so the window is the time between this write and its read, not the whole send.
export async function claim(terros: Terros, accountId: AccountId, trigger: Trigger): Promise<string | undefined> {
  const token = `sending:${new Date().toISOString()}/${randomUUID().slice(0, 8)}`
  try {
    await writeRecord(terros, accountId, trigger, token)
  } catch (error) {
    // A write that failed in transit may have been saved, and a redelivery would then skip the account.
    const { record } = await readStored(terros, accountId, trigger).catch(() => {
      throw error
    })
    if (record !== token) throw error
  }
  const { record } = await readStored(terros, accountId, trigger)
  return record === token ? token : undefined
}

// A redelivery would see the record and skip the account, so a failed write is retried here and then reported as
// permanent for someone to fix by hand.
export async function settle(
  terros: Terros,
  accountId: AccountId,
  trigger: Trigger,
  value: string,
  failure: string,
  sleep: (ms: number) => Promise<void>
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await writeRecord(terros, accountId, trigger, value)
      return
    } catch (cause) {
      if (attempt === 3) throw new PermanentError(failure, { cause })
      await sleep(attempt * 1000)
    }
  }
}
