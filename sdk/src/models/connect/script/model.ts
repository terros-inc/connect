import type { AppId } from '../app'

type ConfigSchemaFieldBase = {
  name: string
  description?: string
  dataType?: 'None' | 'Account' | 'User' | 'Event'
}

export type ConfigSchemaField =
  | (ConfigSchemaFieldBase & { type: 'string'; customFieldAccess?: 'read' | 'write' })
  | (ConfigSchemaFieldBase & { type: 'number' | 'boolean' | 'team' | 'workflow' | 'workflow-stage' | 'user' })
  | (ConfigSchemaFieldBase & {
      type: 'mapping'
      valueType?: 'workflow-stage'
      workflowField?: string
      keyOptions?: [string, ...string[]]
    })
  | (ConfigSchemaFieldBase & { type: 'select'; options: [string, ...string[]] })

export type AuthSchemaField =
  | string
  | {
      description: string
      mapping?: boolean
    }

export type ScriptBase = {
  appId: AppId
  appVersion: string
  name: string
  description?: string
  configSchema: ConfigSchemaField[]
  authSchema: Record<string, AuthSchemaField>
  scriptStorage?: 'inline' | 'blob'
  permissions: string[]
  slug?: string
}

export type IncomingScript = ScriptBase & {
  type: 'incoming'
}

export type OutgoingScript = ScriptBase & {
  type: 'outgoing'
  dataType: 'Account' | 'Company' | 'User' | 'Event' | 'Screenshot'
}

export type ScheduledScript = ScriptBase & {
  type: 'scheduled'
  cron: string
}

export type UnsavedScript = IncomingScript | OutgoingScript | ScheduledScript

export type ScriptData = UnsavedScript & {
  scriptId: string
}
