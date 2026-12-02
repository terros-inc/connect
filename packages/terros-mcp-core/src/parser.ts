import { parse } from 'yaml'
import { CommandCollisionError } from './command.ts'
import type { EndpointGroups, Endpoints } from './endpoint.ts'
import type { OpenAPISchema } from './types.ts'
import { getCommandWords, HELP_WORD } from './util.ts'

export function parseEndpoints(file: string): EndpointGroups {
  const data = parse(file) as OpenAPISchema

  const tagDescriptions = new Map(data.tags?.map((tag) => [tag.name, tag.description]))
  const entries = Object.entries(data.paths)

  const endpoints: EndpointGroups = Object.create(null)
  const pathsByCommand = new Map<string, string>()

  entries.forEach(([path, config]) => {
    const words = getCommandWords(path)
    const [group, ...rest] = words
    if (group === undefined) throw new Error(`Endpoint path has no command: ${path}`)
    if (words.includes(HELP_WORD)) {
      throw new CommandCollisionError(`Endpoint path ${path} uses the reserved command word "${HELP_WORD}"`)
    }

    const command = words.join(' ')
    const existingPath = pathsByCommand.get(command)
    if (existingPath !== undefined) {
      throw new CommandCollisionError(
        `Endpoints ${existingPath} and ${path} both map to the command: terros ${command}`
      )
    }
    pathsByCommand.set(command, path)

    const groupEndpoints: Endpoints = (endpoints[group] ??= Object.create(null))

    const { schema, example, examples } = config.post.requestBody.content['application/json']

    groupEndpoints[rest.join(' ')] = {
      path,
      groupDescription: config.post.tags?.map((tag) => tagDescriptions.get(tag)).find(Boolean),
      description: config.post.description ?? config.post.summary,
      example: example ?? Object.values(examples ?? {}).find((named) => named.value !== undefined)?.value,
      properties: schema,
      components: data.components,
    }
  })

  return endpoints
}
