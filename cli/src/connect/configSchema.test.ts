import { readdirSync, readFileSync } from 'node:fs'
import { ConfigSchemaField, ConnectConfig } from './configSchema'

const integrations = new URL('../../../integrations/', import.meta.url)

it.each(readdirSync(integrations))('accepts the %s manifest', (name) => {
  const manifest = JSON.parse(readFileSync(new URL(`${name}/terros.json`, integrations), 'utf-8'))
  expect(ConnectConfig.safeParse(manifest).error).toBeUndefined()
})

it.each(['http://example.test/repo', 'git://example.test/repo', 'git@example.test:repo.git'])(
  'rejects the non-https repository URL %s',
  (url) => {
    const manifest = { appId: 'App.example', repository: { url }, scripts: [] }
    expect(ConnectConfig.safeParse(manifest).success).toBe(false)
  }
)

it('keeps repository optional', () => {
  expect(ConnectConfig.safeParse({ appId: 'App.example', scripts: [] }).success).toBe(true)
})

it.each(['account/update', 'account.save', 'account', 'Account:save'])('rejects the permission %s', (permission) => {
  const script = { name: 'Send', entrypoint: 'src/outgoing.ts', type: 'outgoing', dataType: 'Account' }
  const manifest = {
    appId: 'App.example',
    scripts: [{ ...script, configSchema: [], authSchema: {}, permissions: [permission] }],
  }
  expect(ConnectConfig.safeParse(manifest).success).toBe(false)
})

it('accepts a three-part permission', () => {
  const script = { name: 'Sync', entrypoint: 'src/sync.ts', type: 'scheduled', cron: '0 * * * ? *' }
  const manifest = {
    appId: 'App.example',
    scripts: [{ ...script, configSchema: [], authSchema: {}, permissions: ['event:outcome:save'] }],
  }
  expect(ConnectConfig.safeParse(manifest).success).toBe(true)
})

it('accepts boolean, select, and entity picker config fields', () => {
  const script = { name: 'Sync', entrypoint: 'src/sync.ts', type: 'scheduled', cron: '0 * * * ? *' }
  const manifest = {
    appId: 'App.example',
    scripts: [
      {
        ...script,
        configSchema: [
          { name: 'Enabled', type: 'boolean' },
          { name: 'Region', type: 'select', options: ['North', 'South'] },
          { name: 'Team', type: 'team' },
          { name: 'Workflow', type: 'workflow' },
          { name: 'Stage', type: 'workflow-stage' },
          { name: 'Owner', type: 'user' },
        ],
        authSchema: {},
        permissions: [],
      },
    ],
  }

  expect(ConnectConfig.safeParse(manifest).success).toBe(true)
})

it('accepts workflow-stage mapping values and suggested keys', () => {
  const result = parseConfigFields([
    { name: 'Workflow', type: 'workflow' },
    {
      name: 'Result stages',
      type: 'mapping',
      valueType: 'workflow-stage',
      workflowField: 'Workflow',
      keyOptions: ['Set', 'Sale'],
    },
  ])

  expect(result.success).toBe(true)
})

it.each([
  {
    name: 'workflow-stage values without suggested keys',
    fields: [
      { name: 'Workflow', type: 'workflow' },
      {
        name: 'Result stages',
        type: 'mapping',
        valueType: 'workflow-stage',
        workflowField: 'Workflow',
      },
    ],
  },
  {
    name: 'suggested keys without a workflow-stage value type',
    fields: [{ name: 'Results', type: 'mapping', keyOptions: ['Set', 'Sale'] }],
  },
])('accepts $name', ({ fields }) => {
  expect(parseConfigFields(fields).success).toBe(true)
})

it.each([
  {
    name: 'valueType without workflowField',
    field: { name: 'Result stages', type: 'mapping', valueType: 'workflow-stage' },
  },
  {
    name: 'workflowField without valueType',
    field: { name: 'Result stages', type: 'mapping', workflowField: 'Workflow' },
  },
])('rejects a mapping with $name', ({ field }) => {
  const result = parseConfigFields([{ name: 'Workflow', type: 'workflow' }, field])

  expect(result.error?.issues).toContainEqual(
    expect.objectContaining({ message: 'Mapping valueType and workflowField must be declared together' })
  )
})

it.each([
  { name: 'a missing field', fields: [] },
  { name: 'a non-workflow field', fields: [{ name: 'Workflow', type: 'string' }] },
])('rejects a workflowField naming $name', ({ fields }) => {
  const result = parseConfigFields([
    ...fields,
    {
      name: 'Result stages',
      type: 'mapping',
      valueType: 'workflow-stage',
      workflowField: 'Workflow',
    },
  ])

  expect(result.error?.issues).toContainEqual(
    expect.objectContaining({ message: 'Mapping workflowField must name a workflow field in the same configSchema' })
  )
})

it.each(['', '   ', '\t\n'])('rejects the blank mapping key option %j', (option) => {
  const result = parseConfigField({ name: 'Result stages', type: 'mapping', keyOptions: ['Set', option] })

  expect(result.error?.issues).toContainEqual(
    expect.objectContaining({ message: 'Select options cannot be blank or whitespace-only' })
  )
})

it('rejects duplicate mapping key options', () => {
  const result = parseConfigField({ name: 'Result stages', type: 'mapping', keyOptions: ['Set', 'Sale', 'Set'] })

  expect(result.error?.issues).toContainEqual(expect.objectContaining({ message: 'Select options must be unique' }))
})

it.each([
  { name: 'missing options', field: { name: 'Region', type: 'select' } },
  { name: 'empty options', field: { name: 'Region', type: 'select', options: [] } },
])('rejects a select field with $name', ({ field }) => {
  const script = { name: 'Sync', entrypoint: 'src/sync.ts', type: 'scheduled', cron: '0 * * * ? *' }
  const manifest = {
    appId: 'App.example',
    scripts: [{ ...script, configSchema: [field], authSchema: {}, permissions: [] }],
  }

  expect(ConnectConfig.safeParse(manifest).success).toBe(false)
})

it.each(['', '   ', '\t\n'])('rejects the blank select option %j', (option) => {
  const result = parseConfigField({ name: 'Region', type: 'select', options: ['North', option] })

  expect(result.error?.issues).toContainEqual(
    expect.objectContaining({ message: 'Select options cannot be blank or whitespace-only' })
  )
})

it('rejects duplicate select options', () => {
  const result = parseConfigField({ name: 'Region', type: 'select', options: ['North', 'South', 'North'] })

  expect(result.error?.issues).toContainEqual(expect.objectContaining({ message: 'Select options must be unique' }))
})

it('preserves exact, case-sensitive select option values', () => {
  const options = ['North', 'north', ' North ']
  const result = ConfigSchemaField.parse({ name: 'Region', type: 'select', options })

  expect(result.type === 'select' && result.options).toEqual(options)
})

const hmacAuth = {
  method: 'hmacSha256',
  header: 'x-example-signature',
  secret: 'signingSecret',
  encoding: 'hex',
  signedPayload: 'timestampDotRawBody',
  signatureKey: 'v1',
  timestamp: { key: 't', unit: 'seconds', toleranceSeconds: 300 },
}

it('keeps incomingAuth so publish sends it', () => {
  const config = ConnectConfig.parse({ appId: 'App.example', scripts: [incomingScript(hmacAuth)] })

  expect(config.scripts[0]).toMatchObject({ incomingAuth: hmacAuth })
})

it.each([
  {
    name: 'a secret missing from authSchema',
    script: incomingScript({ ...hmacAuth, secret: 'otherSecret' }),
    message: 'incomingAuth.secret must name a secret in authSchema; "otherSecret" is not there',
  },
  {
    name: 'a mapping secret',
    script: incomingScript(hmacAuth, { signingSecret: { description: 'Per-region keys', mapping: true } }),
    message: 'incomingAuth.secret must name a plain secret; "signingSecret" is a mapping',
  },
  {
    name: 'a timestamped payload without a timestamp',
    script: incomingScript({ ...hmacAuth, timestamp: undefined }),
    message: 'timestamp is set exactly when signedPayload is timestampDotRawBody',
  },
  {
    name: 'a timestamp without signatureKey',
    script: incomingScript({ ...hmacAuth, signatureKey: undefined }),
    message: 'A timestamp needs signatureKey',
  },
  {
    name: 'a timestamp key equal to signatureKey',
    script: incomingScript({ ...hmacAuth, timestamp: { ...hmacAuth.timestamp, key: 'v1' } }),
    message: 'The timestamp key must differ from signatureKey',
  },
  {
    name: 'a header pattern other than a trailing {number}',
    script: incomingScript({ ...hmacAuth, header: 'x-{number}-signature' }),
    message: 'Use a lowercase HTTP header name, optionally ending in {number}',
  },
])('rejects incomingAuth with $name', ({ script, message }) => {
  const result = ConnectConfig.safeParse({ appId: 'App.example', scripts: [script] })

  expect(result.error?.issues).toContainEqual(expect.objectContaining({ message }))
})

function incomingScript(incomingAuth: object, authSchema: object = { signingSecret: 'Signing secret' }): object {
  const script = { name: 'Webhook', entrypoint: 'src/incoming.ts', type: 'incoming', configSchema: [], permissions: [] }
  return { ...script, authSchema, incomingAuth }
}

function parseConfigField(field: object): ReturnType<typeof ConnectConfig.safeParse> {
  return parseConfigFields([field])
}

function parseConfigFields(fields: object[]): ReturnType<typeof ConnectConfig.safeParse> {
  const script = { name: 'Sync', entrypoint: 'src/sync.ts', type: 'scheduled', cron: '0 * * * ? *' }
  return ConnectConfig.safeParse({
    appId: 'App.example',
    scripts: [{ ...script, configSchema: fields, authSchema: {}, permissions: [] }],
  })
}
