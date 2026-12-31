import type { ApiSuccess } from '@terros-inc/connect-common'
import type { CompanyId } from '../company'
import { type CustomFieldId, type CustomFieldMap, type CustomFieldType } from '../customFields'
import { type RangeFilter, type CustomFieldFilter } from '../customFields/model'
import type { LatLng } from '../location'
import type { RoleId, SmallUser, TeamId, UserId, UserIdentifier } from '../user'
import type {
  AccountData,
  AccountDataResponse,
  AccountId,
  AccountSortBy,
  AccountSortOrder,
  AccountStatusData,
  AccountStatusId,
  BulkModifyAccountsAction,
  ContactId,
  LocationId,
  NoteId,
  PartialAddress,
  SortCursor,
  StatusHistoryItem,
  TagId,
  UnsavedAccount,
  UnsavedAccountContact,
  UnsavedAccountNote,
  UpsertAccountNote,
  UnsavedAccountStatus,
  UpsertLatLng,
  UpsertTinyResidentData,
  WorkflowActionId,
  WorkflowId,
  WorkflowStageId,
} from './model'

export type ElasticFilter = {
  cities?: string[]
  states?: string[]
  zipCodes?: string[]
  advancedCustomFields?: CustomFieldFilter
  statusIds?: AccountStatusId[]
  workflowStageIds?: WorkflowStageId[]
  tagIds?: TagId[]
  teamIds?: TeamId[]
  userIds?: UserId[]
  coordinates?: LatLng[]
  boundingBox?: {
    top: LatLng
    bottom: LatLng
  }
  workflowActionCount?: RangeFilter
  contactCount?: RangeFilter
  stageEntryDate?: RangeFilter
}

export type AccountStatusSearchInput = {
  accountIds?: AccountId[]
  workflowId?: WorkflowId
  stageIds?: WorkflowStageId[]
  actionIds?: WorkflowActionId[]
  /** @deprecated */
  statusIds?: AccountStatusId[]
  teamId?: TeamId
  teamIds?: TeamId[]
  userId?: UserId
  roleIds?: RoleId[]
  startTime?: string | number
  endTime?: string | number
  sortTimestamp?: SortCursor
  query?: string
  searchByCurrentStage?: boolean
  tagIds?: TagId[]
  cities?: string[]
  states?: string[]
  zipCodes?: string[]
  customFields?: CustomFieldFilter
  coordinates?: LatLng[]
  contactCount?: RangeFilter
  workflowActionCount?: RangeFilter
  lastActionDate?: RangeFilter
  stageEntryDate?: RangeFilter
  sortBy?: AccountSortBy
  sortOrder?: AccountSortOrder
}

/** Not modeled in detail by this SDK — treat as an opaque record. */
export type AccountHooksInput = Record<string, unknown>

export type AccountAddInput = {
  account: UnsavedAccount & { hooks?: AccountHooksInput }
}

export type AccountAddSuccess = ApiSuccess<{
  account: AccountData
  duplicate?: boolean
}>

export type AccountPartialUpdateInput = Partial<
  Omit<AccountData, 'accountId' | 'contacts' | 'notes' | 'externalLeadId'>
> & {
  /** `null` clears it. */
  externalLeadId?: string | null
  /**
   * Custom field values to change. Unlike `customFields`, which replaces the whole map, fields left out keep their
   * stored values, including fields the caller cannot view, and `null` clears one field. Send one or the other.
   */
  customFieldsPatch?: CustomFieldMap
  actorId?: UserIdentifier
  checkpoints?: WorkflowStageId[]
  hooks?: AccountHooksInput
  contacts?: UnsavedAccountContact[]
  notes?: UnsavedAccountNote[]
  deletedContacts?: ContactId[]
  deletedNotes?: NoteId[]
}

export type AccountUpdateInput = {
  account: AccountPartialUpdateInput & { accountId: AccountId }
  /**
   * Save only while the account has no `externalLeadId`; otherwise nothing is saved and the call fails with
   * `Conflict`. Set it with a placeholder `externalLeadId` to claim the account before creating the external record,
   * so two concurrent runs cannot both create it.
   */
  onlyIfNoExternalLeadId?: boolean
  /**
   * Save only while the custom field holds `value`; `null` or omitted means the field must be empty. Otherwise nothing
   * is saved and the call fails with `Conflict`, which is never retried.
   */
  onlyIfCustomField?: { fieldId: CustomFieldId; value?: CustomFieldType }
}

export type AccountUpdateSuccess = ApiSuccess<{
  account: AccountData
}>

export type AccountUpdateBatchInput = {
  accounts: (AccountPartialUpdateInput & { accountId: AccountId })[]
}

export type AccountUpdateBatchSuccess = ApiSuccess<{
  accounts: AccountData[]
}>

export type AccountListInput = {
  nearby?: LatLng
  searchInput?: AccountStatusSearchInput
  /** 10-1000 */
  size?: number
}

export type AccountListSuccess = ApiSuccess<AccountDataResponse>

export type BulkModifyAccountsInput = {
  filter: ElasticFilter
  actions: BulkModifyAccountsAction
}

export type AccountGetInput = {
  accountId: AccountId
  /** true makes the read strongly consistent. A server that predates the option ignores it and answers as usual. */
  consistentRead?: boolean
}

export type AccountGetSuccess = ApiSuccess<{
  account: AccountData
  potentialDuplicates?: AccountData[]
}>

type AccountMatchCriterion = 'accountId' | 'externalLeadId' | 'sourceId' | 'address'

export type AccountMatchInput = {
  accountId?: AccountId
  externalLeadId?: string
  sourceId?: string
  location?: PartialAddress
}

export type AccountMatchSuccess = ApiSuccess<{
  account?: AccountData
  matchedOn?: AccountMatchCriterion
  additionalMatches?: AccountData[]
  /** Accounts matched, but none the caller can view, so `account` is left out. */
  filteredByPermission?: boolean
}>

export type AccountRemoveInput = {
  accountId: AccountId
}

type AccountRequestType = 'add' | 'update' | 'upsert'

export type AccountUpsertInput = {
  /** Defaults to 'upsert'. */
  requestType?: AccountRequestType
  account: {
    accountId?: AccountId
    actorId?: UserIdentifier
    /** @deprecated */
    statusId?: AccountStatusId
    /** @deprecated */
    statusHistory?: StatusHistoryItem[]
    workflowId?: WorkflowId
    /** @deprecated use workflowTarget */
    workflowActionOrStageId?: WorkflowActionId | WorkflowStageId
    workflowTarget?: string
    owner?: Partial<SmallUser>
    closer?: Partial<SmallUser>
    location?: Partial<
      PartialAddress & {
        locationId?: LocationId
        latlng?: UpsertLatLng
      }
    >
    resident?: Partial<UpsertTinyResidentData>
    resident2?: Partial<UpsertTinyResidentData>
    accountSource?: string
    sourceStatus?: string
    lastActionDate?: number
    sourceId?: string
    externalLeadId?: string
    test?: boolean
    teamId?: TeamId
    customFields?: CustomFieldMap
    /** A note without `userId` is written as `actorId`, else the authenticated user. */
    notes?: UpsertAccountNote[]
  }
  opts?: {
    /** Defaults to true. */
    createCustomLocation?: boolean
  }
}

export type AccountUpsertSuccess = ApiSuccess<{
  account?: AccountData
}>

export type AccountStatusAddInput = {
  status: UnsavedAccountStatus
}

export type AccountStatusAddSuccess = ApiSuccess<{
  status: AccountStatusData
}>

export type AccountStatusUpdateInput = {
  status: AccountStatusData
}

export type AccountStatusUpdateSuccess = ApiSuccess<{
  status: AccountStatusData
}>

export type AccountStatusListInput = {
  archived?: true | false | 'all'
  companyId?: CompanyId
}

export type AccountStatusListSuccess = ApiSuccess<{
  statuses: AccountStatusData[]
  includesDefaults?: boolean
}>

export type AccountStatusRemoveInput = {
  archive?: boolean
  statusId: AccountStatusId
}
