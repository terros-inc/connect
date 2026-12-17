# Builder Prime Connect app

Pushes Terros leads and appointments one way into a company's Builder Prime CRM. Nothing flows back from Builder Prime, and a lead is never updated after it is created: Builder Prime has no lead update endpoint.

## Scripts

- **Builder Prime Lead Sync** (`src/lead.ts`, outgoing `Account`): creates a Builder Prime lead (`POST /api/clients/v1`) for an account with a resident name and no `externalLeadId`, optionally only in the stages listed in `leadStages`. It sends the Terros account ID as `externalId` and saves the returned `clientOpportunityId` as the account's `externalLeadId`, so a retry or later change never creates a second lead.
- **Builder Prime Meeting Sync** (`src/meeting.ts`, outgoing `Event`): on add, creates the account's lead first if it has none, then the meeting (`POST /api/meetings/v1`), and saves the meeting ID as the event's `sourceId`. An update modifies that meeting (`POST /api/meetings/v1/<id>`), or creates it if there is none yet. A removed event, or one whose status says it was cancelled, sets `isMeetingCancelled: true` on its meeting, since Builder Prime cannot delete meetings.

## Install settings

Secrets:

- `leadsSecretKey`: the leads API secret key, sent as `secretKey` in the lead body.
- `meetingsApiKey`: a meetings API key, sent as `x-api-key`. It needs both the `meetings.create` and `meetings.edit` scopes.

Settings, shared by both scripts (see `terros.json` for each description): `subdomain` (required), `disabled`, `dryRun` (test mode: logs the calls it would make and writes nothing), `clientIdResponsePath`, `leadStages`, `leadStatusMappings`, `defaultLeadStatusName`, `defaultLeadSourceName`, `defaultClassName`, `defaultProjectTypeName`, `defaultMeetingTypeId`, `employeeMappings` and `customFieldMappings`. Dropdown values must match Builder Prime's names exactly.

## Lead IDs

Builder Prime does not document the lead-create response, so the lead ID is read from `clientIdResponsePath` when set, then from the first of `clientOpportunityId`, `id`, `clientId`, `data.clientOpportunityId`, `data.id` and `data.clientId` that holds a number or numeric string. If none does, the script logs only the response's key names and fails.

A lead create that fails, or returns no ID, leaves the account's `externalLeadId` starting with `failed:` so no retry sends the lead twice. Check Builder Prime for the lead, then set `externalLeadId` to its ID, or clear it to send the account again.

## Meeting times

Builder Prime only accepts start and end times on exact quarter hours (`:00`, `:15`, `:30`, `:45`). The start rounds to the nearest quarter hour, and the duration to the nearest whole number of quarter hours, with at least one quarter hour for any event that has a duration. A 9:07 event lasting 50 minutes becomes 9:00 to 9:45; a 5-minute one at 9:00 becomes 9:00 to 9:15.

## Local development

Run `pnpm test` and `pnpm build` from this directory. Tests use mocked HTTP and must not call live Builder Prime APIs.
