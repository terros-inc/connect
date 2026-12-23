import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { cwd } from 'node:process'
import { z } from 'zod'
import { CONFIG_FILE_NAME } from './constants.ts'
import { CONNECT_PERMISSION_TYPES } from './permissionTypes.ts'

export const ScriptType = z.enum(['incoming', 'outgoing', 'scheduled'])

export const ScriptDataType = z.enum(['Account', 'Company', 'User', 'Event', 'Screenshot'])

export const ConfigMappingDataType = z.enum(['None', 'Account', 'User', 'Event'])

export const ConfigFieldType = z.enum([
  'string',
  'number',
  'mapping',
  'boolean',
  'select',
  'team',
  'workflow',
  'workflow-stage',
  'user',
])

const ConfigSchemaFieldBase = z.object({
  name: z.string(),
  description: z.string().optional(),
  dataType: ConfigMappingDataType.optional(),
})

const CustomFieldAccess = z.enum(['read', 'write'])
const SELECT_OPTION_NOT_BLANK = 'Select options cannot be blank or whitespace-only'
const SELECT_OPTIONS_UNIQUE = 'Select options must be unique'

const SelectOptions = z
  .array(z.string().regex(/\S/, { error: SELECT_OPTION_NOT_BLANK }))
  .min(1)
  .refine((options) => new Set(options).size === options.length, { error: SELECT_OPTIONS_UNIQUE })
  .meta({ uniqueItems: true })

export const ConfigSchemaField = z.discriminatedUnion('type', [
  ConfigSchemaFieldBase.extend({
    type: ConfigFieldType.extract(['string']),
    customFieldAccess: CustomFieldAccess.optional(),
  }),
  ConfigSchemaFieldBase.extend({
    type: ConfigFieldType.extract(['number']),
    customFieldAccess: z.never().optional(),
  }),
  ConfigSchemaFieldBase.extend({
    type: ConfigFieldType.extract(['mapping']),
    valueType: z.enum(['workflow-stage']).optional(),
    workflowField: z.string().optional(),
    keyOptions: SelectOptions.optional(),
    customFieldAccess: z.never().optional(),
  }),
  ConfigSchemaFieldBase.extend({
    type: ConfigFieldType.extract(['boolean']),
    customFieldAccess: z.never().optional(),
  }),
  ConfigSchemaFieldBase.extend({
    type: ConfigFieldType.extract(['select']),
    options: SelectOptions,
    customFieldAccess: z.never().optional(),
  }),
  ConfigSchemaFieldBase.extend({
    type: ConfigFieldType.extract(['team']),
    customFieldAccess: z.never().optional(),
  }),
  ConfigSchemaFieldBase.extend({
    type: ConfigFieldType.extract(['workflow']),
    customFieldAccess: z.never().optional(),
  }),
  ConfigSchemaFieldBase.extend({
    type: ConfigFieldType.extract(['workflow-stage']),
    customFieldAccess: z.never().optional(),
  }),
  ConfigSchemaFieldBase.extend({
    type: ConfigFieldType.extract(['user']),
    customFieldAccess: z.never().optional(),
  }),
])

export const ConfigSchema = z.array(ConfigSchemaField).superRefine((fields, context) => {
  fields.forEach((field, index) => {
    if (field.type !== 'mapping') return

    if ((field.valueType === undefined) !== (field.workflowField === undefined)) {
      context.addIssue({
        code: 'custom',
        message: 'Mapping valueType and workflowField must be declared together',
        path: [index, field.valueType === undefined ? 'valueType' : 'workflowField'],
      })
      return
    }

    if (
      field.workflowField !== undefined &&
      !fields.some((candidate) => candidate.name === field.workflowField && candidate.type === 'workflow')
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Mapping workflowField must name a workflow field in the same configSchema',
        path: [index, 'workflowField'],
      })
    }
  })
})

export const ScriptAuth = z.record(
  z.string(),
  z.union([
    z.string(),
    z.object({
      description: z.string(),
      mapping: z.boolean().optional(),
    }),
  ])
)

export const UnsavedScriptBase = z.object({
  name: z.string(),
  description: z.string().max(10_000).optional().meta({
    description: 'Instructions on how to configure the script',
  }),
  entrypoint: z.string(),
  configSchema: ConfigSchema,
  authSchema: ScriptAuth,
  permissions: z.array(z.enum(CONNECT_PERMISSION_TYPES)),
  slug: z.string().optional().meta({
    description: 'Stable public key used in incoming webhook URLs. Generated on create when omitted.',
  }),
})

const HEADER_NAME_PATTERN = /^[a-z][a-z0-9-]{0,62}[a-z0-9-]$/
const IncomingAuthHeaderName = z
  .string()
  .regex(HEADER_NAME_PATTERN, { error: 'Use a lowercase HTTP header name of 2 to 64 letters, digits and hyphens' })
const IncomingAuthSignatureHeader = z
  .string()
  .refine((header) => HEADER_NAME_PATTERN.test(header.replace(/\{number\}$/, '')), {
    error: 'Use a lowercase HTTP header name, optionally ending in {number}',
  })
const IncomingAuthSecretName = z.string().min(1).meta({
  description: "Name of the install secret holding the credential. The script's authSchema must declare it.",
})
const IncomingAuthKey = z.string().regex(/^[A-Za-z0-9_]{1,16}$/)

// Mirrors the server's incomingAuth schema: publish sends only what ConnectConfig.parse keeps.
export const IncomingAuth = z
  .discriminatedUnion('method', [
    z.object({
      method: z.literal('apiKey').meta({ description: 'A Terros API key of a user in the installing company.' }),
    }),
    z.object({
      method: z.literal('sharedSecret').meta({ description: 'A header whose whole value is the install secret.' }),
      header: IncomingAuthHeaderName,
      secret: IncomingAuthSecretName,
    }),
    z.object({
      method: z.literal('hmacSha256').meta({ description: 'An HMAC-SHA256 signature made with the install secret.' }),
      header: IncomingAuthSignatureHeader,
      secret: IncomingAuthSecretName,
      encoding: z.enum(['hex', 'base64']),
      signedPayload: z.enum(['rawBody', 'timestampDotRawBody']).meta({
        description: 'The exact received body, or `<timestamp>.<body>` with the timestamp from the header.',
      }),
      signatureKey: IncomingAuthKey.optional().meta({
        description:
          'Set when the header is comma-separated `key=value` parts, such as `v1` in `t=…,v1=…`. Unset, the whole value is one signature.',
      }),
      timestamp: z
        .object({
          key: IncomingAuthKey,
          unit: z.enum(['seconds', 'milliseconds']),
          toleranceSeconds: z.int().min(1).max(3600),
        })
        .optional()
        .meta({ description: 'The signed timestamp part of the header, and how far it may be from now.' }),
    }),
  ])
  .superRefine((auth, context) => {
    if (auth.method !== 'hmacSha256') return
    const timestamped = auth.signedPayload === 'timestampDotRawBody'
    if (timestamped !== (auth.timestamp !== undefined)) {
      context.addIssue({
        code: 'custom',
        path: ['timestamp'],
        message: 'timestamp is set exactly when signedPayload is timestampDotRawBody',
      })
    }
    if (auth.timestamp !== undefined && auth.signatureKey === undefined) {
      context.addIssue({ code: 'custom', path: ['signatureKey'], message: 'A timestamp needs signatureKey' })
    }
    if (auth.timestamp !== undefined && auth.timestamp.key === auth.signatureKey) {
      context.addIssue({
        code: 'custom',
        path: ['timestamp', 'key'],
        message: 'The timestamp key must differ from signatureKey',
      })
    }
  })
  .meta({
    description:
      'How Terros authenticates a request to this incoming script before running it. Omitted, a Terros API key.',
  })

export const UnsavedIncomingScript = z
  .object({
    ...UnsavedScriptBase.shape,
    type: ScriptType.extract(['incoming']),
    incomingAuth: IncomingAuth.optional(),
  })
  .superRefine((script, context) => {
    const auth = script.incomingAuth
    if (auth === undefined || auth.method === 'apiKey') return
    if (!Object.hasOwn(script.authSchema, auth.secret)) {
      context.addIssue({
        code: 'custom',
        path: ['incomingAuth', 'secret'],
        message: `incomingAuth.secret must name a secret in authSchema; "${auth.secret}" is not there`,
      })
      return
    }
    // A mapping secret is stored as a record of values, not the one string a credential is checked against.
    const field = script.authSchema[auth.secret]
    if (typeof field === 'object' && field.mapping === true) {
      context.addIssue({
        code: 'custom',
        path: ['incomingAuth', 'secret'],
        message: `incomingAuth.secret must name a plain secret; "${auth.secret}" is a mapping`,
      })
    }
  })

export const UnsavedOutgoingScript = z.object({
  ...UnsavedScriptBase.shape,
  type: ScriptType.extract(['outgoing']),
  dataType: ScriptDataType,
})

export const UnsavedScheduledScript = z.object({
  ...UnsavedScriptBase.shape,
  type: ScriptType.extract(['scheduled']),
  cron: z.string(),
})

export const UnsavedScript = z.discriminatedUnion('type', [
  UnsavedIncomingScript,
  UnsavedOutgoingScript,
  UnsavedScheduledScript,
])
export type UnsavedScript = z.infer<typeof UnsavedScript>

export const AppRepository = z.object({
  url: z
    .string()
    .regex(/^https:\/\//)
    .url(),
  directory: z.string().min(1).optional(),
})
export type AppRepository = z.infer<typeof AppRepository>

export const ConnectConfig = z.object({
  appId: z.string(),
  repository: AppRepository.optional(),
  scripts: z.array(UnsavedScript),
})
export type ConnectConfig = z.infer<typeof ConnectConfig>

export async function readConnectConfig(): Promise<ConnectConfig> {
  const file = join(cwd(), CONFIG_FILE_NAME)
  const contents = await readFile(file, { encoding: 'utf-8' })
  return ConnectConfig.parse(JSON.parse(contents))
}
