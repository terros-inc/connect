# Terros CLI

Command-line interface for the Terros Sales platform.

## Requirements

- Node.js 24 or newer
- A Terros account with access to the platform

## Install

Install the CLI globally with your package manager:

```sh
npm install -g @terros-inc/cli
```

After installation, verify that the `terros` command is available:

```sh
terros help
```

Print the installed CLI version with:

```sh
terros -v
```

`--version` with a value after a command whose request has a `version` field, as in
`terros report kpi --version 2`, is sent to the API instead.

## Sign In

Authenticate before running Terros API commands:

```sh
terros auth login
```

The CLI prints a sign-in code and opens the Terros sign-in page in your browser
(or prints its address if it can't). Type the code from your terminal on that
page, then finish signing in. Only approve a sign-in you started yourself, and
never enter a code or open a sign-in link someone else sent you.

To print the current API access token (for usage in scripts):

```sh
terros auth token
```

To show who the CLI is signed in as (and whether it is impersonating someone):

```sh
$ terros whoami
jane@acme-solar
user:          U.example (Jane)
company:       C.example (Acme Solar)
impersonating: no
```

In scripts: `terros whoami | awk '$1 == "user:" { print $2 }'` prints the user ID.

## AI Clients

Connect an AI client (Claude, ChatGPT, Cursor, VS Code and other MCP clients) to
the hosted Terros MCP server rather than the CLI. Add it as a remote
(Streamable HTTP) MCP server with this address, keeping the `/mcp` path, and
sign in with your Terros account when the client asks:

```text
https://mcp.terros.com/mcp
```

Setup steps for each client (Claude Code, Claude, ChatGPT, Cursor and VS Code)
are in [Use Terros with AI](https://docs.terros.com/docs/info/mcp). For a
client that accepts `mcpServers` configuration, such as Cursor (not yet tested
with Terros):

```json
{
  "mcpServers": {
    "terros": {
      "url": "https://mcp.terros.com/mcp"
    }
  }
}
```

Calls run with your Terros permissions, and writes are on by default. For a
read-only connection, use `https://mcp.terros.com/mcp?writes=disabled`. An AI agent
that can run shell commands can also use the CLI itself, as in
[Run a Command](#run-a-command).

### Migrating from `terros mcp`

CLI 3.0.0 removed `terros mcp`, the local stdio MCP server. A client still
configured with `"command": "terros", "args": ["mcp"]` now fails to start the
server, with a message on standard error pointing to the hosted address.
Replace that entry with the `url` entry above.

The hosted server names its per-endpoint tools as `terros mcp` did
(`account_get`), but by default it lists three tools that search, describe
and call them; add `?tools=endpoints` to the address for one tool per
endpoint. Terros staff get staff tools automatically on
`https://mcp.terros.com/mcp`, with no extra parameter. On a staff connection,
`terros_call` accepts an optional top-level `userId` parameter to impersonate
that user.

Anyone who needs the local server while migrating can run it from CLI 2,
which stays on npm:

```json
{
  "mcpServers": {
    "terros": {
      "command": "npx",
      "args": ["-y", "@terros-inc/cli@2", "mcp"]
    }
  }
}
```

## API Request Log

Users with internal access can list a company's recent API requests, newest
first, from the last seven days:

```sh
terros api log --companyId <companyId> [--endpoint /account/add] [--errorsOnly] [--since 2026-01-01T00:00:00Z] [--until 2026-01-02T00:00:00Z] [--limit 25]
```

Each request includes its timestamp, endpoint, user, stored status, latency,
error type and message, and a redacted, truncated request body. Typed errors
are stored with status 200, so use `--errorsOnly` to find them. `--until`
defaults to now and `--since` to one day before `--until`; pass `--until` to
read an older window. If `--since` is older than seven days, the CLI prints the
effective clipped start time. `--limit` takes 1 to 100 and defaults to 25.
Successful `/calendar/event/add` requests also include the saved event ID.

`terros api log` runs the `apiHistory start` query, waits for it and prints only
the requests. Use `terros apiHistory start` instead to filter by `--userId` or to
see the whole response. Either command waits up to two minutes; when it times
out it prints the query ID, and `terros apiHistory status --queryId <queryId>`
resumes it.

## Find Commands

Each API command follows its endpoint's full path, one word per path segment, at
any depth:

```sh
terros <command> [<subcommand> ...] [parameters]
```

For example (made-up paths):

| Endpoint              | Command                     |
| --------------------- | --------------------------- |
| `/bed/list`           | `terros bed list`           |
| `/garden/bed/list`    | `terros garden bed list`    |
| `/garden/bed/tag/add` | `terros garden bed tag add` |
| `/search`             | `terros search`             |

Single-segment API endpoints are direct commands:

```sh
terros search --query "Jane Doe"
```

Two endpoints that would map to the same command (for example `/garden/bed/list`
and `/garden/bed/list/`) make the CLI exit with an error that names both paths.
A path segment named `help` is rejected the same way, because `help` is reserved
for help text. An endpoint that would land on a built-in command such as
`terros auth login` or `terros connect publish` makes that built-in command, its
help, every group listing (such as `terros auth help`) and endpoint commands
exit with an error naming both. Other built-in commands still run, unless two
endpoints collide or a path uses `help`, which stops every command. A schema
that cannot be loaded at all lets every built-in command and its group help run.

CLI 2.0.0 changed command names; see [CHANGELOG.md](CHANGELOG.md) for the
renamed commands.

List available commands:

```sh
terros help
```

List the subcommands at any level:

```sh
terros <command> help
terros <command> <subcommand> help
```

Top-level API command groups show their OpenAPI tag description beside the name
in `terros help` and above the subcommands in `terros <command> help`, when the
schema supplies one. Groups without a tag description still list only their name.

Show parameters for a command (and any subcommands nested below it), with an
example command when the API documents one:

```sh
terros <command> [<subcommand> ...] help
```

`--help` and `-h` anywhere on the line print the same help and never run the
command. Help and `--version` make no network calls; help uses a matching cached
schema when available, or the cached or bundled public schema otherwise.

Use `--depth` with `help` to show additional nested object type detail. The
default depth is one layer. It only changes help output: running a command with
`--depth` fails with an unknown parameter error.

```sh
terros <command> [<subcommand> ...] help --depth 2
```

## Run a Command

Pass parameters as flags:

```sh
terros <command> [<subcommand> ...] --name "Acme Inc." --active true
```

### Errors and exit codes

Typed API domain and permission failures are JSON on standard error, with a stable `code` for scripts and a readable
`message`:

```json
{
  "type": "error",
  "code": "not_found",
  "message": "Account not found"
}
```

Successful responses remain on standard output. If the API marks a response with
`"filteredByPermission": true`, the CLI instead returns a `forbidden` error so an empty or partial result cannot be
mistaken for complete data. An account match with no result can also include `triedOn`, listing the keys the API tried.

| Exit | Code             | Meaning                                               |
| ---- | ---------------- | ----------------------------------------------------- |
| 1    | `internal_error` | The CLI failed before it could classify the request.  |
| 2    | `usage`          | The command, subcommand, or flag syntax is not valid. |
| 3    | `validation`     | The API rejected an input value.                      |
| 4    | `not_found`      | The requested record does not exist.                  |
| 5    | `forbidden`      | The command or record is not permitted for this user. |
| 6    | `api_error`      | Another API or HTTP failure occurred.                 |

Set `TERROS_DEBUG=1` to replace structured output for an unexpected thrown error with its stack trace.

Parameter values are validated based on the Terros API schema. Supported values
include strings, numbers, booleans, arrays, and JSON objects. Pass an array as
one JSON value, quoted for your shell, as in the `--ids` example below. Scalar arrays
also accept comma-separated values such as `--ids id_1,id_2` or a repeated flag.
Arrays of objects or other structured values use the JSON-array form. Parameter
help lists the accepted syntax beside each array and the allowed values for enum arrays. If you
pass multiple bare words after an array flag on a recognized API command, the
CLI suggests comma-separated syntax for scalar items or a shell-quoted JSON array for structured items instead of
reporting an unknown command. For enum arrays, the hint lists the schema's allowed
values and identifies invalid entries. Suggestions include only valid entries and
are omitted when none remain. When a value matches no member of a mixed
union, the error lists all possibilities, including literal choices and object fields.

Pass `null` to clear a nullable parameter, for example `--value null`. `terros preference update` requires
`--value` (or `value` in `--inputFile`), so clearing a preference always takes an explicit `--value null`.

Examples:

```sh
terros <command> [<subcommand> ...] --count 10
terros <command> [<subcommand> ...] --active true
terros <command> [<subcommand> ...] --ids '["id_1","id_2","id_3"]'
terros <command> [<subcommand> ...] --metadata '{"source":"cli"}'
```

Responses are printed as formatted JSON. Numeric epoch-millisecond fields named
`timestamp`, `firstAccess`, `lastAccess`, or ending in `At` gain an adjacent
`<field>Local` sibling by default, including inside arrays and nested objects.
The sibling contains an ISO-8601 `iso` string with the local UTC offset and a
`timeZone` name from the caller's system (or `TZ` environment variable):

```json
{
  "lastAccess": 1767225600000,
  "lastAccessLocal": {
    "iso": "2025-12-31T16:00:00.000-08:00",
    "timeZone": "America/Los_Angeles"
  }
}
```

This applies to endpoint commands, `terros api call`, and `terros api log`.
Raw values stay unchanged; existing `<field>Local` fields are preserved.
Only valid integer timestamps are annotated; strings and nulls stay unchanged.
Date inputs are unchanged.

### Program enrollments and user-list paging

Program enrollment rows include `archived`. Use `showArchived` to select archived users, active users, or both, and
use an inclusive `completionDate` range to reproduce a date-limited view. For example:

```sh
terros program user list --programId Program.example --status completed --showArchived all --size 500 > enrollments.json
jq '[.users[] | select(.archived)] | length' enrollments.json

terros program user list --programId Program.example --status completed --showArchived false \
  --completionDate.startTime 2026-01-01 --completionDate.endTime 2026-12-31T23:59:59.999-08:00
```

A date without a time, such as `2026-01-01`, is midnight America/Los_Angeles, so an `endTime` of `2026-12-31` would
leave out the rest of that day; give the end of the day explicitly, as above.

`total` is the number of matching search records across all pages, while `returned` is the number of enrollment rows
in the current page. Follow `sortTimestamp` for another page. `omitted` counts search hits dropped from the current
page, and `omissions` identifies each affected user and whether its enrollment, user, or program source record was
unavailable. Thus a total/row gap can reflect later pages, the listed omissions, or both. These archive and
completion-date filters apply only when `programId` is present; the user-only form of `program user list` ignores
them.

`terros user list` returns at most one page. While its response has `cursor`, pass that value back unchanged with the
same filters; an absent cursor means paging is complete:

```sh
terros user list --showArchived all --size 1000 > users-page-1.json
terros user list --showArchived all --size 1000 --cursor "$(jq -r .cursor users-page-1.json)"
```

`truncated` means the current response has fewer rows than `total`; it does not mean later pages are unavailable.
Requests that provide `userIds` are not capped and ignore `size` and `cursor`.

To send a large request body, such as a whole workflow, put it in a JSON file
and pass `--inputFile` (`-` reads standard input). Flags still work alongside
it and override the file's fields:

```sh
terros workflow get --workflowId WF.example > workflow.json
# edit workflow.json, then preview the change before saving it
terros workflow update --inputFile workflow.json --dryRun
```

### What a user's map or Sales Activity filter shows

`terros account map` runs the same search as the Terros app's map and its Sales Activity filter, so it shows what a
user would see. Run it as that user (see [Act as Another User](#act-as-another-user)): results depend on who
is asking. Its help says which account field each Who and When filter matches. `terros account list` is a different
search, so its counts can differ. The When range is in epoch milliseconds, so give the start and end of the
user's day in their time zone. `--mode heatmap` returns only the count:

```sh
TERROS_IMPERSONATE=U.example terros account map --mode heatmap --filters.userIds U.example \
  --filters.lastActivityDate.gte 1772431200000 --filters.lastActivityDate.lte 1772517599999
```

## Upload an Image

Commands never print presigned upload URLs (`uploadAvatarUrl`,
`uploadIconUrl`): anyone holding one can replace that image until it expires.
To upload an image to one, pass `--uploadFile <field>=<path>` with a PNG, JPEG
or WebP file. For example, to set a Connect app's logo:

```sh
terros connect app update --appId App.example --uploadFile uploadAvatarUrl=logo.png
```

The command sends its request, `PUT`s the file to the URL in the response's
`<field>` with the file's `Content-Type`, then prints the response without the
URL and `Uploaded <path> to <field>` on standard error. It works on any endpoint
command whose response carries exactly one such field, and asks a read endpoint
for its upload URLs (`--includeUploadUrls true`) itself. It exits 1 if the response has no
such URL (the API returns one only to a caller who may edit the image) or the
upload fails; the error never includes the URL.

## Call an Unlisted Endpoint

`terros api call` sends one request to an API path, including one the API
schema does not list (so no command exists for it), and prints the JSON
response:

```sh
terros api call /account/get --body '{"accountId":"A.example"}'
terros api call /account/note/add --inputFile note.json --body '{"note":"Called back"}'
echo '{"accountId":"A.example"}' | terros api call /account/get --inputFile -
```

It sends a `POST` with the `--body` JSON object, `--inputFile`'s (`-` reads
standard input), or both, `--body` fields winning; with neither it sends `{}`.
Request fields go in the body, not in flags, since without a schema the CLI
cannot tell what they are.

The request goes where the other commands' requests go, with the same
sign-in: the signed-in user (or `TERROS_API_KEY`), acting as
`TERROS_IMPERSONATE` when set, to the selected backend. Pass a
path, not a URL. API errors use exits 3–6 from [Errors and exit codes](#errors-and-exit-codes); network and
authentication failures exit 1. The command never prints the access token.

## Build and Publish a Connect App

The `terros connect` commands work on the Connect app in the current directory: its `terros.json` and `package.json`. They take no flags. The [Terros Connect guide](https://docs.terros.com/docs/info/connect) explains `terros.json` and how to write scripts.

- `terros connect validate` checks `terros.json` against the Connect script schema published at `https://docs.terros.com/openapi/connect-script.schema.json`, or against the CLI's own copy when that can't be fetched.
- `terros connect pack` validates, then bundles each script's `entrypoint` with its dependencies and zips it into `dist/`. It needs the `zip` command.
- `terros connect publish` packs, creates the draft version named by `version` in `package.json` unless it exists, uploads every script to it, uploads `DOCS.md` (or `README.md`) as the app's documentation, and deploys the version. A deployed version can't be published again: raise `version` first.

Point an editor at the `terros.json` schema the CLI ships with `"$schema": "./node_modules/@terros-inc/cli/configSchema.json"`.

Config fields can be `string`, `number`, `boolean`, `select`, `mapping`, `team`, `workflow`, `workflow-stage`, or
`user`. A `select` supplies non-blank, unique `options`. A `mapping` can supply non-blank, unique `keyOptions` as
suggestions while still allowing other keys. To make its values stages of a chosen workflow, set
`valueType: "workflow-stage"` and set `workflowField` to the name of a `workflow` field in the same script:

```json
[
  { "name": "workflowId", "type": "workflow" },
  {
    "name": "resultStages",
    "type": "mapping",
    "valueType": "workflow-stage",
    "workflowField": "workflowId",
    "keyOptions": ["Set", "Sale"]
  }
]
```

## Pick the Backend Environment (Terros Staff)

Terros staff can point the CLI at another backend with `--env <name>` on any
command, or `TERROS_ENV=<name>` in the environment (the flag wins). The names
match the mobile apps' environment picker: `prod` (the default), `staging`
(`https://api.staging.terros.com`), or a developer's own stack such as `alex`
(`https://api.alex.terros.com`).

Staging accepts an interactive sign-in: `terros --env staging auth login` signs in
for staging only, saved apart from your production login (and the sensitive-scope
step-up for issuing a key works there too). A developer's own stack and
`http://localhost` are API-key only: they are personal servers and share
production's Auth0 tenant, so an interactive sign-in sent to them would be a
production credential, and `auth login` refuses. A saved production login is never
sent to a non-production host. Set the key issued by that backend in
`TERROS_API_KEY_STAGE_<NAME>` (`TERROS_API_KEY_STAGE_STAGING` for staging; name
upper-cased, hyphens as underscores), or `TERROS_API_KEY_PORT_<port>` for
`http://localhost:<port>`. Production keeps `TERROS_API_KEY`, which is never used
off production. Staff-only access comes from the backend: the CLI does no staff
check of its own, and a non-production backend only has accounts and keys for the
people it was set up for. `--env production` means `prod`, and `--env localhost`
needs `TERROS_API_ENDPOINT=http://localhost:<port>` (a loopback URL) for the port. An
empty `TERROS_ENV` is an error, not production.

```sh
TERROS_API_KEY_STAGE_STAGING=<staging key> terros --env staging whoami
TERROS_ENV=staging TERROS_API_KEY_STAGE_STAGING=<staging key> terros account get --accountId A.example
terros whoami                 # production, with its own sign-in
```

Each non-production environment keeps its own cached API schema
under `~/.config/terros/env/<name>/` (localhost uses `localhost/port-<port>`). Production keeps `~/.config/terros/`, so nothing
changes for customers who never set the option. `terros whoami` prints an
`environment:` line whenever the backend is not production. Plain-text errors
start with `[<name>]`; structured errors include an `environment` field instead.
`TERROS_API_ENDPOINT` also selects a backend and its separate
sign-in and schema cache, but only `https://api.terros.com`,
`https://api.<stage>.terros.com` and `http://localhost` are accepted; any other
host is refused so that no credential can be sent to it. If both options are set,
they must select the same backend.

## Act as Another User

Terros staff can run CLI commands as another user by setting
`TERROS_IMPERSONATE` to that user's `userId`. Look the user up by name first:

```sh
terros search --query "Jane Admin"
```

The same name can exist in several companies. Keep the `User` result whose
company matches the request; its `userId` is the ID to use (for example
`U.example`). Then confirm who you are:

```sh
TERROS_IMPERSONATE=U.example terros whoami
```

Never guess an ID such as `U:jane`; always take it from a search result.

For a customer's question, act as one of their admins or the affected user:
reads are scoped to the acting user's company, so as yourself another
company's records look missing or empty. Use the staff login only for internal
endpoints such as entitlements and feature flags; a command that takes
`--companyId` is no reason to stay as staff. `terros help` repeats this, and a
staff command that is not impersonating prints a hint on standard error when it
gets `NotFound`, `NotAuthorized` or an empty list.

## Issue an API Key

`terros apikey restricted add` issues an API key owned by the acting user, so
with `TERROS_IMPERSONATE` it is that user's key, in their company. The acting
user needs the `apikey:manage` permission. `--allowedPermissions` (at least
one) and `--expiresAt` (UTC milliseconds) are required, and the API refuses a
request without them, so the command only issues restricted keys.

The API issues a key only to a sign-in that grants the `sensitive:manage`
scope, which `terros auth login` does not ask for. Auth0 grants that scope only
to a sign-in from the last few minutes, and refreshing a sign-in does not add it
back. So the command first explains why and asks you to sign in again in the
browser, for `offline_access sensitive:manage` and the Terros API
(`https://api.tantalim.com`), prompting on standard error. Because Auth0 approves
the code from a browser that is still signed in without a new sign-in, the
command opens the sign-out page (`https://auth.terros.com/v2/logout`) before the
sign-in page: sign out, then approve the code. It uses that sign-in
for this one request only: it is kept in memory, not saved, and your saved login
from `terros auth login` stays as it was. `TERROS_IMPERSONATE` applies as usual.
The step-up works on production and on shared staging (`--env staging`), where
the key it issues is a staging key; for a developer stack or localhost it
refuses, because those are API-key only. `TERROS_API_ENDPOINT` must be an
accepted Terros host (see the environment section). If the sign-in does not grant
`sensitive:manage`, usually because the approval reused an earlier browser
sign-in, the command stops with an error naming the scope and sends nothing:
sign out at `https://auth.terros.com/v2/logout` and run it again. The API
also requires `sensitive:manage` for `/apikey/add`, so if that path is ever
offered as `terros apikey add`, it signs in the same way.

The response is the only time the key is returned, and it goes to standard
output only, never to standard error. Pipe it straight into a secret store
rather than printing it, for example a key restricted to `company:read` that
expires in 7 days:

```sh
TERROS_IMPERSONATE=U.example terros apikey restricted add \
  --allowedPermissions company:read \
  --expiresAt $(( ($(date +%s) + 7 * 24 * 3600) * 1000 )) \
  --description "Load test target" \
  | jq -r .apiKey \
  | aws secretsmanager put-secret-value --secret-id <secret name> --secret-string file:///dev/stdin
```

The command is not offered as a hosted MCP tool, so a key never passes through
chat.

## Local Development

Install dependencies:

```sh
pnpm install
```

Build the CLI:

```sh
pnpm build
```

Run the CLI locally:

```sh
node cli.js help
```

The published `terros` executable loads the compiled code from `dist/index.mjs`,
so run `pnpm build` after changing TypeScript files.

### CLI smoke checks

The staging checks read the key from the selected environment's own variable
(`TERROS_API_KEY_STAGE_STAGING` for staging) and never the generic
`TERROS_API_KEY`; the CLI sends that key only to staging. Discovery reads the schema cache from the staging
environment's own directory.

From the repository root, build and run the smoke checks separately from unit tests:

```sh
pnpm --filter @terros-inc/cli fetch-openapi
pnpm --filter @terros-inc/cli... build
pnpm --filter @terros-inc/cli smoke
pnpm --filter @terros-inc/cli smoke:user
pnpm --filter @terros-inc/cli smoke:auth
pnpm --filter @terros-inc/cli smoke:list
```

For discovery, authenticated user lookup and the read-only list, supply an authorized staging API key through `TERROS_API_KEY_STAGE_STAGING` and set
`TERROS_API_ENDPOINT` to the staging API base URL. The key must belong to a
Terros-internal user with access to `/openapi`. Without a non-whitespace key,
each check prints `SKIP` and exits successfully. With a key, an explicit endpoint
is required; none of the harnesses default to production.

The discovery check (`smoke`) runs the built CLI's `api refresh`, then `account get --help`, in a temporary home directory
and requires both the backend OpenAPI cache containing `/account/get` and full-path
command help. Bundled schema fallback cannot pass it. The refresh's profile lookup
is part of discovery; the check does not execute an account command. The temporary
home is removed afterward, and the check does not use a saved CLI login.
Failures print the error message and any CLI stderr with every occurrence of the
supplied key replaced by `[REDACTED]`, then exit with code 1.

The user lookup check (`smoke:user`) runs the built CLI's read-only
`api call user/profile` with an empty request body. It requires a `success`
response with `user` and `company` objects containing string `userId` and
`companyId` fields, respectively, without printing their values or profile data.
The child receives only a temporary `HOME`, the endpoint and the key, so saved
credentials, impersonation and debug settings cannot affect the lookup. The
temporary home is removed afterward. Failures identify the failed stage and
fully redact error details and any CLI stderr, then exit with code 1.

Set `TERROS_API_ENDPOINT` explicitly. The invalid-key check (`smoke:auth`) needs no secret: it runs the
built CLI's `whoami` with a dummy invalid key in a temporary home directory,
then removes that directory. It requires a normal non-zero exit, a clear
`Invalid or unauthorized API key` message as the last stderr line, and no stack trace on stdout or
stderr. Failures print the error and CLI stderr with the dummy key redacted.

Run `pnpm --filter @terros-inc/cli smoke:list` for the sibling read-only check.
It runs the built CLI's internal `company list` command in a temporary home,
requires exit 0, and parses stdout as JSON with `type: 'success'` and a
`companies` array (which may be empty). The staging key also needs the internal
`company:list` permission. It uses the same key and endpoint requirements and
skip behavior as discovery. It never prints list contents; failures identify
the failed stage and fully redact errors and CLI stderr because either can
contain tenant data or the API key. The temporary home is removed afterward.

The separate [CLI smoke workflow](../.github/workflows/cli-smoke.yml) runs only
on default-branch pushes or manual runs of that branch. All PR runs skip it.
The job declares the `staging` GitHub environment, checks its `TERROS_API_KEY`
secret before checking out code, and skips the remaining steps successfully if
the key is missing or whitespace-only. It fixes the endpoint to the staging API
and passes the key only to the configuration check, discovery step, user-lookup
step and read-only list step; those three steps map the `TERROS_API_KEY` secret to
`TERROS_API_KEY_STAGE_STAGING`, the variable the CLI reads for staging. The invalid-key step shares the secret-dependent setup and step gates, so it
also skips without the staging secret even though its script runs independently
without one. An admin must create the `staging` environment and its secret using
a staging key owned by a
Terros-internal user. The existing `terros` environment's key is for production
publishing and must not be reused. These checks do not gate npm publishing.

## Troubleshooting

If a command says your Terros session has expired or you're not signed in, sign
in again:

```sh
terros auth login
```

Errors print without a stack trace. To see the full error with its cause and
stack trace, run the command with `TERROS_DEBUG=1`.

### New API endpoints

The CLI reads its API commands from the live API document at
`https://docs.terros.com/openapi/terros.yml`, so endpoints added after your CLI
version was released appear without updating it. It checks for a changed
document at most every five minutes, with a request that downloads nothing when
the document is unchanged and gives up after 300 ms, so a slow or offline
network does not hold a command up. When it cannot reach the document, it uses
the last copy it downloaded, or the copy bundled with
the CLI. Internal users signed in without impersonation get the internal
schema instead, cached for 24 hours.

If an endpoint or parameter was recently added and the CLI does not recognize
it, the CLI refreshes the API schema and retries once. To refresh it manually,
run:

```sh
terros api refresh
```

To call an endpoint the schema still does not list, use
[`terros api call`](#call-an-unlisted-endpoint).

If the CLI says to update, install the latest version and retry:

```sh
npm install -g @terros-inc/cli
```
