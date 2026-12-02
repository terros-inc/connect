import { withoutUploadUrls } from '@terros-inc/mcp-core'
import type { ParsedArgs } from 'minimist'
import { buildTerrosClient } from '../api/query'
import { runApiHistoryQuery } from '../apiHistory'
import { clearOpenApiCache } from '../cache'
import { formatOutput } from '../formatOutput'
import { loadEndpointsAfterRefresh, loadOfflineEndpoints } from '../loadEndpoints'
import { reportError } from '../reportError'
import { apiCallParameters, parseApiCallParams } from './apiCallParams'
import { apiLogParameters, parseApiLogParams } from './apiLogParams'
import type { CommandContext } from './types'

export const apiCommands = {
  call: {
    description:
      'Call an API endpoint by its path, including one the API schema does not list yet, as in `terros api call /account/get --body \'{"accountId":"A.example"}\'`. Sends a POST as the signed-in user (or TERROS_API_KEY, acting as TERROS_IMPERSONATE) to the host the other commands use, TERROS_API_ENDPOINT included, prints the JSON response, and exits 1 on an HTTP, network or API error.',
    arguments: '<path>',
    parameters: apiCallParameters,
    async run({ params, args }: CommandContext): Promise<void> {
      const { path, body } = parseApiCallParams(params, args)
      const endpoints = await loadOfflineEndpoints().catch(() => undefined)
      const schemaPath = path.startsWith('/') ? path : `/${path}`
      if (
        endpoints !== undefined &&
        !Object.values(endpoints).some((group) => Object.values(group).some((endpoint) => endpoint.path === schemaPath))
      ) {
        reportError(`Warning: No endpoint ${schemaPath} in the API schema; run \`terros help\`. Calling it anyway.`)
      }
      const response = await buildTerrosClient().call(path, body)
      console.log(formatOutput(withoutUploadUrls(response)))
    },
  },
  refresh: {
    description:
      'Refresh the cached API schema, so commands for newly added endpoints appear. The CLI also does this when a command is missing.',
    async run(): Promise<void> {
      await clearOpenApiCache()
      const { schemaStatus } = await loadEndpointsAfterRefresh()
      if (schemaStatus === 'available') {
        console.log('API schema refreshed. Retry the endpoint command.')
        return
      }

      reportError(
        'The API schema could not be refreshed. Check your network connection, or update the CLI with `npm install -g @terros-inc/cli`, and retry.'
      )
      process.exitCode = 1
    },
  },
  log: {
    description:
      "Recent production API requests (app, API key, Connect key, CLI), newest first, from the last day by default and at most the last 7 days. Typed API errors are stored as HTTP 200, so a row with `status: 200` can still be an error. Stored `success=false` marks an error; returned rows expose its type in `errorType` and its message in `error`, not `success`. --errorsOnly filters by stored `success=false`, not HTTP status. Some calls aren't logged, such as sign-in, password, token and history calls. Requests blocked by the firewall (HTTP 429) or killed by a request timeout are not recorded and will not appear in `terros api log` results. To read an older window within those 7 days, pass --until (ISO 8601); --since then defaults to one day before it. New records appear within about 60 s. Requires internal access. Use `terros apiHistory start` instead to filter by user or see the whole query response.",
    parameters: apiLogParameters,
    async run({ params }: { params: ParsedArgs }): Promise<void> {
      const result = await runApiHistoryQuery(buildTerrosClient(), parseApiLogParams(params))
      if (result.sinceClipped)
        console.error(`Requested --since was clipped to the seven-day limit (${result.effectiveSince ?? 'unknown'})`)
      console.log(formatOutput(result.requests ?? []))
    },
  },
}
