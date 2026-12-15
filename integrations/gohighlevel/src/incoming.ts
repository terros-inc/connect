import { wrapConnectHandler } from '@terros-inc/sdk'
import { hasTerrosStageMapping, isSwitchOn, toTerrosStage, toTerrosStageById, type RunSwitches } from './config.ts'
import { checkConfig } from './configFields.ts'
import { findMovedStageId, listUsers } from './gohighlevel.ts'
import { getChanges, getIncomingUserIds, getMissingUserIds, getUserInput, type GoHighLevelNote } from './notes.ts'
import { ghlApi, isEmpty, isNotEmpty, readString } from './util.ts'

type ScriptConfig = RunSwitches & {
  locationId: string
  stageMappings?: Record<string, string>
  stageIdMappings?: Record<string, string>
}

type Secrets = {
  privateIntegrationToken: string
}

type OpportunityWorkflowWebhook = {
  location?: {
    id?: string
  }
  contact_id?: string
  customData?: {
    pipeline_stage?: string
    pipeline_stage_id?: string
    pipeline_id?: string
  }
}

export const handler = wrapConnectHandler<OpportunityWorkflowWebhook, void, ScriptConfig>(async (input, client) => {
  const payload = input.context.payload
  const scriptConfig = input.context.config.scriptConfig
  if (isSwitchOn('disabled', scriptConfig.disabled)) {
    console.log('GoHighLevel Opportunity Webhook is disabled by config, skipping')
    return
  }
  checkConfig('opportunityWebhook', scriptConfig)

  const customDataFields =
    Object.keys(payload.customData ?? {})
      .sort()
      .join(', ') || '(none)'
  console.log(
    `Received update for contact ${payload.contact_id || '(missing)'} with custom data fields ${customDataFields}`
  )

  const locationId = payload.location?.id
  const contactId = payload.contact_id
  const stageName = payload.customData?.pipeline_stage
  if (!locationId) throw Error('GoHighLevel workflow webhook is missing location.id')
  if (!contactId) throw Error('GoHighLevel workflow webhook is missing contact_id')

  if (locationId !== scriptConfig.locationId) {
    throw Error(`GoHighLevel location ${locationId} does not match configured location ${scriptConfig.locationId}`)
  }

  // Expected when someone books an appointment directly in GoHighLevel: that contact was never in Terros. The webhook alone
  // cannot tell that apart from a lost link, so the message stays explicit and nothing alerts.
  const match = await client.account.match({ externalLeadId: contactId })
  const account = match.account
  if (!account) {
    console.log(
      `GoHighLevel contact ${contactId} at location ${locationId}: no Terros account is linked to this contact, skipping`
    )
    return
  }
  const secrets = input.context.config.secrets as Secrets
  const accessToken = secrets.privateIntegrationToken
  if (stageName) {
    const stageId = await getStageId(payload, scriptConfig, accessToken, locationId, contactId, stageName)
    const stageIdTarget = stageId && toTerrosStageById(stageId, scriptConfig.stageIdMappings)
    const workflowTarget = stageIdTarget || toTerrosStage(stageName, scriptConfig.stageMappings)
    if (stageIdTarget) {
      console.log(`Resolved pipeline stage ${stageName} (${stageId}) to workflow stage ${workflowTarget} by stage ID`)
    } else {
      // The name-matching lines below are watched by existing monitoring, so the ID gets its own line.
      if (stageId) console.log(`No stageIdMappings entry matched pipeline stage ${stageName} (${stageId})`)
      if (hasTerrosStageMapping(stageName, scriptConfig.stageMappings)) {
        console.log(`Resolved pipeline stage ${stageName} to workflow stage ${workflowTarget}`)
      } else {
        console.warn(
          `No stageMappings entry matched pipeline stage ${stageName}; using the GoHighLevel stage name as the Terros workflow stage`
        )
      }
    }

    if (isSwitchOn('dryRun', scriptConfig.dryRun)) {
      console.log(`DRY RUN: would move ${account.accountId} to ${workflowTarget}; nothing was written`)
      return
    }

    // The stage is the point of this webhook: write it before the notes so a notes failure cannot block it.
    await client.account.upsert({
      requestType: 'update',
      account: {
        accountId: account.accountId,
        workflowTarget,
        sourceStatus: stageName,
        externalLeadId: contactId,
        lastActionDate: Date.now(),
      },
    })
    console.log(
      `Sent workflow stage ${workflowTarget} to ${account.accountId} from GoHighLevel pipeline stage ${stageName}`
    )
  } else {
    // A note-change trigger carries no pipeline stage (so does a contact with no opportunity). Skip the stage write only.
    console.log(
      `GoHighLevel contact ${contactId} at location ${locationId}: pipeline stage is blank, so only notes are imported`
    )
    if (isSwitchOn('dryRun', scriptConfig.dryRun)) {
      console.log(`DRY RUN: would import notes for ${account.accountId}; nothing was written`)
      return
    }
  }

  try {
    const { notes: goHighLevelNotes } = await ghlApi<{ notes: GoHighLevelNote[] }>(
      accessToken,
      `/contacts/${contactId}/notes`
    )
    const terrosUserIds = getMissingUserIds(account, goHighLevelNotes)
    const goHighLevelUserIds = getIncomingUserIds(account, goHighLevelNotes)
    const userInput = getUserInput(terrosUserIds, goHighLevelUserIds)
    const [userResponse, goHighLevelUsers] = await Promise.all([
      userInput ? client.user.list(userInput) : undefined,
      listUsers(accessToken, locationId, goHighLevelUserIds),
    ])
    const noteChanges = getChanges(account, goHighLevelNotes, userResponse?.users ?? [], goHighLevelUsers)
    await Promise.all(
      noteChanges.goHighLevelNotes.map((note) =>
        ghlApi<{ note: GoHighLevelNote }>(accessToken, `/contacts/${contactId}/notes`, {
          method: 'POST',
          body: JSON.stringify(note),
        })
      )
    )
    if (isNotEmpty(noteChanges.terrosNotes)) {
      await client.account.upsert({
        requestType: 'update',
        account: { accountId: account.accountId, notes: noteChanges.terrosNotes },
      })
    }
  } catch (error) {
    console.error(
      `Stage for ${account.accountId} was written but importing notes failed: ${error instanceof Error ? error.message : String(error)}`
    )
  }
})

/**
 * The GoHighLevel stage ID, from the payload when the workflow sends it, otherwise looked up only when ID mappings
 * exist, so a name-only install makes no extra calls. A failed or ambiguous lookup must not block the stage write:
 * it is logged and the stage is matched by name.
 */
async function getStageId(
  payload: OpportunityWorkflowWebhook,
  scriptConfig: ScriptConfig,
  accessToken: string,
  locationId: string,
  contactId: string,
  stageName: string
): Promise<string | undefined> {
  const stageId = readString(payload.customData?.pipeline_stage_id)
  if (stageId || isEmpty(Object.keys(scriptConfig.stageIdMappings ?? {}))) return stageId
  const pipelineId = readString(payload.customData?.pipeline_id)
  try {
    return await findMovedStageId(accessToken, locationId, contactId, stageName, pipelineId)
  } catch (error) {
    console.warn(
      `Could not look up the GoHighLevel stage ID for pipeline stage ${stageName}, matching by name instead: ${error instanceof Error ? error.message : String(error)}`
    )
    return
  }
}
