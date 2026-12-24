# Changelog

Release notes for `@terros-inc/cli`. Each version's entry is its release notes.

## Unreleased

## 3.4.0

### New: incoming scripts can declare how Terros authenticates their webhooks

An incoming script in `terros.json` can set `incomingAuth`: `apiKey`, a `sharedSecret` header, or an `hmacSha256`
signature over the raw body or `<timestamp>.<raw body>`. Its `secret` must name a plain (non-mapping) secret in the
script's `authSchema`. Before, `terros connect publish` dropped the field.

### Changed: CLI errors have stable codes and distinct exit statuses

API validation, not-found, forbidden and other failures now print structured JSON on standard error with stable
codes and exit 3, 4, 5 or 6. Invalid command syntax and locally rejected endpoint flags exit 2. Before, these failures
generally printed plain text and exited 1, so scripts could not distinguish them. When impersonation hides a staff
command, the CLI now says it is not permitted instead of reporting an unknown command.

### Fixed: `--version <value>` reaches commands whose request has a `version` field

`terros report kpi --version 2`, `terros area list --version 2` and other commands whose request has a `version`
field now send it to the API, as their help says. Before, the CLI printed its own version and exited without running
the command. `terros --version`, `-v`, and `--version` with no value or on any other command still print the CLI
version.

### Docs: archived program enrollments and user-list paging

The README now documents `terros program user list`'s `archived` field, archive and completion-date filters and
omission metadata, and cursor paging for `terros user list`. These options come from the API schema the CLI loads at
runtime, so installed CLIs already have them. See
[Program enrollments and user-list paging](README.md#program-enrollments-and-user-list-paging).

### Docs: reproduce what a user's map or Sales Activity filter shows

The README now shows how to run `terros account map`, the search behind the Terros app's map and Sales Activity
filter, as a given user to see the accounts or count they get. The command comes from the API schema the CLI loads
at runtime, so installed CLIs get it once the API document lists it. See
[What a user's map or Sales Activity filter shows](README.md#what-a-users-map-or-sales-activity-filter-shows).

## 3.3.0

### New: workflow settings and workflow-stage mapping values

Connect app manifests can declare a workflow picker and mappings whose values are stages of that workflow. Mappings
can also suggest non-blank, unique keys while still allowing other keys.

### Fixed: generated help shows fields for merged object arrays

Generated API command help now shows the shared and variant fields for array items defined as an object combined with
an object union. Before, fields such as game criteria were shown only as `unknown[]`.

## 3.2.1

### Fixed: string-typed flags preserve their exact values (#222)

API flags declared as strings now preserve numeric-looking values, including leading-zero source IDs such as
`00123`. Before, the CLI parsed those values as numbers and sent `123`, so exact-match commands could miss existing
records.

## 3.2.0

### New: Connect manifests support boolean, select, and entity picker settings

Connect app manifests can declare boolean toggles, select fields with static options, and team, workflow-stage, and
user pickers. Select options must be non-blank and unique; their exact values are otherwise preserved.

### New: root help says how to get started

`terros`, `terros help` and `terros --help` now start with `terros auth login` to sign in, then `terros user profile`
to see who you are signed in as and your teams, roles and permissions, and `terros permission list` for the full
permission list. Before, people and AI agents could only find out what they could see by calling commands and reading
the errors.

### Fixed: help for an endpoint with a nullable field no longer fails

Help for an endpoint whose request has a field the API schema types as a list, such as `type: [string, "null"]`, now
lists it as `string | null`. Before, help stopped with `type.slice(...).trim is not a function`, as
`terros connect app update help` did for `--avatarUrl`.

### New: `--uploadFile` uploads an image without printing its upload URL

`--uploadFile <field>=<path>` on an endpoint command `PUT`s a PNG, JPEG or WebP file to the presigned URL in the
response's `uploadAvatarUrl` or `uploadIconUrl`, so `terros connect app update --appId App.example --uploadFile
uploadAvatarUrl=logo.png` sets a Connect app's logo. Before, the CLI left those URLs out of its output, as it still
does, and nothing could upload to them, though help told you to. Help for endpoints that return an upload URL now says
the CLI never prints it and lists `--uploadFile` in place of the URL field. See [Upload an Image](README.md#upload-an-image).

### Fixed: API-key step-up sign-in signs the browser out first

`terros apikey restricted add` now opens the Terros sign-out page (`https://auth.terros.com/v2/logout`) before the
sign-in page, and tells you to sign out, then approve the code. Before, approving the code in a browser still signed in
to Terros reused that older sign-in, Auth0 left out `sensitive:manage`, and the command failed. If the scope is still
missing, the error now says the approval reused an earlier sign-in and to sign out and run the command again, instead
of blaming the Auth0 application's settings.

## 3.1.0

### New: `terros api call` calls an endpoint the API schema does not list

`terros api call <path>` sends one request to any API path, with a JSON body from `--body`, `--inputFile` (`-` for
standard input) or both, and prints the JSON response. It uses the same sign-in, `TERROS_IMPERSONATE` and
`TERROS_API_ENDPOINT` as other commands, sends a `POST`, and exits 1 on an HTTP, network or API error. Before, an
endpoint missing from the schema could only be called by scripting `terros auth token`. An unknown command now names
the matching `terros api call` once a refreshed schema still lacks it. See
[Call an Unlisted Endpoint](README.md#call-an-unlisted-endpoint).

### New: `terros apikey restricted add` issues a restricted API key

Once the API documents it, `terros apikey restricted add` issues an API key for the acting user, `TERROS_IMPERSONATE`
included, restricted to `--allowedPermissions` and expiring at `--expiresAt`. The API refuses an empty or missing
permission list, so the command cannot issue an unrestricted key. The API requires the `sensitive:manage` scope for
it, which only a fresh sign-in gets, so the command (and `terros apikey add`, should the API document it) first asks
for a new browser sign-in for that scope and the Terros API. That sign-in is used for this one request and never saved,
your saved login is left as it was, and the command stops with an error naming the scope if the sign-in does not grant
it. See [Issue an API Key](README.md#issue-an-api-key) for sending the key straight into a secret store.

### New: Connect manifests can declare custom-field access

String config fields in `terros.json` can now include `customFieldAccess: "read"` or `"write"`. The CLI preserves the
declaration when it publishes a manifest. Number and mapping config fields reject this key.

### Fixed: help explains `--depth`, array flags and `terros api log`

Endpoint help now says `--depth` only works with `help` (as in `terros account list help --depth 2`) and shows how to
pass an array flag as one shell-quoted JSON value, as in `--ids '["id_1","id_2"]'`. `terros api log help` names its
default `--since` (the last day) and says when to use `terros apiHistory start` instead. No command behaves
differently.

### New: `--help` and `-h` work on every command, and help shows an example

`terros <command> [<subcommand> ...] --help` and `-h` now print the same help as a trailing `help` and exit 0, on every
command and built-in, nested ones included. Before, an endpoint command failed with `Unknown parameter(s): --help`, and
a built-in such as `terros auth login --help` ran the command. Endpoint help also ends with an example command built
from the API's documented request, such as `terros account list ... --size 100`, when its flags can send that request
exactly.

### New: staff are told when to impersonate

A guessed impersonation flag (`--impersonate`, `--as`, `--asUser`, `--user`, or `--companyId` on a command that does
not take it) now fails with how to act as another user through `TERROS_IMPERSONATE=<userId>` and `terros whoami`,
instead of refreshing the schema and pointing to `terros api refresh`. Terros staff signed in as themselves (not
impersonating) who get `NotFound`, `NotAuthorized` or `Unauthorized workflow IDs`, or an empty list, now also get a
hint on standard error that reads are scoped to their own company; standard output is unchanged. `terros help` gains a
"Staff: acting as a customer" section, and `terros whoami help` names `TERROS_IMPERSONATE`.

### Fixed: one clear message when you need to sign in again

When your saved session has expired or nobody is signed in, `terros whoami`, `terros auth token` and every other command
that needs a sign-in now print one line on standard error, "Your Terros session has expired. Run `terros auth login` to
sign in again." or "You're not signed in to Terros. Run `terros auth login` to sign in.", and exit with code 1. Before,
an expired session printed an "Unable to load internal API commands" warning and then the same error with a stack
trace, and `terros auth token` exited 0 when nobody was signed in. The CLI also no longer tries the expired session a
second time in the same command, and help and commands that don't need a sign-in no longer print the warning.

Other errors also print without a stack trace; set `TERROS_DEBUG=1` to see the full error. A sign-in service outage or a
lost connection now says so instead of telling you to sign in again.

### Bug fix: staying signed in when several commands run at once

The CLI could renew a sign-in twice with the same saved key, for example when one command made several requests or
when several `terros` commands ran at the same time. The sign-in service treats that as a stolen key and ends the
session, so `terros auth login` was needed again, sometimes several times a day. The CLI now renews a session once,
other commands wait for that renewal and use it, and the renewed sign-in is saved safely before it is used.

The CLI also no longer gets stuck renewing the sign-in after a command crashed mid-renewal.

### Changed: type the sign-in code yourself

`terros auth login` now opens the Terros sign-in page without the code filled in, prints the code in the terminal, and
asks you to type it on that page. Before, it opened a link with the code already filled in, so a sign-in could be
approved with one click, including one started by someone else who sent you their link. Only approve a sign-in you
started yourself. A denied sign-in still prints the reason, but no longer says to turn on developer mode.

## 3.0.0

### BREAKING: `terros mcp` removed; use the hosted MCP server

`terros mcp`, the local stdio MCP server, is removed: `terros mcp` → the hosted Terros MCP server at
`https://mcp.terros.com/mcp` (keep the `/mcp` path), which AI clients add as a remote MCP server and sign in to with a
Terros account. `terros mcp` now exits with an error on standard error that gives the hosted address, so a client
configuration that still starts it fails with that message rather than reading help text as protocol messages. Setup
and migration: [AI Clients](README.md#ai-clients).

The hosted server's tools are read-only unless the connection enables writes. Staff tools and impersonation are now
available there; see [AI Clients](README.md#ai-clients) for the current connection options. CLI 2 still serves the
local server for clients that need it while migrating: `npx -y @terros-inc/cli@2 mcp`.

Every other command and sign-in are unchanged; the API commands change only as described below.

### Bug fix: a request body that is a union, or wraps one, takes named flags

A command whose request body is a union of objects, or a single object wrapping a union or `allOf`, now takes that
body's fields as named flags instead of one unnamed `--` parameter or a JSON parameter. For a union it offers every
variant's fields, required only when every variant requires them, and the API rejects a combination it does not allow.
`terros user remove --userId <userId>` and `terros user remove --userIds '["<userId1>","<userId2>"]'`, each with an
optional `--archive false`, now send that body, where before no form of the command could be sent. Other unions among
a body's fields still take JSON (`--grouping '{"type":"user"}'`).

In the public API document this changes three commands: `terros user remove`, `terros customField add` (its fields
were one `--unsaved` JSON parameter) and `terros customField update` (one `--customField` JSON parameter). Scripts that
pass `--unsaved` or `--customField` pass each field as a flag instead, or the whole body with `--inputFile`.

### New: `terros connect publish` sets the app's help docs

Publishing now also sets the app's marketplace Documentation tab to the integration's `DOCS.md`, or `README.md` when
there is no `DOCS.md`, so the docs come from git. With neither file, or an empty one, the app's docs are left as they are. See
[Integrations](../RELEASING.md#integrations-publish-integrationsyml).

## 2.1.0

This release also carries the changes listed under 2.0.1, which was not published.

### New: API commands follow the live API document

Endpoints added to the public API after a CLI version was released now appear in that version. The CLI revalidates
`https://docs.terros.com/openapi/terros.yml` with its `ETag` at most every five minutes, giving up after 300 ms so a slow
or offline network does not hold a command up, and right away when a command or parameter is missing or on
`terros api refresh`, with a two-second timeout. When the document cannot be fetched or is not a usable OpenAPI
document, it uses the last downloaded copy, then the bundled one. The staff internal schema is unchanged.

### Bug fix: refresh and retry when API commands or parameters are missing

The CLI refreshes the API schema and retries once when an endpoint or parameter is missing. If the schema cannot be fetched, it directs the user to retry or update the CLI instead of reporting a false refresh success. Built-in command typos do not trigger a refresh, and `terros api refresh` can recover from a stale schema collision.

## 2.0.1

### Bug fix: built-in commands no longer hide an endpoint that lands on them

In 2.0.0 a built-in command (`terros auth login`, `terros connect publish`, `terros mcp`, ...) ran before any
endpoint was checked against it, so an endpoint path that maps to the same command was silently hidden whenever the
built-in was run. Now, before a built-in command or its help runs, the CLI loads the API schema and fails with an
error naming the endpoint and the built-in command. It fails the same way when two endpoint paths map to one command
or a path uses `help`, since such a schema could hide an endpoint behind any built-in.

In 2.0.0 a built-in group's help (`terros auth help`, `terros connect`) also printed its subcommands with a
successful exit after logging any of these collisions. It now fails with the collision error. Group help lists the
endpoint commands under that group as well, so it fails on any collision in the schema, not only one in its own group.

Only the built-in command being run is checked: an endpoint that lands on `terros connect publish` does not stop
`terros auth login`. A schema that cannot be loaded at all still lets every built-in command run, so
`terros auth login` works without one.

### Bug fixes: help and parameter parsing (#101, #102, #103, #105)

- Help for a built-in command shows its description and the flags it accepts (`terros api log help` lists
  `--companyId`, `--endpoint`, `--errorsOnly`, `--since` and `--limit`) instead of `Parameters: none`.
- Endpoint help shows a field's description when the schema puts it beside a `$ref`, and prints a union of identical
  types once (`string` rather than `string | string | string`).
- Enum and string-literal parameters accept a plain value, a comma-separated list or a JSON array, not only a quoted
  JSON string. An unknown value fails before the request and lists the valid values.
- A string parameter, an id in a list included, takes a JSON-quoted value too: `--companyIds '"C.example"'` sends
  `C.example` like `--companyIds C.example`, instead of the quoted text the API rejected with `Invalid input`.
- Command output and MCP tool results leave out presigned avatar and icon upload URLs (`uploadAvatarUrl`,
  `uploadIconUrl`), which only the apps' image editors use.
- A union parameter with a list member (`number | "Warn" | string[]`) takes a plain value as the matching member
  instead of wrapping it in a list, and a `|` inside a nested type or a quoted literal no longer splits the union
  (#102).
- A list whose item union reduces to a single enum is shown as `("a" | "b")[]` and accepts `a,b`, instead of
  rejecting every value (#103).
- `null` clears a nullable parameter (`--value null`). `terros preference update` now requires `--value` (or `value`
  in `--inputFile`), so a forgotten flag can no longer clear a preference: clearing one takes `--value null` (#105).
- A negative number after a flag is that flag's value: `--boundingBox.top.longitude -124.5` no longer fails with
  `Unknown parameter(s): --1, --2, --4`, so `--flag=-124.5` is no longer needed.

### Additions (#100, #104)

- `--inputFile <path>` (`-` reads standard input) on every API command sends a JSON request body from a file; flags
  override its fields (#100).
- `terros whoami` shows the user and company the CLI is signed in as, and whether it is impersonating (#104). With a
  saved login, concurrent API calls in one process now share a single token refresh.

## 2.0.0

### BREAKING: API commands follow the full endpoint path

API commands are now named from every segment of the endpoint path, at any depth, instead of only the last two
segments. There are no aliases for the old names: scripts and agents that call a renamed command must switch to the
new name.

The rule, with made-up paths:

| Endpoint              | Before (1.x)      | After (2.0.0)               |
| --------------------- | ----------------- | --------------------------- |
| `/bed/list`           | `terros bed list` | `terros bed list` (same)    |
| `/garden/bed/list`    | `terros bed list` | `terros garden bed list`    |
| `/garden/bed/tag/add` | `terros tag add`  | `terros garden bed tag add` |
| `/search`             | `terros search`   | `terros search` (same)      |

One- and two-segment endpoints keep their names. Every endpoint with three or more segments is renamed.

Renamed commands in the public API document (`https://docs.terros.com/openapi/terros.yml`) when 2.0.0 was prepared:

| Before (1.x)            | After (2.0.0)                       |
| ----------------------- | ----------------------------------- |
| `terros event add`      | `terros calendar event add`         |
| `terros event get`      | `terros calendar event get`         |
| `terros event list`     | `terros calendar event list`        |
| `terros event remove`   | `terros calendar event remove`      |
| `terros event update`   | `terros calendar event update`      |
| `terros event upsert`   | `terros calendar event upsert`      |
| `terros app get`        | `terros connect app get`            |
| `terros version add`    | `terros connect app version add`    |
| `terros version get`    | `terros connect app version get`    |
| `terros version update` | `terros connect app version update` |
| `terros script add`     | `terros connect script add`         |
| `terros member add`     | `terros team member add`            |
| `terros member remove`  | `terros team member remove`         |
| `terros member update`  | `terros team member update`         |

Commands that only staff accounts load from the internal API document are renamed by the same rule.

### Other changes

- Help works at every level: `terros <command> help`, `terros <command> <subcommand> help`, and so on down to the
  endpoint, whose help lists its parameters.
- Nested endpoints that shared a command name under the old two-segment naming (for example `/bed/list` and
  `/garden/bed/list`) are both available; before, one silently replaced the other.
- Two endpoint paths that map to the same command (for example `/garden/bed/list` and `/garden/bed/list/`), or a
  path segment named `help`, now fail with an error naming the paths. A staff account's internal API document that
  fails this way falls back to the bundled document, as other unreadable internal documents already did.
- An endpoint that lands on a built-in command (`terros auth login`, `terros connect publish`, ...) makes help and
  endpoint commands fail with an error naming both. The built-in command itself still runs, since built-in commands
  never load the API schema.
- Extra words after a command (`terros garden bed list extra`) are now an unknown-command error instead of being
  ignored.

### Bug fix: MCP lists every tool of a former collision pair

`terros mcp` used to drop one tool of each pair of nested endpoints that shared a command name under the old
two-segment naming (for example `/bed/list` and `/garden/bed/list`); only one of the two was listed. It now lists
both. MCP tool names are unchanged: they still come from the full route (`bed_list`, `garden_bed_list`,
`account_get`).
