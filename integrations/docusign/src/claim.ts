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
//   unsent:<entry>:<time>         the claim could not be verified before any create, so nothing was sent; the same entry's
//                                 delivery may claim again (every other state ends that entry)
// A value is a Send record only when it has every part of one, so foreign text that merely starts like one (a bare
// `unsent:123:`) is never taken for it and never overwritten.
const TIME = '\\d{4}-\\d{2}-\\d{2}T[\\d:.]+Z'
const RECORDS = [
  new RegExp(`^sending:(\\d+):${TIME}/[0-9a-f]{8}$`),
  new RegExp(`^sent:(\\d+):\\S+$`),
  new RegExp(`^failed:(\\d+):${TIME}:.+$`, 's'),
  new RegExp(`^released:(\\d+):${TIME}$`),
  new RegExp(`^unsent:(\\d+):${TIME}$`),
]

const recordEntry = (record: string): string | undefined => {
  for (const pattern of RECORDS) {
    const match = pattern.exec(record)
    if (match) return match[1]
  }
  return undefined
}

export const isRecord = (value: unknown): value is string =>
  typeof value === 'string' && recordEntry(value) !== undefined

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

// The delivery proves it is an entry by carrying workflowState.stageEnteredAt, which sales adds to the account webhook
// only on the save that wrote the current entry. It is checked against the stored entry, never against the clock.
export type DeliveredState = { stageId?: string; stageEnteredAt?: string | number }

// Sales sends the entry as an ISO time with an offset; the stored entry is the history item's epoch milliseconds.
const enteredAtMs = (value: string | number): number => (typeof value === 'number' ? value : Date.parse(value))

type Sleep = (ms: number) => Promise<void>
const pause: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Reads the account again a bounded number of times after a failed read. When none works the original error stands.
async function readAgain(terros: Terros, accountId: AccountId, trigger: Trigger, sleep: Sleep, original: unknown) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    await sleep(attempt * 500)
    try {
      return await readStored(terros, accountId, trigger)
    } catch {
      // try again, then give the original error
    }
  }
  throw original
}

type Stored = { account: AccountData; inStage: boolean; record: string; entry: string | undefined }

// Every read here decides whether to send or whether a claim holds, so every read is strongly consistent: an ordinary
// read can miss a stage entry or a claim write just made. A server that predates the option ignores it and says
// nothing, and nothing in the answer shows it was used, so this proves freshness only once the option is live in
// production (see AGENTS.md).
async function readStored(terros: Terros, accountId: AccountId, trigger: Trigger): Promise<Stored> {
  const { account } = await terros.account.get({ accountId, consistentRead: true })
  const record = account.customFields?.[trigger.claimFieldId]
  return {
    account,
    inStage: account.workflowStageId === trigger.stageId,
    // A populated value that is not text is somebody else's data: it is read as foreign, never as an empty field.
    record: typeof record === 'string' ? record : record === undefined || record === null ? '' : JSON.stringify(record),
    entry: currentEntry(account.workflowHistory, trigger.stageId),
  }
}

// Account/update's onlyIfCustomField, beside onlyIfNoExternalLeadId: the save happens only if the stored field equals
// `value` exactly (omitted or null means empty), and a mismatch fails with Conflict. The published SDK type does not
// carry it yet, so it is declared here; drop this when the SDK has it.
type ConditionalUpdate = AccountUpdateInput & { onlyIfCustomField: { fieldId: CustomFieldId; value?: string } }

// account/update refuses an onlyIfCustomField save that cannot use its per-key path (the company's setting is off, or no
// customFieldsPatch) before writing anything, with the general InvalidRequest code. Whatever the message, nothing was
// claimed, so every InvalidRequest on a conditional save means not claimed and not sent.
export const INVALID_REQUEST_CODE = 'InvalidRequest'

export class SaveRefused extends Error {}

// The answer to a save was lost and the read-back shows the field still holding what it held before. The read is kept
// because it may already show the account gone from the entry.
class NotLanded extends Error {
  constructor(
    message: string,
    readonly seen: Stored,
    options: { cause: unknown }
  ) {
    super(message, options)
  }
}

// The caller must be able to view the conditioned field, or account/update answers NotAuthorized and saves nothing. Like
// InvalidRequest it comes before any comparison or write, so it is definite and never retried or read back.
export const NOT_AUTHORIZED_CODE = 'NotAuthorized'

const isRefusal = (error: unknown): boolean =>
  error instanceof Error &&
  'code' in error &&
  (error.code === INVALID_REQUEST_CODE || error.code === NOT_AUTHORIZED_CODE)

const isConflict = (error: unknown): boolean => error instanceof Error && 'code' in error && error.code === 'Conflict'

type Write = { written: boolean; seen?: Stored }

// Sets the claim field to `value` only while it still holds `expected` ('' for empty), in one call. A Conflict is
// never retried, and a refusal (InvalidRequest, NotAuthorized) is definite: it throws SaveRefused with no read-back or
// retry. Any other failure is an unknown answer: the save may or may not have landed, so the field is read
// back and only a field holding `value` counts as written; a field still holding `expected` means the save has not been
// seen to land (a delayed request may still apply it), and a NotLanded error is thrown. Every outcome that has a read-back carries it (`seen`), because it may already
// show the account gone from the entry, which the caller must not lose.
async function writeRecord(
  terros: Terros,
  accountId: AccountId,
  trigger: Trigger,
  expected: string,
  value: string | null,
  sleep: Sleep = pause
): Promise<Write> {
  const input: ConditionalUpdate = {
    account: { accountId, customFieldsPatch: { [trigger.claimFieldId]: value } },
    onlyIfCustomField: { fieldId: trigger.claimFieldId, ...(expected ? { value: expected } : {}) },
  }
  try {
    await terros.account.update(input)
    return { written: true }
  } catch (error) {
    if (isConflict(error)) return { written: false }
    if (isRefusal(error)) {
      throw new SaveRefused(
        'the conditional save was refused before anything was saved (an invalid request, or no view access to the claim field)',
        { cause: error }
      )
    }
    const seen = await readStored(terros, accountId, trigger).catch(() =>
      readAgain(terros, accountId, trigger, sleep, error)
    )
    if (seen.record === (value ?? '')) return { written: true, seen }
    if (seen.record === expected)
      throw new NotLanded(error instanceof Error ? error.message : String(error), seen, { cause: error })
    return { written: false, seen }
  }
}

// The record is one latest record, not one per entry: it keeps the newest entry Send has claimed. Entries only get
// later (the server stamps each move), so an entry no later than the record's has been handled already, and one
// earlier is an undo or a rewritten history reaching back to an entry that sent before. An unsent record of this same
// entry is the one exception: nothing went out, so the entry may claim again.
const handled = (record: string, entry: string) => {
  const recorded = isRecord(record) ? Number(recordEntry(record)) : undefined
  if (recorded === undefined) return false
  if (record.startsWith('unsent:') && recorded === Number(entry)) return false
  return recorded >= Number(entry)
}

// The field is reserved for Send's records, so a value that is not one is somebody else's and is never overwritten.
const isForeign = (record: string) => record !== '' && !isRecord(record)
const foreignSkip = (record: string) => ({
  notSent: true as const,
  skip:
    'the agreement was NOT sent: the claim field already holds a value that is not a Send record, and Send never ' +
    `overwrites it (${record.length} characters); point claimFieldId at a field reserved for Send`,
})

// What the Docusign envelope carries to name this attempt, since an account ID also matches earlier envelopes.
export const attemptKey = (accountId: AccountId, entry: string) => `${accountId}:${entry}`

// Decides whether this delivery may go on. The webhook can be older than the account, so the stored account decides:
// it must be in the trigger stage now, with an entry Send can tell, and carry no record for that entry.
export async function enter(
  terros: Terros,
  accountId: AccountId,
  delivered: DeliveredState | undefined,
  trigger: Trigger
): Promise<{ skip: string; notSent?: true } | { entry: string; account: AccountData }> {
  if (delivered?.stageId !== trigger.stageId) return { skip: `stage ${delivered?.stageId} is not the trigger stage` }
  // Sales sends stageEnteredAt only on the save that wrote the account's current stage entry (a first stage, a move or a
  // re-entry), and leaves it out for an edit within the stage, an undo and any save with no new entry. Its absence is
  // therefore the ordinary edit, not a gap, and sends nothing. previousStageId is information only and decides nothing.
  if (delivered.stageEnteredAt === undefined || delivered.stageEnteredAt === null || delivered.stageEnteredAt === '') {
    return { skip: 'the delivery is not the save that wrote a stage entry' }
  }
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
  if (isForeign(stored.record)) return foreignSkip(stored.record)
  if (handled(stored.record, stored.entry)) return { skip: `already handled (${stored.record})` }
  if (enteredAtMs(delivered.stageEnteredAt) !== Number(stored.entry)) {
    return {
      skip: `the delivery is for an entry (${delivered.stageEnteredAt}) other than the current one (${stored.entry})`,
    }
  }
  return { entry: stored.entry, account: stored.account }
}

export type Claim = { token: string; account: AccountData } | { skip: string; notSent?: true; retryable?: true }

// The record is read again here because the delivery may have waited, for a Docusign token, since enter: another
// delivery may have settled the entry since. The entry first observed stays the one claimed: if the account entered
// the stage again meanwhile, this delivery stands down and the new entry's own delivery sends. The claim itself is
// one conditional save that applies only while the field still holds what was just read, so of any deliveries that
// read the same record exactly one wins and the others get a Conflict and never call Docusign. The save carries no
// stage condition, so the read-back below rejects a claim made while the account left or re-entered the stage.
//
// When this run cannot confirm its own claim (the save's answer was lost and the account cannot be read, or the final
// read keeps failing) nothing has been created, so it gives the claim back as `unsent`, which lets the same entry's
// delivery claim again, but only after that write is confirmed; it is conditional on this run's token, so it never
// touches anyone else's record. If it is not confirmed (a conflict, or it cannot be saved) the run fails permanently,
// offers no retry and does not say what the record holds.
export async function claim(
  terros: Terros,
  accountId: AccountId,
  trigger: Trigger,
  observedEntry: string,
  sleep: Sleep = pause
): Promise<Claim> {
  const token = `sending:${observedEntry}:${new Date().toISOString()}/${randomUUID().slice(0, 8)}`
  const unverified = async (reason: string): Promise<Claim> => {
    const confirmed = await settle(
      terros,
      accountId,
      trigger,
      token,
      `unsent:${observedEntry}:${new Date().toISOString()}`,
      'this attempt did not send, but recording that it is safe to try again failed',
      sleep
    )
    // Only a write this run saw land says the entry may claim again. Otherwise what the record holds is unknown (this
    // run's token, a delayed save of it, or another record), so this run offers no retry.
    if (!confirmed) {
      throw new PermanentError(
        `This attempt did not send: the stage could not be verified (${reason}), and no envelope was created by this ` +
          'run. Recording that the entry may be tried again could not be confirmed, so this run offers no retry. This ' +
          `run's own claim was ${token}. Only if you have confirmed that no envelope exists for this attempt, replace the ` +
          `record with a conditional save (onlyIfCustomField expecting exactly ${token}); if the field is empty, holds ` +
          'anything else or is unresolved, leave it alone.'
      )
    }
    return {
      notSent: true,
      retryable: true,
      skip: `This attempt did not send: the stage could not be verified (${reason}). Nothing was created, and the same entry may be delivered again.`,
    }
  }
  // A Conflict means the record changed since it was read. That is final if the change handled this entry, but an
  // older entry's delivery may have saved first, so the record is read again and this entry, if still current, tries
  // again against what is stored now. Nothing is created before a claim succeeds, so this never repeats a create.
  const exited = (stored?: Stored) => stored !== undefined && (!stored.inStage || stored.entry !== observedEntry)
  const LEFT = 'the account left the trigger stage or entered it again while it was claimed'
  for (let attempt = 1; ; attempt++) {
    const before = await readStored(terros, accountId, trigger)
    if (!before.inStage) return { skip: 'the account left the trigger stage' }
    if (before.entry !== observedEntry) return { skip: 'the account entered the trigger stage again meanwhile' }
    if (isForeign(before.record)) return foreignSkip(before.record)
    if (handled(before.record, observedEntry)) return { skip: `already handled (${before.record})` }
    let write: Write
    try {
      write = await writeRecord(terros, accountId, trigger, before.record, token, sleep)
    } catch (error) {
      // The strong read already showed the exit: the run stops, and nothing is written over what the field holds.
      if (error instanceof NotLanded && exited(error.seen)) return { skip: LEFT }
      if (error instanceof SaveRefused) {
        return {
          notSent: true,
          skip:
            'the agreement was NOT sent: the claim could not be saved (the account update refused the ' +
            'conditional save, as an invalid request or because the install cannot view the claim field), so Send sends ' +
            'nothing rather than risk two envelopes',
        }
      }
      return unverified('the claim save was not confirmed')
    }
    // A read-back that shows the account gone from the entry is final: a later undo must not bring that visit back.
    // Only a claim that read confirmed as this run's own is given back.
    if (exited(write.seen)) {
      if (write.written) await release(terros, accountId, trigger, token, observedEntry)
      return { skip: LEFT }
    }
    if (write.written) break
    if (attempt === 3) return { skip: 'another delivery kept claiming first' }
  }
  // The save carries no stage condition, so the account is read once more, a bounded number of times if the read
  // fails. A read that works but does not show the claim, or shows the account gone from the entry, gives the claim
  // back for good (released); a read that never works gives it back as unsent.
  let after: Stored | undefined
  try {
    after = await readStored(terros, accountId, trigger).catch(() => readAgain(terros, accountId, trigger, sleep, 0))
  } catch {
    return unverified('the account could not be read after the claim')
  }
  const verified = after.record === token && after.inStage && after.entry === observedEntry
  if (!verified) {
    await release(terros, accountId, trigger, token, observedEntry)
    return {
      skip: 'the claim was not confirmed, or the account left the trigger stage or entered it again while it was claimed',
    }
  }
  return { token, account: after.account }
}

// Gives a claim back, only while the field still holds it. The record says released rather than going back to what
// it was, so an undo to this entry cannot make it send later.
export const release = async (terros: Terros, accountId: AccountId, trigger: Trigger, token: string, entry: string) => {
  await settle(
    terros,
    accountId,
    trigger,
    token,
    `released:${entry}:${new Date().toISOString()}`,
    'releasing the claim failed; no envelope was created',
    async () => {}
  )
}

// Replaces this delivery's claim with its outcome, in one save that applies only while the field still holds the
// claim token, so a slow send never overwrites a newer entry's record: on a Conflict it leaves the record alone and
// returns false. It returns true only when the write was confirmed. A redelivery would see the record and skip the
// entry, so a failed save is retried here and then reported as permanent for someone to fix by hand. A refused save
// (InvalidRequest or NotAuthorized) is definite, so it is not retried or read back; the refusal comes before the comparison, so it says nothing
// about what the record holds now.
export async function settle(
  terros: Terros,
  accountId: AccountId,
  trigger: Trigger,
  token: string,
  value: string | null,
  failure: string,
  sleep: (ms: number) => Promise<void>
): Promise<boolean> {
  for (let attempt = 1; ; attempt++) {
    try {
      const { written } = await writeRecord(terros, accountId, trigger, token, value, sleep)
      if (!written) {
        console.log(`Left account ${accountId}'s send record alone: it no longer holds this send's claim ${token}`)
      }
      return written
    } catch (cause) {
      if (cause instanceof SaveRefused) {
        throw new PermanentError(
          `${failure} (the save was refused before it was compared, so the record was not changed by this save)`,
          { cause }
        )
      }
      if (attempt === 3) throw new PermanentError(failure, { cause })
      await sleep(attempt * 1000)
    }
  }
}
