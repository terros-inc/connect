import {
  type AccountData,
  IntegrationError,
  type TerrosClient,
  type WorkflowId,
  wrapConnectHandler,
} from '@terros-inc/sdk'
import { DateTime } from 'luxon'
import {
  APPOINTMENT_STATUS,
  FIELDROUTES_ZONE,
  FieldRoutesClient,
  type FieldRoutesAppointment,
  fromPacificDateTime,
  lookup,
  readSecrets,
} from './fieldroutes.ts'

export type SyncConfig = {
  workflowId?: string
  serviceTypeId?: string | number
  resultStages?: Record<string, string>
  lookbackDays?: string | number
  dryRun?: boolean | string
}

type Terros = Pick<TerrosClient, 'account'>
type FieldRoutes = Pick<FieldRoutesClient, 'searchAppointmentIds' | 'getAppointments'>

const STATUSES = Object.keys(APPOINTMENT_STATUS).map(Number)

export const handler = wrapConnectHandler<unknown, void, SyncConfig>(async (input, client) => {
  const fieldRoutes = new FieldRoutesClient(readSecrets(input.context.config.secrets))
  await syncResults(input.context.config.scriptConfig, fieldRoutes, client)
})

// FieldRoutes has no webhooks and Connect keeps no cursor between runs, so each run reads every appointment updated
// on the last few Pacific days and changes only accounts that are not already in their target stage.
export async function syncResults(
  config: SyncConfig,
  fieldRoutes: FieldRoutes,
  terros: Terros,
  now = Date.now()
): Promise<void> {
  const workflowId = config.workflowId?.trim() as WorkflowId | undefined
  if (!workflowId) throw new IntegrationError('workflowId is required: the Terros workflow these stages belong to')
  const serviceTypeId = Number(config.serviceTypeId)
  if (!Number.isInteger(serviceTypeId) || serviceTypeId <= 0) {
    throw new IntegrationError('serviceTypeId is required: the numeric FieldRoutes service type of the appointment')
  }
  if (!Object.keys(config.resultStages ?? {}).length) {
    throw new IntegrationError('Map at least one FieldRoutes appointment status in resultStages')
  }
  const lookbackDays = Number(config.lookbackDays || 1)
  if (!(lookbackDays >= 0)) throw new IntegrationError('lookbackDays must be a number of days')
  const dryRun = config.dryRun === true || config.dryRun === 'true'

  // Every status is read, even an unmapped one such as Pending: a customer's newer appointment decides, so a new
  // pending appointment keeps an older cancelled one from moving the account.
  const today = DateTime.fromMillis(now, { zone: FIELDROUTES_ZONE }).startOf('day')
  const days = Array.from({ length: Math.floor(lookbackDays) + 1 }, (_, back) =>
    today.minus({ days: back }).toFormat('yyyy-MM-dd')
  )
  const ids = new Set<string>()
  for (const dateUpdated of days) {
    for (const status of STATUSES) {
      for (const id of await fieldRoutes.searchAppointmentIds({ status, serviceTypeId, dateUpdated })) ids.add(id)
    }
  }
  const appointments = ids.size ? await fieldRoutes.getAppointments([...ids]) : []
  const latest = latestPerCustomer(appointments)
  console.log(`FieldRoutes ${days.at(-1)} to ${days[0]}: ${appointments.length} appointments, ${latest.size} customers`)

  let failed = 0
  for (const appointment of latest.values()) {
    const status = APPOINTMENT_STATUS[Number(appointment.status)]
    const stageId = lookup(config.resultStages, status)
    if (!stageId) {
      console.log(`Leaving FieldRoutes customer ${appointment.customerID} alone: status "${status}" is not mapped`)
      continue
    }
    try {
      await moveAccount(appointment, status!, stageId, workflowId, dryRun, terros)
    } catch (error) {
      if (error instanceof IntegrationError) throw error
      failed++
      console.error(`Failed to sync FieldRoutes customer ${appointment.customerID}`, error)
    }
  }
  if (failed > 0) throw new Error(`${failed} FieldRoutes customers failed to sync; the next run retries them`)
}

// A customer's newest appointment decides: the later update wins, and of two updated in the same second the later ID.
export function latestPerCustomer(appointments: FieldRoutesAppointment[]): Map<string, FieldRoutesAppointment> {
  const latest = new Map<string, FieldRoutesAppointment>()
  for (const appointment of appointments) {
    const customerId = String(appointment.customerID)
    const previous = latest.get(customerId)
    if (!previous || isNewer(appointment, previous)) latest.set(customerId, appointment)
  }
  return latest
}

function isNewer(a: FieldRoutesAppointment, b: FieldRoutesAppointment): boolean {
  const timeA = fromPacificDateTime(a.dateUpdated) ?? 0
  const timeB = fromPacificDateTime(b.dateUpdated) ?? 0
  return timeA !== timeB ? timeA > timeB : Number(a.appointmentID) > Number(b.appointmentID)
}

async function moveAccount(
  appointment: FieldRoutesAppointment,
  status: string,
  stageId: string,
  workflowId: WorkflowId,
  dryRun: boolean,
  terros: Terros
): Promise<void> {
  const customerId = String(appointment.customerID)
  // Only a customer Send created is linked: its ID is the account's externalLeadId.
  const { account } = await terros.account.match({ externalLeadId: customerId })
  if (!account) {
    console.log(`Skipping FieldRoutes customer ${customerId}: no Terros account has it as its externalLeadId`)
    return
  }
  if (isInStage(account, workflowId, stageId)) {
    console.log(`Account ${account.accountId} is already in stage ${stageId}`)
    return
  }
  // Every run rereads the lookback days, so an account a person moved on from this status would be moved back until
  // the days pass. Sync writes the status as sourceStatus and the appointment's update time as lastActionDate: an
  // account already carrying this status, or acted on after the appointment last changed, has had its say.
  const updatedAt = fromPacificDateTime(appointment.dateUpdated)
  if (account.sourceStatus === status || (updatedAt !== undefined && (account.lastActionDate ?? 0) >= updatedAt)) {
    console.log(
      `Leaving account ${account.accountId} alone: a ${status} appointment already moved it or it changed since`
    )
    return
  }
  if (dryRun) {
    console.log(`Dry run: would move account ${account.accountId} to ${stageId} for ${status} appointment`)
    return
  }
  await terros.account.upsert({
    requestType: 'update',
    account: {
      accountId: account.accountId,
      workflowId,
      workflowTarget: stageId,
      sourceStatus: status,
      lastActionDate: fromPacificDateTime(appointment.dateUpdated) ?? Date.now(),
    },
  })
  console.log(
    `Account ${account.accountId}: moved to ${stageId} by FieldRoutes appointment ${appointment.appointmentID} (${status})`
  )
}

function isInStage(account: AccountData, workflowId: WorkflowId, stageId: string): boolean {
  return account.workflowId === workflowId && account.workflowStageId === stageId
}
