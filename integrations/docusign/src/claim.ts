import { randomUUID } from 'node:crypto'
import {
  type AccountData,
  type AccountUpdateInput,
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
// stage again is a new entry that sends even though nothing emptied the old record. The record only moves forward
// to a later entry or to the outcome of the same entry; it is never emptied or lowered, since a lower or empty
// record would let an undo make an entry that was already claimed look new.
//   sending:<entry>:<time>/<id>   a delivery claimed the entry and is creating the envelope
//   sent:<entry>:<envelopeId>     the envelope exists
//   failed:<entry>:<time>:<why>   Docusign refused the envelope; nothing was created
//   released:<entry>:<time>       the claim was given back unused because the account left the stage or re-entered it
const STATES = ['sending', 'sent', 'failed', 'released']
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

// A delivery follows its change within seconds; an entry older than this was not made by the change being delivered.
// Without this, an edit to an account that was already in the stage (before Send was installed, or before its trigger
// was set) looks like an entry, because the history alone cannot say whether a delivery is the transition or a later edit.
export const ENTRY_WINDOW_MS = 60 * 60 * 1000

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

// Account/update's onlyIfCustomField, beside onlyIfNoExternalLeadId: the save happens only if the stored field equals
// `value` exactly (omitted or null means empty), and a mismatch fails with Conflict. The published SDK type does not
// carry it yet, so it is declared here; drop this when the SDK has it.
type ConditionalUpdate = AccountUpdateInput & { onlyIfCustomField: { fieldId: CustomFieldId; value?: string } }

const isConflict = (error: unknown): boolean => error instanceof Error && 'code' in error && error.code === 'Conflict'

// Sets the claim field to `value` only while it still holds `expected` ('' for empty), in one call. Returns false on
// a Conflict, which is never retried. Any other failure is an unknown answer: the save may or may not have landed, so
// the field is read back and only a field holding `value` counts as written; a field still holding `expected` means
// the save did not land, and the original error is thrown.
async function writeRecord(
  terros: Terros,
  accountId: AccountId,
  trigger: Trigger,
  expected: string,
  value: string | null
): Promise<boolean> {
  const input: ConditionalUpdate = {
    account: { accountId, customFieldsPatch: { [trigger.claimFieldId]: value } },
    onlyIfCustomField: { fieldId: trigger.claimFieldId, ...(expected ? { value: expected } : {}) },
  }
  try {
    await terros.account.update(input)
    return true
  } catch (error) {
    if (isConflict(error)) return false
    const { record } = await readStored(terros, accountId, trigger).catch(() => {
      throw error
    })
    if (record === (value ?? '')) return true
    if (record === expected) throw error
    return false
  }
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
  if (payloadStageId !== trigger.stageId) return { skip: `stage ${payloadStageId} is not the trigger stage` }
  const stored = await readStored(terros, accountId, trigger)
  if (!stored.inStage) return { skip: 'the delivery is older than the account: it has left the trigger stage' }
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
  if (Date.now() - Number(stored.entry) > ENTRY_WINDOW_MS) {
    return {
      notSent: true,
      skip:
        'the agreement was NOT sent: the account has been in the trigger stage for over an hour, so this delivery is ' +
        'an edit, not the move into it',
    }
  }
  return { entry: stored.entry, account: stored.account }
}

export type Claim = { token: string } | { skip: string }

// The record is read again here because the delivery may have waited, for a Docusign token, since enter: another
// delivery may have settled the entry since. The entry first observed stays the one claimed: if the account entered
// the stage again meanwhile, this delivery stands down and the new entry's own delivery sends. The claim itself is
// one conditional save that applies only while the field still holds what was just read, so of any deliveries that
// read the same record exactly one wins and the others get a Conflict and never call Docusign. The save carries no
// stage condition, so the read-back below rejects a claim made while the account left or re-entered the stage.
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
  if (!(await writeRecord(terros, accountId, trigger, before.record, token))) {
    return { skip: 'another delivery claimed it first' }
  }
  const after = await readStored(terros, accountId, trigger)
  if (after.record !== token) return { skip: 'another delivery replaced the claim' }
  if (!after.inStage || after.entry !== observedEntry) {
    // Give the claim back (only while the field still holds it) and leave a re-entry to its own delivery. The record
    // says released rather than going back to what it was, so an undo to this entry cannot make it send later.
    const released = `released:${observedEntry}:${new Date().toISOString()}`
    await settle(terros, accountId, trigger, token, released, 'releasing the claim failed', async () => {})
    return { skip: 'the account left the trigger stage or entered it again while it was claimed' }
  }
  return { token }
}

// Replaces this delivery's claim with its outcome, in one save that applies only while the field still holds the
// claim token, so a slow send never overwrites a newer entry's record: on a Conflict it leaves the record alone. A
// redelivery would see the record and skip the entry, so a failed save is retried here and then reported as permanent
// for someone to fix by hand.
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
      if (!(await writeRecord(terros, accountId, trigger, token, value))) {
        console.log(`Left account ${accountId}'s send record alone: it no longer holds this send's claim ${token}`)
      }
      return
    } catch (cause) {
      if (attempt === 3) throw new PermanentError(failure, { cause })
      await sleep(attempt * 1000)
    }
  }
}
