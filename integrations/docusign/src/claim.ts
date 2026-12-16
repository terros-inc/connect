import { randomUUID } from 'node:crypto'
import {
  type AccountData,
  type AccountId,
  type CustomFieldId,
  IntegrationError,
  PermanentError,
  type TerrosClient,
  type WorkflowHistoryItem,
} from '@terros-inc/sdk'

export type Terros = Pick<TerrosClient, 'account'>

// The send-once record lives in one custom field, never in externalLeadId: one CONNECT webhook serves every Connect
// app in a company and other apps own that attribute. It names the stage entry it belongs to, so entering the
// stage again is a new entry that sends even though nothing emptied the old record, and the record is never cleared.
//   sending:<entry>:<time>/<id>  a delivery claimed the entry and is creating the envelope
//   sent:<entry>:<envelopeId>    the envelope exists
//   failed:<entry>:<time>:<why>  Docusign refused the envelope; nothing was created
const STATES = ['sending', 'sent', 'failed']
const RECORD = new RegExp(`^(${STATES.join('|')}):(\\d+):`)

export const isRecord = (value: unknown): value is string => typeof value === 'string' && RECORD.test(value)

const recordEntry = (record: string): string | undefined => RECORD.exec(record)?.[2]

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

// The time the account's current stage entry began, as sales defines it (findCurrentWorkflowStageEntry in
// packages/common/src/util/workflow/stage.ts): the latest history item names the stage, and the entry starts at the
// oldest item of the run of that stage that ends there. An action that keeps the stage adds an item to the run
// without starting a new entry. The entry is undefined when history does not end in the trigger stage (no history,
// as on the legacy status path, or a history a caller wrote or backdated), so that Send never guesses an entry.
export function currentEntry(history: WorkflowHistoryItem[] | undefined, stageId: string): string | undefined {
  const sorted = [...(history ?? [])].sort((a, b) => a.timestamp - b.timestamp)
  const latest = sorted.at(-1)
  if (!latest || latest.stageId !== stageId) return undefined
  let entry = latest
  for (const item of sorted.reverse()) {
    if (item.stageId !== stageId) break
    entry = item
  }
  return String(entry.timestamp)
}

type Stored = { account: AccountData; inStage: boolean; record: string; entry: string | undefined }

async function readStored(terros: Terros, accountId: AccountId, trigger: Trigger): Promise<Stored> {
  const { account } = await terros.account.get({ accountId })
  const record = account.customFields?.[trigger.claimFieldId]
  return {
    account,
    inStage: account.workflowStageId === trigger.stageId,
    record: typeof record === 'string' ? record : '',
    entry: currentEntry(account.workflowHistory, trigger.stageId),
  }
}

function writeRecord(terros: Terros, accountId: AccountId, trigger: Trigger, value: string | null) {
  return terros.account.update({ account: { accountId, customFieldsPatch: { [trigger.claimFieldId]: value } } })
}

// The record is one latest record, not one per entry: it keeps the newest entry Send has claimed. Entries only get
// later (the server stamps each move), so an entry no later than the record's has been handled already, and one
// earlier is an undo or a rewritten history reaching back to an entry that sent before. An unrecognized value is not
// Send's and lets the entry send.
const handled = (record: string, entry: string) => {
  const recorded = isRecord(record) ? Number(recordEntry(record)) : undefined
  return recorded !== undefined && recorded >= Number(entry)
}

// What the Docusign envelope carries to name this attempt, since an account ID also matches earlier envelopes.
export const attemptKey = (accountId: AccountId, entry: string) => `${accountId}:${entry}`

// Decides whether this delivery may go on. The webhook can be older than the account, so the stored account decides:
// it must be in the trigger stage now, with an entry Send can tell, and carry no record for that entry.
export async function enter(
  terros: Terros,
  accountId: AccountId,
  payloadStageId: string | undefined,
  trigger: Trigger
): Promise<{ skip: string; notSent?: true } | { entry: string; account: AccountData }> {
  const stored = await readStored(terros, accountId, trigger)
  if (!stored.inStage) return { skip: `stage ${payloadStageId} is not the trigger stage` }
  if (payloadStageId !== trigger.stageId)
    return { skip: 'the delivery is older than the account: it was not in the trigger stage' }
  if (!stored.entry) {
    return {
      notSent: true,
      skip:
        `the agreement was NOT sent: the account is in the trigger stage, but its workflow history does not end there ` +
        '(a backdated move, a history written by a caller, or the legacy status path), so Send cannot tell which entry ' +
        'this is and sends nothing rather than risk a second envelope',
    }
  }
  if (handled(stored.record, stored.entry)) return { skip: `already handled (${stored.record})` }
  return { entry: stored.entry, account: stored.account }
}

export type Claim = { token: string } | { skip: string }

// The record is read again here because the delivery may have waited, for a Docusign token, since enter: another
// delivery may have settled the entry since, and writing over a finished record would send it twice. The entry
// first observed stays the one claimed: if the account entered the stage again meanwhile, this delivery stands down
// and the new entry's own delivery sends. The API has no conditional save on a custom field, so two deliveries that
// read an empty record at once each write a token and read it back, and the one whose token is not stored stands
// down. A delivery that reads between another's write and read-back can still pass: only a conditional save closes that.
export async function claim(
  terros: Terros,
  accountId: AccountId,
  trigger: Trigger,
  observedEntry: string
): Promise<Claim> {
  const before = await readStored(terros, accountId, trigger)
  if (!before.inStage) return { skip: 'the account left the trigger stage' }
  if (before.entry !== observedEntry) return { skip: 'the account entered the trigger stage again meanwhile' }
  if (handled(before.record, observedEntry)) return { skip: `already handled (${before.record})` }
  const token = `sending:${observedEntry}:${new Date().toISOString()}/${randomUUID().slice(0, 8)}`
  try {
    await writeRecord(terros, accountId, trigger, token)
  } catch (error) {
    // A write that failed in transit may have been saved, and a redelivery would then skip the account.
    const { record } = await readStored(terros, accountId, trigger).catch(() => {
      throw error
    })
    if (record !== token) throw error
  }
  const after = await readStored(terros, accountId, trigger)
  if (after.record !== token) return { skip: 'another delivery claimed it first' }
  if (!after.inStage || after.entry !== observedEntry) {
    // The account left the stage or entered it again while the claim was written: nothing is sent for this entry from
    // here, so give the claim back (only if the field still holds it) and leave the entry to its own delivery.
    await settle(terros, accountId, trigger, token, before.record || null, 'releasing the claim failed', async () => {})
    return { skip: 'the account left the trigger stage or entered it again while it was claimed' }
  }
  return { token }
}

// Replaces this delivery's claim with its outcome, but never a record another delivery has written since: after a
// slow send the account may be in a newer entry whose claim this write would otherwise overwrite. The read and the
// write are separate calls, so a conditional save is what would make them one step. A redelivery would see the
// record and skip the entry, so a failed write is retried here and then reported as permanent for someone to fix by hand.
export async function settle(
  terros: Terros,
  accountId: AccountId,
  trigger: Trigger,
  token: string,
  value: string | null,
  failure: string,
  sleep: (ms: number) => Promise<void>
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      const { record } = await readStored(terros, accountId, trigger)
      if (record !== token) {
        console.log(
          `Left account ${accountId}'s send record ${record} alone: it no longer holds this send's claim ${token}`
        )
        return
      }
      await writeRecord(terros, accountId, trigger, value)
      return
    } catch (cause) {
      if (attempt === 3) throw new PermanentError(failure, { cause })
      await sleep(attempt * 1000)
    }
  }
}
