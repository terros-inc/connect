import type { AccountId, AccountNote, TinyResidentData, WorkflowActionId, WorkflowId, WorkflowStageId } from './account'
import type { CompanyData, CompanyId } from './company'
import type { CustomFieldMap } from './customFields'
import type { SmallAddress } from './location'
import type { SmallUser, TeamId, UserId, UserProfileData } from './user'

export type WebhookAuditProps = {
  createdAt: string
  updatedAt: string
}

export type WebhookAddUpdatePayload<Entity extends string, Payload> = {
  entity: Entity
  action: 'add' | 'update'
  data: Payload
}

export type WebhookRemovePayload<Entity extends string, Payload> = {
  entity: Entity
  action: 'remove'
  data: Payload
}

export type WebhookPayload<Entity extends string, DataPayload, Key extends keyof DataPayload> =
  | WebhookAddUpdatePayload<Entity, DataPayload>
  | WebhookRemovePayload<Entity, DataPayload[Key]>

export type UserWebhookData = WebhookAuditProps &
  Pick<
    UserProfileData,
    | 'firstName'
    | 'lastName'
    | 'email'
    | 'phone'
    | 'clientUserId'
    | 'preferredName'
    | 'timeZone'
    | 'closerStatus'
    | 'isDeleted'
    | 'customFields'
  > & {
    id: UserId
  }
export type UserWebhook = WebhookPayload<'User', UserWebhookData, 'id'>

export type CompanyWebhookData = WebhookAuditProps &
  Omit<CompanyData, 'companyId'> & {
    id: CompanyId
  }
export type CompanyWebhook = WebhookPayload<'Company', CompanyWebhookData, 'id'>

export type AccountWebhookWorkflowState = {
  workflowId: WorkflowId
  stageId: WorkflowStageId
  actionId?: WorkflowActionId
  stageName?: string
  actionName?: string
  sourceStage?: string
  /** The stage the account was in before entering `stageId`. Present only when this save entered `stageId` and the account had a stage before. */
  previousStageId?: WorkflowStageId
  /**
   * Present means this save entered `stageId` at this ISO time, with milliseconds: a first stage, a move or a re-entry.
   * Also present when a save replaces the history and that changes the stage with a fresh entry.
   * Absent on an edit within the stage, an undo or rollback, and any save that wrote no new entry, including a move
   * dated more than a minute before the save (an integration sync, an upsert with lastActionDate).
   */
  stageEnteredAt?: string
}

/**
 * The Account webhook payload as Terros sends it. It is not AccountData: the homeowner is `resident`,
 * the address is `address` and custom fields are `customFieldMap`.
 */
export type AccountWebhookData = WebhookAuditProps & {
  id: AccountId
  accountStatus?: string
  teamId?: TeamId
  workflowState?: AccountWebhookWorkflowState
  owner?: SmallUser
  closer?: SmallUser
  address?: SmallAddress & { country?: 'US' | 'CA' | 'PR' }
  resident?: TinyResidentData
  note?: string
  notes?: AccountNote[]
  externalLeadId?: string
  customFieldMap?: CustomFieldMap
}
export type AccountWebhook = WebhookPayload<'Account', AccountWebhookData, 'id'>
