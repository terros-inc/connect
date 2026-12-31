import {
  type AccountData,
  type AccountMatchSuccess,
  type AccountUpsertInput,
  type AccountUpsertSuccess,
  type WorkflowId,
  wrapConnectHandler,
} from '@terros-inc/sdk'

type ZohoLeadPayload = {
  data: Record<string, unknown>
}

type ZohoLeadData = ZohoLeadPayload['data']

type ZohoScriptConfig = {
  workflowId?: string
  workflowTargetMap?: Record<string, string>
  workflowTargetFallbackFields?: Record<string, string>
  customFieldMap?: Record<string, string>
  existingAccountTargets?: Record<string, string>
  workflowTargetMapStages?: Record<string, string>
}

type ExistingAccount = Partial<Pick<AccountData, 'accountId' | 'workflowStageId'>>

type LeadTarget = {
  target: string
  /** Where the target came from, which decides whether it may move an account that already exists. */
  source: 'existingAccountTarget' | 'workflowTargetMap' | 'fallback'
}

export const handler = wrapConnectHandler<ZohoLeadPayload, void, ZohoScriptConfig>(async (input, client) => {
  const { payload, config } = input.context
  const scriptConfig = config.scriptConfig
  const { data } = payload

  const sourceId = String(data.id ?? data.Id ?? data.ID ?? '').trim()

  console.log('Incoming Zoho record id:', sourceId || '(missing)')

  if (isNotDefined(data.Street)) {
    console.log('Skipping: No address detected')
    return
  }

  if (!sourceId) {
    throw new Error(`Missing Zoho record ID. Keys: ${Object.keys(data).join(', ')}`)
  }

  const leadTarget = resolveLeadTarget(data, scriptConfig)
  const location = {
    line1: toTrimmedString(data.Street),
    unitNbr: toTrimmedString(data.Address_Line_2),
    locality: toTrimmedString(data.City),
    countrySubd: toTrimmedString(data.State),
    postal1: toTrimmedString(data.Zip_Code),
    latlng: {
      latitude: toTrimmedNumber(data.Latitude),
      longitude: toTrimmedNumber(data.Longitude),
    },
  }

  // The upsert matches by ID, then by address, so the same lookup tells whether it will update an account whose stage
  // a rep may have set. A failed lookup fails the run rather than risk overwriting that stage.
  let match: AccountMatchSuccess
  try {
    match = await client.account.match({ sourceId, externalLeadId: sourceId, location })
  } catch (error) {
    throw new Error(`Failed to match account ${sourceId}: ${error instanceof Error ? error.message : 'Unknown error'}`)
  }
  // The upsert also updates an account the caller cannot view, so that one counts as existing, its stage unknown.
  const existing: ExistingAccount | undefined = match.account ?? (match.filteredByPermission ? {} : undefined)
  const workflowTargetMapStages = scriptConfig.workflowTargetMapStages ?? {}
  const workflowTarget = chooseWorkflowTarget(leadTarget, existing, workflowTargetMapStages)
  if (existing) {
    console.log(
      'Existing Terros account',
      existing.accountId ?? '(not viewable)',
      'in stage',
      existing.workflowStageId,
      workflowTarget ? `moves to ${workflowTarget}` : 'keeps its stage'
    )
  }

  const request: AccountUpsertInput = {
    requestType: 'upsert',
    account: {
      sourceId,
      externalLeadId: sourceId,
      accountSource: toTrimmedString(data.Lead_Source) ?? 'Zoho',
      workflowId: scriptConfig.workflowId as WorkflowId,
      workflowTarget,
      sourceStatus: leadTarget?.target,

      resident: {
        firstName: toTrimmedString(data.First_Name),
        lastName: toTrimmedString(data.Last_Name),
        email: toTrimmedString(data.Email),
        phone: toTrimmedString(data.Mobile),
      },

      location,

      customFields: resolveCustomFields(data, scriptConfig.customFieldMap ?? {}),
    },
  }

  console.log('Upserting Terros account for Zoho record:', sourceId)

  let response: AccountUpsertSuccess
  try {
    response = await client.account.upsert(request)
  } catch (error) {
    throw new Error(`Failed to upsert account ${sourceId}: ${error instanceof Error ? error.message : 'Unknown error'}`)
  }

  const written = response.account
  console.log('Terros upsert completed for Zoho record:', sourceId, 'accountId:', written?.accountId)

  // An address match without the account's owner or closer is a duplicate to the upsert, so under the company's
  // duplicate preference it may create a new account instead, and a hidden match has no stage to judge. Either way
  // the account written decides its own stage; one just created without a target has none.
  if (existing && written && written.accountId !== existing.accountId) {
    const target = chooseWorkflowTarget(
      leadTarget,
      written.workflowStageId ? written : undefined,
      workflowTargetMapStages
    )
    if (target && target !== workflowTarget) {
      console.log('Upserted account', written.accountId, 'is not the matched one; moves to', target)
      try {
        await client.account.upsert({
          requestType: 'update',
          account: {
            accountId: written.accountId,
            workflowId: scriptConfig.workflowId as WorkflowId,
            workflowTarget: target,
          },
        })
      } catch (error) {
        throw new Error(
          `Failed to set the stage of account ${written.accountId}: ${error instanceof Error ? error.message : 'Unknown error'}`
        )
      }
    }
  }

  return
})

function resolveLeadTarget(data: ZohoLeadData, config: ZohoScriptConfig): LeadTarget | undefined {
  const fallback = firstFieldValue(data, Object.keys(config.workflowTargetFallbackFields ?? {}))
  if (fallback !== undefined && Object.hasOwn(config.existingAccountTargets ?? {}, fallback)) {
    return { target: fallback, source: 'existingAccountTarget' }
  }

  for (const [field, target] of Object.entries(config.workflowTargetMap ?? {})) {
    if (isDefined(data[field])) return { target, source: 'workflowTargetMap' }
  }

  return fallback === undefined ? undefined : { target: fallback, source: 'fallback' }
}

/**
 * A rep's stage on an existing account outranks the CRM's status. Only an existing-account target (such as do not
 * contact) moves it unconditionally; a workflowTargetMap target (such as a canceled install) moves it only from the
 * configured stages. A new account takes whatever target the lead resolves to.
 */
function chooseWorkflowTarget(
  leadTarget: LeadTarget | undefined,
  existing: ExistingAccount | undefined,
  workflowTargetMapStages: Record<string, string>
): string | undefined {
  if (!leadTarget || !existing) return leadTarget?.target
  if (leadTarget.source === 'existingAccountTarget') return leadTarget.target
  const fromStage = existing.workflowStageId
  if (leadTarget.source === 'workflowTargetMap' && fromStage && Object.hasOwn(workflowTargetMapStages, fromStage)) {
    return leadTarget.target
  }
  return undefined
}

function firstFieldValue(data: ZohoLeadData, fields: string[]): string | undefined {
  for (const field of fields) {
    const value = toTrimmedString(data[field])
    if (value !== undefined) return value
  }
  return undefined
}

function resolveCustomFields(data: ZohoLeadData, fieldMap: Record<string, string>): Record<string, string> {
  const customFields: Record<string, string | undefined> = {}
  for (const [zohoField, terrosFieldId] of Object.entries(fieldMap)) {
    customFields[terrosFieldId] = toTrimmedString(data[zohoField])
  }
  return omitUndefinedValues(customFields)
}

function toTrimmedString(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  const stringValue = String(value).trim()
  return stringValue === '' ? undefined : stringValue
}

function toTrimmedNumber(value: unknown): number | undefined {
  const stringValue = toTrimmedString(value)
  if (stringValue === undefined) return undefined
  const numberValue = Number(stringValue)
  return Number.isNaN(numberValue) ? undefined : numberValue
}

function isNotDefined(value: unknown): boolean {
  return !isDefined(value)
}

function isDefined(value: unknown): boolean {
  if (value === undefined) return false
  if (value === null) return false
  if (String(value).trim() === '') return false
  return true
}

function omitUndefinedValues(object: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(Object.entries(object).filter((entry): entry is [string, string] => isDefined(entry[1])))
}
