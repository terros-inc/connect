import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { format } from 'node:util'
import { TerrosApiError } from '@terros-inc/connect-common'
import { buildEndpointInput, getExampleArguments, parseEndpoints, type Endpoint } from '@terros-inc/mcp-core'
import { Settings } from 'luxon'
import packageJson from '../package.json'
import { buildTerrosClient } from './api/query'
import { signInWithSensitiveScope } from './auth/auth0'
import { clearOpenApiCache } from './cache'
import { authCommands } from './commands/auth'
import { loadInternalSchemaWithStatus, loadStaffEndpoints } from './crud/internal'
import { readInputFile } from './inputFile'
import { loadEndpoints, loadEndpointsAfterRefresh, loadPublicEndpoints, loadOfflineEndpoints } from './loadEndpoints'
import { main, parseArgv, runCli } from './main'

const actualInputFile = await vi.importActual<typeof import('./inputFile')>('./inputFile')

vi.mock('./loadEndpoints', () => ({
  loadEndpoints: vi.fn(),
  loadEndpointsAfterRefresh: vi.fn(),
  loadPublicEndpoints: vi.fn(),
  loadOfflineEndpoints: vi.fn(),
}))
vi.mock('./cache', () => ({ clearOpenApiCache: vi.fn(), clearRuntimeCaches: vi.fn() }))
vi.mock('./api/query', () => ({ buildTerrosClient: vi.fn(), setEnvironmentAccessToken: vi.fn() }))
vi.mock('./auth/auth0', () => ({ signInWithSensitiveScope: vi.fn() }))
vi.mock('./crud/internal', () => ({ loadInternalSchemaWithStatus: vi.fn(), loadStaffEndpoints: vi.fn() }))
vi.mock('./inputFile', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./inputFile')>()
  return { ...actual, readInputFile: vi.fn(actual.readInputFile) }
})
// The real connect commands and API client import workspace packages, which CI only builds after the tests run.
vi.mock('./commands/connect', () => ({
  connectCommands: { publish: { description: 'Publish an integration', run: vi.fn() } },
}))
vi.mock('./commands/auth', () => ({
  authCommands: { login: { description: 'Sign in to Terros', run: vi.fn() } },
}))

const spec = (...paths: string[]): string =>
  JSON.stringify({
    openapi: '3.1.1',
    paths: Object.fromEntries(
      paths.map((path) => [
        path,
        { post: { summary: path, requestBody: { content: { 'application/json': { schema: { type: 'object' } } } } } },
      ])
    ),
    components: { schemas: {} },
  })

const schema = (...paths: string[]): void => {
  vi.mocked(loadEndpoints).mockImplementation(async () => parseEndpoints(spec(...paths)))
  vi.mocked(loadPublicEndpoints).mockImplementation(async () => parseEndpoints(spec(...paths)))
}
const refreshedSchema = (...paths: string[]): typeof loadEndpointsAfterRefresh =>
  vi.mocked(loadEndpointsAfterRefresh).mockResolvedValue({
    endpoints: parseEndpoints(spec(...paths)),
    schemaStatus: 'available',
  })
const schemaWithParameters = (path: string, properties: Record<string, object>, required: string[] = []): string => {
  const document = JSON.parse(spec(path))
  document.paths[path].post.requestBody.content['application/json'].schema = { type: 'object', properties, required }
  return JSON.stringify(document)
}
const schemaWithParameter = (path: string, parameter: string, property: object = { type: 'string' }): string =>
  schemaWithParameters(path, { [parameter]: property })
const login = vi.mocked(authCommands.login.run)
const call = vi.fn()
let log: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(readInputFile).mockImplementation(actualInputFile.readInputFile)
  vi.mocked(loadOfflineEndpoints).mockImplementation(() => loadEndpoints())
  log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
  call.mockResolvedValue({ ok: true })
  vi.mocked(buildTerrosClient).mockReturnValue({ call } as unknown as ReturnType<typeof buildTerrosClient>)
  vi.mocked(loadInternalSchemaWithStatus).mockResolvedValue({ status: 'unavailable' })
  vi.mocked(loadStaffEndpoints).mockResolvedValue(undefined)
  vi.stubEnv('TERROS_IMPERSONATE', '')
})

afterEach(() => {
  log.mockRestore()
  process.exitCode = undefined
  vi.unstubAllEnvs()
})

describe('--env', () => {
  // The flag picks the backend for the sign-in and schema storage, so it must not reach the endpoint as a field.
  it('is not sent as an endpoint field and does not leak into the next call', async () => {
    vi.stubEnv('TERROS_ENV', undefined)
    vi.mocked(loadEndpoints).mockResolvedValue(parseEndpoints(schemaWithParameter('/user/logins', 'userId')))

    await main(['user', 'logins', '--env', 'staging', '--userId', 'U.example'])
    expect(process.env.TERROS_ENV).toBeUndefined()
    expect(call.mock.calls).toEqual([['/user/logins', { userId: 'U.example' }]])

    await main(['--env=alex', 'user', 'logins'])
    expect(process.env.TERROS_ENV).toBeUndefined()
  })

  it('labels direct command errors for staging but preserves production output', async () => {
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      schema('/account/get')
      refreshedSchema('/account/get')
      await main(['--env', 'staging', 'missing'])
      expect(stderr.mock.calls[0]?.[0]).toMatch(/^\[staging\] Unknown command:/)
      stderr.mockClear()
      await main(['--env', 'prod', 'missing'])
      expect(stderr.mock.calls[0]?.[0]).toMatch(/^Unknown command:/)
    } finally {
      stderr.mockRestore()
    }
  })

  it('requires a value', async () => {
    await expect(main(['user', 'logins', '--env'])).rejects.toThrow('--env needs a value')
  })
})

// Built-ins dispatch before endpoint commands, so each case goes through main to prove the built-in never runs.
describe('a built-in an endpoint path lands on', () => {
  it('fails instead of running, naming the endpoint', async () => {
    schema('/auth/login')
    await expect(main(['auth', 'login'])).rejects.toThrow(
      'Endpoint /auth/login collides with the built-in command: terros auth login'
    )
    expect(login).not.toHaveBeenCalled()
  })

  it('fails instead of showing its help', async () => {
    schema('/auth/login')
    await expect(main(['auth', 'login', 'help'])).rejects.toThrow('collides with the built-in command')
    expect(log).not.toHaveBeenCalled()
  })

  it('fails when the colliding paths are rejected by the parser before the tree is built', async () => {
    schema('/mcp', '/mcp/')
    await expect(main(['mcp'])).rejects.toThrow('Endpoints /mcp and /mcp/ both map to the command: terros mcp')
    await expect(main(['mcp', 'help'])).rejects.toThrow('both map to the command: terros mcp')
    expect(log).not.toHaveBeenCalled()
  })

  // Group help and unknown group words load the whole tree; a collision there must not fall back to an empty tree.
  it.each([
    ['/connect/publish', 'connect help'],
    ['/auth/login', 'auth help'],
    ['/auth/login', 'auth nope'],
    ['/connect/publish', 'connect'],
  ])('with %s, fails `terros %s`', async (path, command) => {
    schema(path)
    await expect(main(command.split(' '))).rejects.toThrow(`Endpoint ${path} collides with the built-in command`)
    expect(log).not.toHaveBeenCalled()
  })

  it('fails group help when two endpoints collide', async () => {
    schema('/garden/bed/list', '/garden/bed/list/')
    await expect(main(['auth', 'help'])).rejects.toThrow('both map to the command: terros garden bed list')
    expect(log).not.toHaveBeenCalled()
  })
})

describe('a built-in nothing lands on', () => {
  it('checks Connect commands against only the public schema', async () => {
    schema('/garden/bed/list')
    await main(['connect', 'publish'])
    expect(loadPublicEndpoints).toHaveBeenCalledOnce()
    expect(loadEndpoints).not.toHaveBeenCalled()
  })

  it('runs when the schema cannot be loaded at all', async () => {
    vi.mocked(loadEndpoints).mockRejectedValue(new Error('ENOENT: terros.yml'))
    await main(['auth', 'login'])
    expect(login).toHaveBeenCalledOnce()
  })

  it('lists its group help when the schema cannot be loaded at all', async () => {
    vi.mocked(loadEndpoints).mockRejectedValue(new Error('ENOENT: terros.yml'))
    await main(['auth', 'help'])
    expect(log).toHaveBeenCalledWith(expect.stringContaining('login'))
    expect(process.exitCode).toBeUndefined()
  })

  it('runs when an endpoint lands on a different built-in', async () => {
    schema('/connect/publish', '/garden/bed/list')
    await main(['auth', 'login'])
    expect(login).toHaveBeenCalledOnce()
  })

  // An AI client configured with the removed local server still starts `terros mcp` and reads stdout as its protocol
  // stream, so it must fail with the migration message (stderr, via index.ts) and print nothing to stdout.
  it('fails `terros mcp` with the hosted MCP address and nothing on stdout', async () => {
    schema('/garden/bed/list')
    await expect(main(['mcp'])).rejects.toThrow('https://mcp.terros.com/mcp')
    expect(log).not.toHaveBeenCalled()
  })
})

describe('api call', () => {
  let stderr: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    schema('/account/get')
    vi.mocked(loadOfflineEndpoints).mockResolvedValue(parseEndpoints(spec('/account/get')))
    stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  })

  afterEach(() => stderr.mockRestore())

  it('distinguishes an unknown path from a missing record when HTTP returns Not Found', async () => {
    call.mockRejectedValue(Object.assign(new Error('Not Found'), { status: 404 }))

    await runCli(['api', 'call', '/not-a-real-endpoint'])

    expect(call).toHaveBeenCalledExactlyOnceWith('/not-a-real-endpoint', {})
    expect(stderr.mock.calls).toEqual([
      ['Warning: No endpoint /not-a-real-endpoint in the API schema; run `terros help`. Calling it anyway.'],
      [expect.stringContaining('"code": "not_found"')],
    ])
    expect(process.exitCode).toBe(4)
    expect(log).not.toHaveBeenCalled()
    expect(loadOfflineEndpoints).toHaveBeenCalledOnce()
    expect(loadEndpoints).toHaveBeenCalledOnce()
  })

  it('keeps the invalid-key message as the last plain-text line for the authentication smoke check', async () => {
    call.mockRejectedValue(Object.assign(new Error('Invalid or unauthorized API key'), { status: 403 }))

    await runCli(['api', 'call', '/account/get'])

    expect(stderr).toHaveBeenCalledExactlyOnceWith('Invalid or unauthorized API key')
    expect(process.exitCode).toBe(1)
  })

  it('still calls an unpublished endpoint and keeps its JSON response on stdout', async () => {
    await main(['api', 'call', 'not-a-real-endpoint', '--body', '{"eventId":"Event.example"}'])

    expect(call).toHaveBeenCalledExactlyOnceWith('not-a-real-endpoint', { eventId: 'Event.example' })
    expect(stderr).toHaveBeenCalledExactlyOnceWith(
      'Warning: No endpoint /not-a-real-endpoint in the API schema; run `terros help`. Calling it anyway.'
    )
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toEqual({ ok: true })
    expect(process.exitCode).toBeUndefined()
  })

  it.each(['/account/get', 'account/get'])(
    'preserves a missing-record error for the listed endpoint %s',
    async (path) => {
      call.mockRejectedValue(new TerrosApiError({ type: 'error', error: 'NotFound', message: 'Account not found' }))

      await runCli(['api', 'call', path, '--body', '{"accountId":"Account.example"}'])

      expect(call).toHaveBeenCalledExactlyOnceWith(path, { accountId: 'Account.example' })
      expect(JSON.parse(String(stderr.mock.calls[0]?.[0]))).toEqual({
        type: 'error',
        code: 'not_found',
        message: 'Account not found',
      })
      expect(process.exitCode).toBe(4)
    }
  )

  it('still calls an endpoint when the schema cannot be loaded', async () => {
    vi.mocked(loadEndpoints).mockRejectedValue(new Error('ENOENT: terros.yml'))
    vi.mocked(loadOfflineEndpoints).mockRejectedValue(new Error('ENOENT: terros.yml'))

    await main(['api', 'call', '/not-a-real-endpoint'])

    expect(call).toHaveBeenCalledExactlyOnceWith('/not-a-real-endpoint', {})
    expect(stderr).not.toHaveBeenCalled()
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toEqual({ ok: true })
  })
})

describe('an endpoint command', () => {
  it.each([
    ['InvalidRequest', 'stageIds contains an unknown stage', 'validation', 3],
    ['NotFound', 'Company not found', 'not_found', 4],
    ['NotAuthorized', 'You do not have permission to list companies', 'forbidden', 5],
  ])('maps API %s to a structured %s failure', async (apiCode, message, code, exitCode) => {
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    schema('/account/list')
    call.mockRejectedValue(new TerrosApiError({ type: 'error', error: apiCode, message }))

    await runCli(['account', 'list'])

    const output = JSON.parse(String(stderr.mock.calls[0]?.[0]))
    expect(output).toEqual({
      type: 'error',
      code,
      message: code === 'forbidden' ? `Not permitted for this user: ${message}` : message,
    })
    expect(process.exitCode).toBe(exitCode)
    stderr.mockRestore()
  })

  it('turns permission-filter metadata into a forbidden error instead of incomplete success data', async () => {
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    schema('/account/list')
    call.mockResolvedValue({ type: 'success', accounts: [], total: 0, filteredByPermission: true })

    await main(['account', 'list'])

    expect(JSON.parse(String(stderr.mock.calls[0]?.[0]))).toEqual({
      type: 'error',
      code: 'forbidden',
      message:
        'Not permitted for this user: Results were filtered because this user is not permitted to view all matching records.',
    })
    expect(process.exitCode).toBe(5)
    expect(log).not.toHaveBeenCalled()
    stderr.mockRestore()
  })

  it.each([
    {
      name: 'user list with an unknown company',
      path: '/user/list',
      args: ['user', 'list', '--companyId', 'C.example'],
      properties: { companyId: { type: 'string' } },
      apiCode: 'NotFound',
      message: 'Company not found',
      cliCode: 'not_found',
      exitCode: 4,
    },
    {
      name: 'report kpi with an invalid date',
      path: '/report/kpi',
      args: ['report', 'kpi', '--version', '2', '--filter.startDate', '09/01/2026'],
      properties: {
        version: { type: 'number' },
        filter: { type: 'object', properties: { startDate: { type: 'string' } } },
      },
      apiCode: 'InvalidRequest',
      message: 'filter.startDate must be an ISO 8601 date or UTC epoch number',
      cliCode: 'validation',
      exitCode: 3,
    },
    {
      name: 'team get with an unknown team',
      path: '/team/get',
      args: ['team', 'get', '--teamId', 'Team.example'],
      properties: { teamId: { type: 'string' } },
      apiCode: 'NotFound',
      message: 'Team not found',
      cliCode: 'not_found',
      exitCode: 4,
    },
  ])('reports the API signal for $name', async ({ path, args, properties, apiCode, message, cliCode, exitCode }) => {
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.mocked(loadEndpoints).mockResolvedValue(parseEndpoints(schemaWithParameters(path, properties)))
    call.mockRejectedValue(new TerrosApiError({ type: 'error', error: apiCode, message }))

    await runCli(args)

    expect(JSON.parse(String(stderr.mock.calls[0]?.[0]))).toEqual({
      type: 'error',
      code: cliCode,
      message,
    })
    expect(process.exitCode).toBe(exitCode)
    expect(log).not.toHaveBeenCalled()
    stderr.mockRestore()
  })

  it.each([
    { args: ['event', 'get'], message: 'Missing required parameter(s): --eventId' },
    { args: ['event', 'get', '--eventId', 'not-a-number'], message: 'Parameter --eventId expects a number' },
  ])('reports malformed endpoint flags as usage errors: $message', async ({ args, message }) => {
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.mocked(loadEndpoints).mockResolvedValue(
      parseEndpoints(schemaWithParameters('/event/get', { eventId: { type: 'number' } }, ['eventId']))
    )

    await runCli(args)

    expect(JSON.parse(String(stderr.mock.calls[0]?.[0]))).toEqual({ type: 'error', code: 'usage', message })
    expect(process.exitCode).toBe(2)
    expect(call).not.toHaveBeenCalled()
    stderr.mockRestore()
  })

  it('keeps a leading-zero account match source ID exactly as typed', async () => {
    vi.mocked(loadEndpoints).mockResolvedValue(parseEndpoints(schemaWithParameter('/account/match', 'sourceId')))

    await main(['account', 'match', '--sourceId', '00123'])

    expect(call).toHaveBeenCalledExactlyOnceWith('/account/match', { sourceId: '00123' })
  })

  it('keeps a leading-zero nested account search query exactly as typed', async () => {
    const document = JSON.parse(spec('/account/list'))
    document.paths['/account/list'].post.requestBody.content['application/json'].schema.properties = {
      searchInput: { type: 'object', properties: { query: { type: 'string' } } },
      size: { type: 'number' },
    }
    vi.mocked(loadEndpoints).mockResolvedValue(parseEndpoints(JSON.stringify(document)))

    await main(['account', 'list', '--searchInput.query', '00123', '--size', '5'])

    expect(call).toHaveBeenCalledExactlyOnceWith('/account/list', {
      searchInput: { query: '00123' },
      size: 5,
    })
  })

  it.each([
    'user@example.test',
    'U.smith@example.com',
    'U:smith@example.com',
    'Account.example',
    'external-user-example',
  ])('resolves %s through user/get before requesting sign-ins', async (userId) => {
    const document = JSON.parse(schemaWithParameter('/user/logins', 'userId'))
    document.paths['/user/logins'].post.requestBody.content['application/json'].schema.properties.page = {
      type: 'integer',
    }
    vi.mocked(loadEndpoints).mockResolvedValue(parseEndpoints(JSON.stringify(document)))
    call.mockResolvedValueOnce({ user: { userId: 'U.example' } }).mockResolvedValueOnce({ history: [], page: 2 })

    await main(['user', 'logins', '--userId', userId, '--page', '2'])

    expect(call.mock.calls).toEqual([
      ['/user/get', { userId }],
      ['/user/logins', { userId: 'U.example', page: 2 }],
    ])
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toEqual({ history: [], page: 2 })
  })

  it.each([undefined, 'U.example', 'U:example'])(
    'keeps sign-in lookup without user/get for userId %s',
    async (userId) => {
      vi.mocked(loadEndpoints).mockResolvedValue(parseEndpoints(schemaWithParameter('/user/logins', 'userId')))

      await main(['user', 'logins', ...(userId === undefined ? [] : ['--userId', userId])])

      expect(call.mock.calls).toEqual([['/user/logins', userId === undefined ? {} : { userId }]])
    }
  )

  it('does not request sign-ins for the current user when identifier resolution fails', async () => {
    vi.mocked(loadEndpoints).mockResolvedValue(parseEndpoints(schemaWithParameter('/user/logins', 'userId')))
    call.mockRejectedValueOnce(new Error('User not found'))

    await expect(main(['user', 'logins', '--userId', 'user@example.test'])).rejects.toThrow('User not found')

    expect(call.mock.calls).toEqual([['/user/get', { userId: 'user@example.test' }]])
    expect(log).not.toHaveBeenCalled()
  })

  it.each([
    ['user', 'get', '--userId', 'U.example'],
    ['api', 'call', '/user/get', '--body', '{"userId":"U.example"}'],
  ])('prints readable lastAccess alongside the raw timestamp via %s %s', async (...args) => {
    const originalZone = Settings.defaultZone
    Settings.defaultZone = 'America/Los_Angeles'
    try {
      vi.mocked(loadEndpoints).mockResolvedValue(parseEndpoints(schemaWithParameter('/user/get', 'userId')))
      call.mockResolvedValue({ user: { userId: 'U.example', lastAccess: 1767225600000 } })
      await main(args)
      expect(call).toHaveBeenCalledWith('/user/get', { userId: 'U.example' })
      expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toEqual({
        user: {
          userId: 'U.example',
          lastAccess: 1767225600000,
          lastAccessLocal: {
            iso: '2025-12-31T16:00:00.000-08:00',
            timeZone: 'America/Los_Angeles',
          },
        },
      })
    } finally {
      Settings.defaultZone = originalZone
    }
  })

  // Staff with company:update get presigned write URLs from company/get; printing them would hand out upload access.
  it('prints the response without presigned upload URLs', async () => {
    schema('/company/get')
    const call = vi.fn().mockResolvedValue({
      company: {
        companyId: 'C.example',
        name: 'Acme Solar',
        uploadAvatarUrl: 'https://s3.example.test/a',
        uploadIconUrl: 'https://s3.example.test/i',
      },
    })
    vi.mocked(buildTerrosClient).mockReturnValue({ call } as unknown as ReturnType<typeof buildTerrosClient>)
    await main(['company', 'get'])
    expect(call).toHaveBeenCalledWith('/company/get', expect.anything())
    expect(log).toHaveBeenCalledOnce()
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toEqual({
      company: { companyId: 'C.example', name: 'Acme Solar' },
    })
  })
})

describe('--uploadFile', () => {
  const uploadUrl = 'https://uploads.example.test/avatars/App.example?X-Amz-Signature=placeholder-signature'
  const image = Buffer.from([0x89, 0x50, 0x4e, 0x47])
  let path: string
  let stderr: ReturnType<typeof vi.spyOn>
  const fetch = vi.fn()
  // Formatted as the console prints it, so an Error's cause and stack count too.
  const printed = (): string => [...log.mock.calls, ...stderr.mock.calls].map((args) => format(...args)).join('\n')

  beforeEach(() => {
    path = join(mkdtempSync(join(tmpdir(), 'terros-upload-')), 'logo.png')
    writeFileSync(path, image)
    stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.stubGlobal('fetch', fetch)
    vi.mocked(loadEndpoints).mockResolvedValue(parseEndpoints(schemaWithParameter('/connect/app/update', 'appId')))
    call.mockResolvedValue({ type: 'success', app: { appId: 'App.example', uploadAvatarUrl: uploadUrl } })
  })

  afterEach(() => {
    stderr.mockRestore()
    vi.unstubAllGlobals()
  })

  // The URL grants write access to the image until it expires, so it must reach the PUT and never the terminal.
  it('PUTs the file to the response upload URL without printing it', async () => {
    fetch.mockResolvedValue(new Response(null, { status: 200 }))
    await main(['connect', 'app', 'update', '--appId', 'App.example', '--uploadFile', `uploadAvatarUrl=${path}`])

    expect(call).toHaveBeenCalledWith('/connect/app/update', { appId: 'App.example' })
    expect(fetch).toHaveBeenCalledWith(uploadUrl, {
      method: 'PUT',
      body: new Uint8Array(image),
      headers: { 'Content-Type': 'image/png' },
      redirect: 'error',
    })
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toEqual({ type: 'success', app: { appId: 'App.example' } })
    expect(stderr).toHaveBeenCalledWith(`Uploaded ${path} to uploadAvatarUrl`)
    expect(printed()).not.toContain('uploads.example.test')
  })

  // S3 echoes the signed request in its error body, and a fetch failure's cause can hold the URL; TERROS_DEBUG prints
  // the whole error, cause included.
  it.each([
    ['an HTTP error', () => fetch.mockResolvedValue(new Response(`<Error>${uploadUrl}</Error>`, { status: 403 }))],
    ['a network error', () => fetch.mockRejectedValue(new TypeError('fetch failed', { cause: new Error(uploadUrl) }))],
  ])('fails on %s without printing the URL', async (_, fail) => {
    fail()
    vi.stubEnv('TERROS_DEBUG', '1')
    await runCli(['connect', 'app', 'update', '--appId', 'App.example', '--uploadFile', `uploadAvatarUrl=${path}`])

    expect(process.exitCode).toBe(1)
    expect(printed()).toContain('uploading')
    expect(printed()).not.toContain('uploads.example.test')
  })

  it('asks a read endpoint for its upload URLs, even over --includeUploadUrls false', async () => {
    fetch.mockResolvedValue(new Response(null, { status: 200 }))
    const document = JSON.parse(schemaWithParameter('/connect/app/get', 'appId'))
    document.paths['/connect/app/get'].post.requestBody.content[
      'application/json'
    ].schema.properties.includeUploadUrls = { type: 'boolean' }
    vi.mocked(loadEndpoints).mockResolvedValue(parseEndpoints(JSON.stringify(document)))
    await main([
      'connect',
      'app',
      'get',
      '--appId',
      'App.example',
      '--includeUploadUrls',
      'false',
      '--uploadFile',
      `uploadAvatarUrl=${path}`,
    ])

    expect(call).toHaveBeenCalledWith('/connect/app/get', { includeUploadUrls: true, appId: 'App.example' })
  })
})

describe('API key issuance', () => {
  // Guards against the step-up spreading to other commands (a browser sign-in on every call) or this call going out
  // with the saved login, which the API refuses for key issuance.
  it.each([['/apikey/restricted/add'], ['/apikey/add']])(
    'signs in again for sensitive:manage for %s only and sends that token',
    async (path) => {
      schema(path, '/company/get')
      vi.mocked(signInWithSensitiveScope).mockClear().mockResolvedValue('step-up-token')

      await main(['company', 'get'])
      expect(signInWithSensitiveScope).not.toHaveBeenCalled()
      expect(buildTerrosClient).toHaveBeenLastCalledWith()

      await main(path.split('/').slice(1))
      expect(signInWithSensitiveScope).toHaveBeenCalledOnce()
      expect(buildTerrosClient).toHaveBeenLastCalledWith({ accessToken: 'step-up-token' })
      expect(call).toHaveBeenLastCalledWith(path, expect.anything())
    }
  )

  // Shared staging accepts production tokens anyway, so staff can mint a staging key there; a developer's own stack must
  // never receive a token that is valid against production.
  it('allows the step-up for staging but refuses it for a developer stack', async () => {
    schema('/apikey/add')
    vi.mocked(signInWithSensitiveScope).mockClear().mockResolvedValue('step-up-token')

    await main(['--env', 'staging', 'apikey', 'add'])
    expect(signInWithSensitiveScope).toHaveBeenCalledOnce()
    expect(buildTerrosClient).toHaveBeenLastCalledWith({ accessToken: 'step-up-token' })

    vi.mocked(signInWithSensitiveScope).mockClear()
    vi.mocked(buildTerrosClient).mockClear()
    await expect(main(['--env', 'alex', 'apikey', 'add'])).rejects.toThrow(/TERROS_API_KEY_STAGE_ALEX/)
    expect(signInWithSensitiveScope).not.toHaveBeenCalled()
    expect(buildTerrosClient).not.toHaveBeenCalled()
  })
})

// minimist alone reads `--longitude -124.5` as the short flags -1, -2 and -4, so a map query failed as unknown flags.
describe('--help and -h', () => {
  const printed = async (argv: string[]): Promise<unknown[][]> => {
    log.mockClear()
    await main(argv)
    expect(process.exitCode).toBeUndefined()
    return log.mock.calls
  }

  it.each(['help', '--help'])(
    'shows schema tag descriptions so appointment lookups find calendar events instead of team meetings (%s)',
    async (help) => {
      const calendar =
        'Calendar events (appointments) for users, and the external calendars (Google or Microsoft) their events sync to.'
      const meeting =
        'Create and manage team meetings, occurrences, check-ins, attendance history, and reminders; use `calendar event` for customer appointments (consultations, sits, comebacks).'
      const document = JSON.parse(spec('/calendar/event/list', '/meeting/list', '/garden/bed/list'))
      document.tags = [
        { name: 'Calendar', description: calendar },
        { name: 'Meeting', description: meeting },
        { name: 'Garden' },
        { name: 'Unused', description: 'No command paths use this tag.' },
      ]
      document.paths['/calendar/event/list'].post.tags = ['Calendar']
      document.paths['/meeting/list'].post.tags = ['Meeting']
      document.paths['/garden/bed/list'].post.tags = ['Garden']
      vi.mocked(loadEndpoints).mockResolvedValue(parseEndpoints(JSON.stringify(document)))

      const output = (await printed([help]))[0]?.[0]
      expect(output).toContain(`  calendar  ${calendar}\n`)
      expect(output).toContain(`  meeting  ${meeting}\n`)
      expect(output).toContain('  garden\n')
      expect(output).not.toContain('Unused')
      expect((await printed(['meeting', 'help']))[0]?.[0]).toContain(
        `usage: terros meeting <subcommand> [parameters]\n\n${meeting}\n\nSubcommands:\n  list`
      )
      expect((await printed(['calendar', 'event', 'help']))[0]?.[0]).not.toContain(calendar)
      expect(call).not.toHaveBeenCalled()
    }
  )

  it.each([['--help'], ['-h']])('print the same help as `help` on a nested subcommand: %s', async (flag) => {
    schema('/garden/bed/list')
    const help = await printed(['garden', 'bed', 'list', 'help'])

    expect(help[0]?.[0]).toContain('usage: terros garden bed list [parameters]')
    expect(await printed(['garden', 'bed', 'list', flag])).toEqual(help)
    expect(await printed(['garden', flag, 'bed', 'list', '--size', '5'])).toEqual(help)
    expect(call).not.toHaveBeenCalled()
  })

  it('show a built-in command its help instead of running it', async () => {
    schema()
    const help = await printed(['auth', 'login', 'help'])

    expect(await printed(['auth', 'login', '--help'])).toEqual(help)
    expect(login).not.toHaveBeenCalled()
  })
})

describe('the example in endpoint help', () => {
  const example = {
    searchInput: {
      stageIds: ['S.123'],
      zipCode: '02134',
      tag: '-h',
      lastActionDate: { gte: 1767225600000 },
      grouping: { by: 'team' },
    },
    note: "it's a test",
  }
  const endpoint = (): Endpoint | undefined =>
    parseEndpoints(
      JSON.stringify({
        openapi: '3.1.1',
        paths: {
          '/garden/bed/list': {
            post: {
              summary: 'List beds',
              requestBody: {
                content: {
                  'application/json': {
                    example,
                    schema: {
                      type: 'object',
                      properties: {
                        note: { type: 'string' },
                        searchInput: {
                          type: 'object',
                          properties: {
                            stageIds: { type: 'array', items: { type: 'string' } },
                            zipCode: { type: 'string' },
                            tag: { type: 'string' },
                            lastActionDate: { type: 'object', properties: { gte: { type: 'number' } } },
                            grouping: {
                              anyOf: [
                                { type: 'object', properties: { by: { type: 'string' } } },
                                { type: 'object', properties: { size: { type: 'number' } } },
                              ],
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        components: { schemas: {} },
      })
    ).garden?.['bed list']

  // A zip code minimist would read as the number 2134, a value minimist or the help check would take as a flag, or a
  // union only JSON can carry, would otherwise be shown as a command that sends a different request.
  it('sends exactly the documented request body', () => {
    const bed = endpoint()
    if (!bed) throw new Error('missing endpoint')
    const args = getExampleArguments(bed, bed.examples?.[0]?.value)

    expect(args).toBeDefined()
    expect(buildEndpointInput(bed, parseArgv(args ?? []))).toEqual(example)
    expect(args).toContain('--searchInput.tag=-h')
  })

  // An operation documenting two ways to call it, such as checking yourself and checking another user, showed only the
  // first, so help never showed the second.
  it('shows every named example it can reproduce, labeled, and leaves out one it cannot', async () => {
    const document = JSON.parse(spec('/garden/bed/check'))
    const body = document.paths['/garden/bed/check'].post.requestBody.content['application/json']
    body.schema.properties = { bedId: { type: 'string' }, userId: { type: 'string' } }
    body.examples = {
      'Check yourself': { value: { bedId: 'Bed.example' } },
      'Check another\nuser': { value: { bedId: 'Bed.example', userId: 'U.example' } },
      'Unknown field': { value: { bedId: 'Bed.example', size: 4 } },
    }
    vi.mocked(loadEndpoints).mockImplementation(async () => parseEndpoints(JSON.stringify(document)))
    vi.mocked(loadPublicEndpoints).mockImplementation(async () => parseEndpoints(JSON.stringify(document)))
    log.mockClear()

    await main(['garden', 'bed', 'check', 'help'])

    expect(String(log.mock.calls[0]?.[0])).toContain(
      [
        'Examples:',
        '  # Check yourself',
        '  terros garden bed check --bedId Bed.example',
        '  # Check another user',
        '  terros garden bed check --bedId Bed.example --userId U.example',
        '',
      ].join('\n')
    )
  })

  it('is left out when a field of the example has no parameter', () => {
    const bed = endpoint()
    if (!bed) throw new Error('missing endpoint')

    expect(getExampleArguments(bed, { ...example, unknownField: 1 })).toBeUndefined()
  })
})

describe('parseArgv', () => {
  it.each([
    ['-124.5', -124.5],
    ['-3', -3],
    ['-.5', -0.5],
    ['-1e-3', -0.001],
  ])('reads %s after a long flag as its value', (value, expected) => {
    expect(parseArgv(['area', 'list', '--boundingBox.top.longitude', value, '--limit', '5'])).toEqual({
      _: ['area', 'list'],
      boundingBox: { top: { longitude: expected } },
      limit: 5,
    })
  })

  it('leaves `--flag=value`, short flags and words after `--` as minimist reads them', () => {
    expect(parseArgv(['--a=-1', '-2', '-v', '-3', '--', '--b', '-4'])).toEqual({
      _: ['--b', '-4'],
      a: -1,
      2: true,
      v: true,
      3: true,
    })
  })
})

describe('extra words after an array flag', () => {
  let stderr: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const endpoints = parseEndpoints(
      schemaWithParameter('/search', 'scopes', { type: 'array', items: { type: 'string' } })
    )
    vi.mocked(loadEndpoints).mockResolvedValue(endpoints)
    vi.mocked(loadEndpointsAfterRefresh).mockResolvedValue({ endpoints, schemaStatus: 'available' })
  })

  afterEach(() => stderr.mockRestore())

  it.each([
    ['--scopes', 'Calendar', 'Account'],
    ['--scopes=Calendar', 'Account'],
    ['--scopes', 'Calendar', 'Account', 'Note', '--size', '5'],
  ])('suggests one comma-separated argument instead of an unknown command for %j', async (...args) => {
    await main(['search', ...args])

    const values = args.includes('Note') ? 'Calendar,Account,Note' : 'Calendar,Account'
    expect(stderr).toHaveBeenCalledExactlyOnceWith(`--scopes takes comma-separated values; pass --scopes ${values}`)
    expect(loadEndpointsAfterRefresh).not.toHaveBeenCalled()
    expect(call).not.toHaveBeenCalled()
    expect(process.exitCode).toBe(2)
  })

  it('uses the schema flag name and preserves quotes and numeric-looking words', async () => {
    vi.mocked(loadEndpoints).mockResolvedValue(
      parseEndpoints(schemaWithParameter('/garden/bed/list', 'tags', { type: 'array', items: { type: 'string' } }))
    )
    await main(['garden', 'bed', 'list', '--tags', '001', 'a"b', "it's"])

    expect(stderr).toHaveBeenCalledExactlyOnceWith(
      `--tags takes comma-separated values; pass --tags '001,a"b,it'\\''s'`
    )
    expect(call).not.toHaveBeenCalled()
    expect(process.exitCode).toBe(2)
  })

  it.each([
    [['Calendar', 'Account'], 'Calendar,Account', ''],
    [['Calendar', 'Unknown', 'Other'], 'Calendar', '. Invalid values: Unknown, Other'],
    [['Calendar,Account', 'Unknown'], 'Calendar,Account', '. Invalid values: Unknown'],
    [['Unknown', 'Other'], '', '. Invalid values: Unknown, Other'],
    [['"Calendar"', 'Account'], `'"Calendar",Account'`, ''],
    [['Calendar', '"Account"'], `'Calendar,"Account"'`, ''],
    [['"Calendar",Account', '"Unknown"'], `'"Calendar",Account'`, '. Invalid values: "Unknown"'],
  ])('lists enum choices and identifies invalid array items for %j', async (values, suggestion, invalid) => {
    const document = JSON.parse(
      schemaWithParameter('/search', 'scopes', {
        type: 'array',
        items: { $ref: '#/components/schemas/Scope' },
      })
    )
    document.components.schemas.Scope = {
      anyOf: [
        { type: 'string', const: 'Calendar' },
        { type: 'string', const: 'Account' },
      ],
    }
    vi.mocked(loadEndpoints).mockResolvedValue(parseEndpoints(JSON.stringify(document)))

    await main(['search', '--scopes', ...values])

    expect(stderr).toHaveBeenCalledExactlyOnceWith(
      `--scopes takes comma-separated values${suggestion ? `; pass --scopes ${suggestion}` : ''}. Allowed values: Calendar, Account${invalid}`
    )
    expect(loadEndpointsAfterRefresh).not.toHaveBeenCalled()
    expect(call).not.toHaveBeenCalled()
    expect(process.exitCode).toBe(2)

    if (!invalid) {
      await main(['search', '--scopes', values.join(',')])

      expect(call).toHaveBeenCalledWith('/search', { scopes: ['Calendar', 'Account'] })
    }
  })

  it.each([
    ['missing', '--scopes', 'Calendar', 'Account'],
    ['search', 'missing', '--scopes', 'Calendar', 'Account'],
    ['search', '--query', 'Calendar', 'Account'],
    ['search', '--scopes', 'Calendar', '--query', 'example', 'Account'],
    ['search', '--scopes', '["Calendar"]', 'Account'],
    ['search', '--', '--scopes', 'Calendar', 'Account'],
  ])('keeps the unknown-command message when words do not follow an array flag: %j', async (...args) => {
    await main(args)

    const words = parseArgv(args)._.join(' ')
    expect(stderr).toHaveBeenCalledExactlyOnceWith(
      `Unknown command: terros ${words}. The refreshed API schema does not include it; check whether the endpoint is deployed and available to your account. For a manual schema retry, run \`terros api refresh\`; to call an endpoint the schema does not list, run \`terros api call /${words.replaceAll(' ', '/')}\`.`
    )
    expect(loadEndpointsAfterRefresh).toHaveBeenCalledOnce()
    expect(call).not.toHaveBeenCalled()
    expect(process.exitCode).toBe(2)
  })

  it('still sends a JSON array to the endpoint', async () => {
    await main(['search', '--scopes', '["Calendar","Account"]'])

    expect(call).toHaveBeenCalledWith('/search', { scopes: ['Calendar', 'Account'] })
    expect(stderr).not.toHaveBeenCalled()
    expect(process.exitCode).toBeUndefined()
  })

  it('sends the suggested comma form as an array', async () => {
    await main(['search', '--scopes', 'Calendar,Account'])

    expect(call).toHaveBeenCalledWith('/search', { scopes: ['Calendar', 'Account'] })
    expect(stderr).not.toHaveBeenCalled()
    expect(process.exitCode).toBeUndefined()
  })

  it.each([
    {
      name: 'string items with shell quoting',
      items: { type: 'string' },
      words: ['001', "it's"],
      expected: ['001', "it's"],
      suggestion: `--values '001,it'\\''s'`,
    },
    {
      name: 'negative numbers after a separate flag',
      items: { type: 'number' },
      words: ['-1', '2'],
      expected: [-1, 2],
      suggestion: '--values=-1,2',
    },
    {
      name: 'negative numbers after an assigned flag',
      items: { type: 'number' },
      words: ['-1', '-2', '3'],
      assigned: true,
      expected: [-1, -2, 3],
      suggestion: '--values=-1,-2,3',
    },
    {
      name: 'enum choices beginning with a dash',
      items: { type: 'string', enum: ['-Calendar', 'Account'] },
      words: ['-Calendar', 'Unknown', 'Account'],
      assigned: true,
      expected: ['-Calendar', 'Account'],
      suggestion: '--values=-Calendar,Account',
    },
    {
      name: 'a numeric-looking enum choice after invalid entries are omitted',
      items: { type: 'string', enum: ['001', 'Account'] },
      words: ['001', 'Unknown'],
      expected: ['001'],
      suggestion: `--values '"001"'`,
    },
    {
      name: 'an already JSON-quoted numeric-looking enum choice',
      items: { type: 'string', enum: ['001', 'Account'] },
      words: ['"001"', 'Unknown'],
      expected: ['001'],
      suggestion: `--values '"001"'`,
    },
    {
      name: 'numeric-looking enum choices supplied as comma entries',
      items: { type: 'string', enum: ['001', '1e3'] },
      words: ['001,1e3', 'Unknown'],
      expected: ['001', '1e3'],
      suggestion: `--values '"001","1e3"'`,
    },
    {
      name: 'enum items with an invalid entry',
      items: { type: 'string', enum: ['Calendar', 'Account'] },
      words: ['Calendar', 'Unknown', 'Account'],
      expected: ['Calendar', 'Account'],
      suggestion: '--values Calendar,Account',
    },
    {
      name: 'coordinate objects with commas inside each item',
      items: {
        type: 'object',
        properties: { latitude: { type: 'number' }, longitude: { type: 'number' } },
        required: ['latitude', 'longitude'],
      },
      words: ['{"latitude":1,"longitude":2}', '{"latitude":3,"longitude":4}'],
      expected: [
        { latitude: 1, longitude: 2 },
        { latitude: 3, longitude: 4 },
      ],
      suggestion: `--values '[{"latitude":1,"longitude":2},{"latitude":3,"longitude":4}]'`,
    },
    {
      name: 'nested arrays',
      items: { type: 'array', items: { type: 'number' } },
      words: ['[1,2]', '[3,4]'],
      expected: [
        [1, 2],
        [3, 4],
      ],
      suggestion: `--values '[[1,2],[3,4]]'`,
    },
  ])('replays the suggested correction through the shell and parser for $name', async (example) => {
    vi.mocked(loadEndpoints).mockResolvedValue(
      parseEndpoints(schemaWithParameter('/search', 'values', { type: 'array', items: example.items }))
    )
    const input =
      'assigned' in example
        ? [`--values=${example.words[0]}`, ...example.words.slice(1)]
        : ['--values', ...example.words]
    await main(['search', ...input])

    const message = String(stderr.mock.calls[0]?.[0])
    const suggestion = message.split('; pass ')[1]?.split('. Allowed values:')[0]
    expect(suggestion).toBe(example.suggestion)
    expect(call).not.toHaveBeenCalled()
    const argv = execFileSync('bash', ['-c', `printf '%s\\0' ${suggestion}`], { encoding: 'utf8' })
      .split('\0')
      .slice(0, -1)

    process.exitCode = undefined
    stderr.mockClear()
    await main(['search', ...argv])

    expect(call).toHaveBeenCalledExactlyOnceWith('/search', { values: example.expected })
    expect(stderr).not.toHaveBeenCalled()
    expect(process.exitCode).toBeUndefined()
  })
})

it('shows schema-derived array syntax and enum choices beside each array parameter', async () => {
  const document = JSON.parse(spec('/search'))
  document.components.schemas.Scope = { type: 'string', enum: ['Calendar', 'Account'] }
  document.paths['/search'].post.requestBody.content['application/json'].schema = {
    type: 'object',
    properties: {
      scopes: { type: 'array', items: { $ref: '#/components/schemas/Scope' } },
      tags: { type: 'array', items: { type: 'string' } },
      searchInput: {
        type: 'object',
        properties: {
          coordinates: {
            type: 'array',
            items: {
              type: 'object',
              properties: { latitude: { type: 'number' }, longitude: { type: 'number' } },
            },
          },
        },
      },
    },
  }
  vi.mocked(loadEndpoints).mockResolvedValue(parseEndpoints(JSON.stringify(document)))

  await main(['search', 'help'])

  const help = String(log.mock.calls[0]?.[0])
  const scopes = help.split('  --scopes\n')[1]?.split('\n\n')[0]
  expect(scopes).toContain(
    'Comma-separated (Calendar,Account), a shell-quoted JSON array, or a repeated flag (--scopes Calendar --scopes Account)'
  )
  expect(scopes).toContain('allowed      Calendar, Account')
  const tags = help.split('  --tags\n')[1]?.split('\n\n')[0]
  expect(tags).toContain('repeated flag (--tags a --tags b)')
  expect(tags).not.toContain('allowed')
  const coordinates = help.split('  --searchInput.coordinates\n')[1]?.split('\n\n')[0]
  expect(coordinates).toContain("JSON array (shell-quoted): --searchInput.coordinates '[...]'")
  expect(coordinates).not.toContain('Comma-separated')
  expect(call).not.toHaveBeenCalled()
})

it.each([
  { name: 'numbers', items: { type: 'number' }, expected: [1, 2] },
  { name: 'integers', items: { type: 'integer' }, expected: [1, 2] },
  { name: 'booleans', items: { type: 'boolean' }, expected: [true, false] },
  { name: 'nulls', items: { type: 'null' }, expected: [null, null] },
  { name: 'strings', items: { type: 'string' }, expected: ['a', 'b'] },
  {
    name: 'scalar unions',
    items: { anyOf: [{ type: 'number' }, { type: 'boolean' }] },
    expected: [1, 2],
  },
  {
    name: 'numeric-looking string enum choices',
    items: { type: 'string', enum: ['001', '1e3'] },
    expected: ['001', '1e3'],
  },
  {
    name: 'negative and hexadecimal string enum choices',
    items: { type: 'string', enum: ['-001', '0x10'] },
    expected: ['-001', '0x10'],
  },
  {
    name: 'a single numeric-looking string enum choice',
    items: { type: 'string', enum: ['001'] },
    expected: ['001'],
  },
  {
    name: 'numeric-looking and ordinary string enum choices',
    items: { type: 'string', enum: ['001', 'Account'] },
    expected: ['001', 'Account'],
  },
  {
    name: 'enum choices beginning with a dash',
    items: { type: 'string', enum: ['-Calendar', 'Account'] },
    expected: ['-Calendar', 'Account'],
  },
])('help examples replay as valid arrays of $name', async ({ items, expected }) => {
  vi.mocked(loadEndpoints).mockResolvedValue(
    parseEndpoints(schemaWithParameter('/search', 'values', { type: 'array', items }))
  )

  await main(['search', 'help'])

  const help = String(log.mock.calls[0]?.[0])
  const comma = help.match(/Comma-separated \((.*?)\), a shell-quoted JSON array/)?.[1]
  const repeated = help.match(/repeated flag \((.*?)\)/)?.[1]
  expect(comma).toBeDefined()
  expect(repeated).toBeDefined()
  for (const suggestion of [`--values=${comma}`, repeated]) {
    const argv = execFileSync('bash', ['-c', `printf '%s\\0' ${suggestion}`], { encoding: 'utf8' })
      .split('\0')
      .slice(0, -1)

    call.mockClear()
    // oxlint-disable-next-line no-await-in-loop -- Each replay must finish before the shared request mock is cleared.
    await main(['search', ...argv])

    expect(call).toHaveBeenCalledExactlyOnceWith('/search', { values: expected })
  }
})

it('reports that an endpoint is absent after a successful schema refresh', async () => {
  schema('/company/list')
  refreshedSchema('/company/list')

  await main(['company', 'missing'])

  expect(clearOpenApiCache).toHaveBeenCalledOnce()
  expect(process.exitCode).toBe(2)
})

it.each([
  {
    words: ['company', 'list'],
    visiblePaths: ['/company/update'],
    staffPaths: ['/company/list', '/company/update'],
  },
  { words: ['feature'], visiblePaths: ['/company/update'], staffPaths: ['/feature/list', '/company/update'] },
])('reports a staff command hidden while impersonating as forbidden, not unknown: $words', async (testCase) => {
  const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  vi.stubEnv('TERROS_IMPERSONATE', 'U.example')
  schema(...testCase.visiblePaths)
  refreshedSchema(...testCase.visiblePaths)
  vi.mocked(loadStaffEndpoints).mockResolvedValue(parseEndpoints(spec(...testCase.staffPaths)))

  await main(testCase.words)

  expect(JSON.parse(String(stderr.mock.calls[0]?.[0]))).toEqual({
    type: 'error',
    code: 'forbidden',
    message: `Command \`terros ${testCase.words.join(' ')}\` is not permitted for this user.`,
  })
  expect(process.exitCode).toBe(5)
  expect(log).not.toHaveBeenCalled()
  stderr.mockRestore()
})

it('retries a newly available endpoint once after refreshing the schema', async () => {
  schema('/company/list')
  refreshedSchema('/company/list', '/garden/bed/list')

  await main(['garden', 'bed', 'list'])

  expect(call).toHaveBeenCalledWith('/garden/bed/list', {})
  expect(clearOpenApiCache).toHaveBeenCalledOnce()
  expect(process.exitCode).toBeUndefined()
})

it('refreshes and retries when an endpoint gains a parameter', async () => {
  schema('/garden/bed/list')
  vi.mocked(loadEndpointsAfterRefresh).mockResolvedValue({
    endpoints: parseEndpoints(schemaWithParameter('/garden/bed/list', 'newFilter')),
    schemaStatus: 'available',
  })

  await main(['garden', 'bed', 'list', '--newFilter', 'active'])

  expect(call).toHaveBeenCalledWith('/garden/bed/list', { newFilter: 'active' })
  expect(clearOpenApiCache).toHaveBeenCalledOnce()
  expect(process.exitCode).toBeUndefined()
})

describe('unknown endpoint flags', () => {
  let stderr: ReturnType<typeof vi.spyOn>
  const errorOutput = (): string => stderr.mock.calls.map((args: unknown[]) => args.join(' ')).join('\n')

  beforeEach(() => {
    stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  })

  afterEach(() => stderr.mockRestore())

  it.each(['eventid', 'EVENTID', 'evntId', 'eventIdd', 'eventXd'])(
    'rejects --%s with the real flag instead of schema-refresh advice',
    async (flag) => {
      const endpoints = parseEndpoints(schemaWithParameter('/event/get', 'eventId'))
      vi.mocked(loadEndpoints).mockResolvedValue(endpoints)
      vi.mocked(loadEndpointsAfterRefresh).mockResolvedValue({ endpoints, schemaStatus: 'available' })

      await main(['event', 'get', `--${flag}`, 'Event.example'])

      expect(errorOutput()).toContain(`Unknown parameter(s): --${flag}`)
      expect(errorOutput()).toContain('Did you mean --eventId?')
      expect(errorOutput()).not.toContain('schema')
      expect(errorOutput()).not.toContain('api refresh')
      expect(loadEndpointsAfterRefresh).toHaveBeenCalledOnce()
      expect(call).not.toHaveBeenCalled()
      expect(process.exitCode).toBe(2)

      process.exitCode = undefined
      stderr.mockClear()
      await main(['event', 'get', '--eventId', 'Event.example'])

      expect(call).toHaveBeenCalledExactlyOnceWith('/event/get', { eventId: 'Event.example' })
      expect(stderr).not.toHaveBeenCalled()
      expect(process.exitCode).toBeUndefined()
    }
  )

  it('suggests the correctly cased flag when the endpoint is only found after refresh', async () => {
    schema('/company/list')
    vi.mocked(loadEndpointsAfterRefresh).mockResolvedValue({
      endpoints: parseEndpoints(schemaWithParameter('/event/get', 'eventId')),
      schemaStatus: 'available',
    })

    await main(['event', 'get', '--eventid', 'Event.example'])

    expect(errorOutput()).toContain('Did you mean --eventId?')
    expect(errorOutput()).not.toContain('api refresh')
    expect(loadEndpointsAfterRefresh).toHaveBeenCalledOnce()
    expect(call).not.toHaveBeenCalled()
    expect(process.exitCode).toBe(2)
  })

  it('accepts a newly added parameter even when it resembles a cached flag', async () => {
    vi.mocked(loadEndpoints).mockResolvedValue(parseEndpoints(schemaWithParameter('/event/get', 'eventId')))
    vi.mocked(loadEndpointsAfterRefresh).mockResolvedValue({
      endpoints: parseEndpoints(schemaWithParameter('/event/get', 'eventIds')),
      schemaStatus: 'available',
    })

    await main(['event', 'get', '--eventIds', 'Event.example'])

    expect(loadEndpointsAfterRefresh).toHaveBeenCalledOnce()
    expect(call).toHaveBeenCalledExactlyOnceWith('/event/get', { eventIds: 'Event.example' })
    expect(stderr).not.toHaveBeenCalled()
    expect(process.exitCode).toBeUndefined()
  })

  it('suggests a flag added by refresh without blaming the refreshed schema', async () => {
    schema('/event/get')
    vi.mocked(loadEndpointsAfterRefresh).mockResolvedValue({
      endpoints: parseEndpoints(schemaWithParameter('/event/get', 'eventId')),
      schemaStatus: 'available',
    })

    await main(['event', 'get', '--eventid', 'Event.example'])

    expect(errorOutput()).toContain('Did you mean --eventId?')
    expect(errorOutput()).not.toContain('schema')
    expect(errorOutput()).not.toContain('api refresh')
    expect(call).not.toHaveBeenCalled()
    expect(process.exitCode).toBe(2)
  })

  it.each(['available', 'failed'] as const)(
    'keeps schema-refresh advice for an unmatched flag when refresh is %s',
    async (schemaStatus) => {
      const endpoints = parseEndpoints(schemaWithParameter('/event/get', 'eventId'))
      vi.mocked(loadEndpoints).mockResolvedValue(endpoints)
      vi.mocked(loadEndpointsAfterRefresh).mockResolvedValue({ endpoints, schemaStatus })

      await main(['event', 'get', '--unsupported', 'example'])

      expect(errorOutput()).toContain('Unknown parameter(s): --unsupported')
      expect(errorOutput()).toContain('terros api refresh')
      expect(errorOutput()).not.toContain('Did you mean')
      expect(loadEndpointsAfterRefresh).toHaveBeenCalledOnce()
      expect(call).not.toHaveBeenCalled()
      expect(process.exitCode).toBe(2)
    }
  )
})

it('reuses stdin input when refreshing for a new parameter', async () => {
  schema('/garden/bed/list')
  vi.mocked(loadEndpointsAfterRefresh).mockResolvedValue({
    endpoints: parseEndpoints(schemaWithParameter('/garden/bed/list', 'newFilter')),
    schemaStatus: 'available',
  })
  vi.mocked(readInputFile).mockImplementationOnce((params) => {
    const { inputFile, ...flags } = params
    expect(inputFile).toBe('-')
    return { params: flags, base: { preserved: 'stdin value' } }
  })

  await main(['garden', 'bed', 'list', '--inputFile', '-', '--newFilter', 'active'])

  expect(readInputFile).toHaveBeenCalledOnce()
  expect(call).toHaveBeenCalledWith('/garden/bed/list', {
    preserved: 'stdin value',
    newFilter: 'active',
  })
  expect(clearOpenApiCache).toHaveBeenCalledOnce()
  expect(process.exitCode).toBeUndefined()
})

it('reports an unsupported parameter after discovering an endpoint without refreshing twice', async () => {
  schema('/company/list')
  refreshedSchema('/company/list', '/garden/bed/list')

  await main(['garden', 'bed', 'list', '--unsupported', 'active'])

  expect(loadEndpointsAfterRefresh).toHaveBeenCalledOnce()
  expect(clearOpenApiCache).toHaveBeenCalledOnce()
  expect(call).not.toHaveBeenCalled()
  expect(process.exitCode).toBe(2)
})

it('does not execute an unknown command when the schema could not be refreshed', async () => {
  schema('/company/list')
  vi.mocked(loadEndpointsAfterRefresh).mockResolvedValue({
    endpoints: parseEndpoints(spec('/company/list')),
    schemaStatus: 'failed',
  })
  await main(['company', 'missing'])

  expect(loadEndpointsAfterRefresh).toHaveBeenCalledOnce()
  expect(call).not.toHaveBeenCalled()
  expect(process.exitCode).toBe(2)
})

it('does not refresh the schema for a typo in a built-in subcommand', async () => {
  schema('/company/list')

  await main(['auth', 'logn'])

  expect(clearOpenApiCache).not.toHaveBeenCalled()
})

it('does not refresh for a likely typo in a built-in subcommand', async () => {
  schema('/company/list')

  await main(['api', 'refesh'])

  expect(clearOpenApiCache).not.toHaveBeenCalled()
  expect(loadEndpointsAfterRefresh).not.toHaveBeenCalled()
})

it('refreshes for a new API endpoint under a built-in group', async () => {
  schema('/company/list')
  refreshedSchema('/company/list', '/api/foo')

  await main(['api', 'foo'])

  expect(call).toHaveBeenCalledWith('/api/foo', {})
  expect(clearOpenApiCache).toHaveBeenCalledOnce()
})

it('refreshes a missing command in a known API subtree even when its name resembles a built-in', async () => {
  schema('/api/logs/list')
  refreshedSchema('/api/logs/list', '/api/logs/get')

  await main(['api', 'logs', 'get'])

  expect(call).toHaveBeenCalledWith('/api/logs/get', {})
  expect(clearOpenApiCache).toHaveBeenCalledOnce()
  expect(process.exitCode).toBeUndefined()
})

it('lets api refresh recover from a stale endpoint collision', async () => {
  schema('/api/refresh')
  refreshedSchema('/api/refresh')

  await main(['api', 'refresh'])

  expect(loadEndpointsAfterRefresh).toHaveBeenCalledOnce()
  expect(clearOpenApiCache).toHaveBeenCalledOnce()
})

describe('acting as a customer', () => {
  let stderr: ReturnType<typeof vi.spyOn>
  const errorOutput = (): string => stderr.mock.calls.map((args: unknown[]) => args.join(' ')).join('\n')
  const asStaff = (): unknown => vi.mocked(loadInternalSchemaWithStatus).mockResolvedValue({ status: 'available' })
  const notFound = new TerrosApiError({ type: 'error', error: 'NotFound', message: 'Area not found' })

  beforeEach(() => {
    stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  })

  afterEach(() => stderr.mockRestore())

  // A guessed impersonation flag can never become valid, so sending the caller to `api refresh` only hides the fix.
  it.each(['impersonate', 'as', 'asUser', 'user', 'companyId'])(
    'answers --%s with TERROS_IMPERSONATE instead of a schema refresh',
    async (flag) => {
      vi.mocked(loadEndpoints).mockImplementation(async () =>
        parseEndpoints(schemaWithParameter('/account/get', 'accountId'))
      )

      await main(['account', 'get', '--accountId', 'Account.example', `--${flag}`, 'C.example'])

      expect(errorOutput()).toContain('TERROS_IMPERSONATE=<userId>')
      expect(errorOutput()).not.toContain('api refresh')
      expect(loadEndpointsAfterRefresh).not.toHaveBeenCalled()
      expect(call).not.toHaveBeenCalled()
      expect(process.exitCode).toBe(2)
    }
  )

  // A staff caller read another company's NotFound as "the record does not exist".
  it.each([
    ['NotFound', 'Area not found', 'not_found', 4],
    ['NotAuthorized', 'You do not have permission to view this account.', 'forbidden', 5],
    ['InvalidRequest', 'Unauthorized workflow IDs: WF.example', 'validation', 3],
  ])('tells staff acting as themselves that a %s may be another company', async (code, message, cliCode, exitCode) => {
    asStaff()
    schema('/area/get')
    call.mockRejectedValue(new TerrosApiError({ type: 'error', error: code, message }))

    await main(['area', 'get'])

    expect(errorOutput()).toContain(`"code": "${cliCode}"`)
    expect(errorOutput()).toContain(message)
    expect(errorOutput()).toContain('TERROS_IMPERSONATE=<userId>')
    expect(log).not.toHaveBeenCalled()
    expect(process.exitCode).toBe(exitCode)
  })

  it('leaves stdout JSON unchanged when it hints at an empty list', async () => {
    asStaff()
    schema('/area/list')
    call.mockResolvedValue({ type: 'success', areas: [], total: 0 })

    await main(['area', 'list'])

    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toEqual({ type: 'success', areas: [], total: 0 })
    expect(errorOutput()).toContain('TERROS_IMPERSONATE=<userId>')
  })

  // An impersonating or customer caller already reads the right company; a hint would send them chasing nothing.
  it.each([
    ['impersonating', 'available', 'U.example'],
    ['not staff', 'unavailable', ''],
  ])('prints no hint while %s', async (_, status, impersonate) => {
    vi.mocked(loadInternalSchemaWithStatus).mockResolvedValue({ status: status as 'available' | 'unavailable' })
    vi.stubEnv('TERROS_IMPERSONATE', impersonate)
    schema('/area/get', '/area/list')

    call.mockRejectedValue(notFound)
    await expect(main(['area', 'get'])).rejects.toBe(notFound)
    call.mockResolvedValue({ type: 'success', areas: [], total: 0 })
    await main(['area', 'list'])

    expect(stderr).not.toHaveBeenCalled()
  })

  // A match or a validation error is a real answer, not a company-scope miss.
  it.each([
    ['a matched record', { type: 'success', account: { accountId: 'Account.example' }, additionalMatches: [] }],
    ['a non-empty list', { type: 'success', areas: [{ areaId: 'Area.example' }], total: 1 }],
  ])('prints no hint for %s', async (_, response) => {
    asStaff()
    schema('/area/list')
    call.mockResolvedValue(response)

    await main(['area', 'list'])

    expect(stderr).not.toHaveBeenCalled()
  })

  it('rethrows an unrelated failure without a hint', async () => {
    asStaff()
    schema('/area/get')
    const invalid = new TerrosApiError({ type: 'error', error: 'InvalidRequest', message: 'areaId is required' })
    call.mockRejectedValue(invalid)

    await expect(main(['area', 'get'])).rejects.toBe(invalid)
    expect(stderr).not.toHaveBeenCalled()
  })

  it.each([['help'], ['whoami', 'help']])('names TERROS_IMPERSONATE in `terros %s`', async (...words) => {
    schema('/area/get')
    await main(words)
    expect(log.mock.calls.join('\n')).toContain('TERROS_IMPERSONATE=<userId>')
  })
})

it.each([
  ['whoami', '--version'],
  ['whoami', '--version', 'extra'],
  ['whoami', '-v', 'extra'],
  ['--version', 'extra', 'whoami'],
  ['--env', 'staging', 'whoami', '-v', 'extra'],
])('prints version before dispatching %j', async (...args) => {
  await main(args)
  expect(log).toHaveBeenCalledExactlyOnceWith(packageJson.version)
  expect(loadEndpoints).not.toHaveBeenCalled()
  expect(loadEndpointsAfterRefresh).not.toHaveBeenCalled()
  expect(buildTerrosClient).not.toHaveBeenCalled()
})

describe('--version on an endpoint whose request has a version field', () => {
  const versionField = { type: 'number', const: 2 }

  // Help for such endpoints tells callers to pass `--version 2`; printing the CLI version instead returned no data.
  it.each([
    ['/report/kpi', ['report', 'kpi', '--version', '2']],
    ['/area/list', ['area', 'list', '--version', '2']],
  ])('sends it to %s', async (path, args) => {
    vi.mocked(loadEndpoints).mockResolvedValue(parseEndpoints(schemaWithParameter(path, 'version', versionField)))

    await main(args)

    expect(call).toHaveBeenCalledExactlyOnceWith(path, { version: 2 })
    expect(log).not.toHaveBeenCalledWith(packageJson.version)
  })

  it.each([[['--version']], [['report', 'kpi', '--version']], [['area', 'get', '--version', '2']]])(
    'still prints the CLI version for %j',
    async (args) => {
      const document = JSON.parse(schemaWithParameter('/report/kpi', 'version', versionField))
      document.paths['/area/get'] = JSON.parse(spec('/area/get')).paths['/area/get']
      vi.mocked(loadEndpoints).mockResolvedValue(parseEndpoints(JSON.stringify(document)))

      await main(args)

      expect(log).toHaveBeenCalledExactlyOnceWith(packageJson.version)
      expect(call).not.toHaveBeenCalled()
    }
  )
})
