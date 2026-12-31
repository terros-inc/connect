# Terros Connect

TypeScript SDK, CLI and integrations for the Terros Sales platform. pnpm workspace (`pnpm-workspace.yaml`):

- `sdk` - `@terros-inc/sdk`, API client and `wrapConnectHandler` for integration handlers
- `cli` - `@terros-inc/cli`, the `terros` command, including `terros connect publish`
- `packages/connect-common` - private shared package, a dependency of `sdk` and `cli`
- `integrations/*` - one Connect app each (acculynx, airtable, apptoto, builderprime, docusign, gohighlevel, hubspot, jobnimbus, leadperfection, realgreen, salesforce, servicetitan, slack-alerts, terros-mirror, zoho)
- `plugins` - agent plugins for Claude and Cursor (the customer-facing Terros plugin), listed by the root `.claude-plugin/` and `.cursor-plugin/` marketplaces; its `test` checks them. See [plugins/README.md](plugins/README.md)

## Setup and commands

- Node 24 (`.nvmrc`). The pnpm version is pinned in `package.json`.
- Install `pnpm install --frozen-lockfile`; lint `pnpm lint`; format `pnpm format` (oxfmt, config in `.oxfmtrc.json`); CI fails a PR that `pnpm format:check` flags.
- Build and test everything: `pnpm -r build`, `pnpm -r test` (CI runs lint, a format check, test, then build).
- One package: `pnpm --filter <package name> test`, or run the script from its directory. `cli`'s `pretest` downloads the OpenAPI document (`pnpm fetch-openapi`, with `curl`) from `https://docs.terros.com/openapi/terros.yml` into the git-ignored `cli/terros.yml` when it is missing, so the first `cli` test run needs network access to docs.terros.com; rerun `pnpm fetch-openapi` there to refresh it.
- The CLI's API commands are generated at runtime from that document, not from code here. terros-inc/sales generates it from Zod schemas in `packages/openapi` (public paths in `src/paths/index.ts`, built-in command names in `src/cliBuiltins.ts`; signed-in staff get those plus `src/internalPaths.ts` from `GET /openapi`), and `apps/docs` publishes it. A missing or renamed API command is a change there; its `packages/openapi/AGENTS.md` has the rules.
- There is no root type-check script.

## Engineering approach

Think ambitiously, build economically. Before settling on a design, picture what solving the problem properly would look like, then build the nearest step in that direction that fully solves today's problem. Prefer the design with the fewest concepts over the smallest patch, and don't add abstractions, configuration or infrastructure for a need that doesn't exist yet.
Comments explain why, not what.

## Integrations

Don't give an integration a `disabled` or kill-switch config option that only stops its scripts. Connect runs a script, outgoing or incoming, only while its install is active and that install script is enabled, so those two switches stop it. Options that change what a script does, such as a dry run, are fine.

- [AccuLynx](integrations/acculynx/AGENTS.md) — bidirectional CRM sync
- [Airtable](integrations/airtable/AGENTS.md) — scheduled Airtable sync
- [Apptoto](integrations/apptoto/AGENTS.md) — appointment reminder sync
- [Builder Prime](integrations/builderprime/AGENTS.md) — one-way lead and meeting sync
- [DocuSign](integrations/docusign/AGENTS.md) — webhook account updates
- [Gaiia](integrations/gaiia/AGENTS.md) — lead handoff and order status sync
- [GoHighLevel](integrations/gohighlevel/AGENTS.md) — bidirectional CRM sync
- [HubSpot](integrations/hubspot/AGENTS.md) — creates a deal when an account reaches a chosen stage
- [JobNimbus](integrations/jobnimbus/AGENTS.md) — bidirectional CRM sync
- [LeadPerfection](integrations/leadperfection/AGENTS.md) — sends leads at a chosen stage, polls appointment results and job statuses back
- [Real Green](integrations/realgreen/AGENTS.md) — sends a lead when an account reaches a chosen stage
- [Salesforce](integrations/salesforce/AGENTS.md) — scheduled status sync
- [ServiceTitan](integrations/servicetitan/AGENTS.md) — scheduled appointment sync
- [Slack Alerts](integrations/slack-alerts/AGENTS.md) — posts to a Slack channel when an account enters a chosen stage
- [Terros Mirror](integrations/terros-mirror/README.md) — demo: copies new accounts to a second Terros company
- [Zoho](integrations/zoho/AGENTS.md) — bidirectional lead sync

### Adding a new integration

1. Create the Connect app record first, before scaffolding `integrations/<name>/`: `terros connect app add --app.name <name>` returns the new `appId`.
2. Use that real `appId` from the start in `integrations/<name>/terros.json` and anywhere else the code or docs name the app, so the first PR already carries it. Never commit a placeholder `appId` (such as `App.example` or `App.placeholder`) or plan a later PR or step to swap it in.
3. Add the integration to the hardcoded list in `.github/workflows/publish-integrations.yml` (see [RELEASING.md](RELEASING.md#integrations-publish-integrationsyml)).

## Testing

Test in proportion to risk: logic, mapping and parsing of external payloads, auth, idempotency and retries, and a regression test with each bug fix.
Don't test simple data objects, pass-throughs, routine wiring, help or message wording, or a new schema field, and there is no coverage target.
Each nontrivial test should name the realistic bug it prevents. Extend an existing test, or add one behavioral test, rather than a new file of mocks.
Hide the ugly: a test of simple code only repeats it, so isolate unavoidable complexity and test only that part.

### CLI smoke suite

The smoke suite runs separately from unit tests against the built CLI. The discovery check, [cli/smoke/discovery.mjs](cli/smoke/discovery.mjs), runs `terros account get --help` and requires both a freshly cached backend OpenAPI schema containing `/account/get` and full-path command help. Bundled schema fallback cannot pass. Discovery includes the loader's profile lookup; it does not execute an account command. The authenticated user lookup check, [cli/smoke/user.mjs](cli/smoke/user.mjs), runs `terros api call user/profile` and validates the response without printing profile data. The invalid-key check, [cli/smoke/auth.mjs](cli/smoke/auth.mjs), runs `terros whoami` with a dummy invalid key and requires a normal non-zero exit, a clear authentication error and no stack trace.

The [CLI smoke workflow](.github/workflows/cli-smoke.yml) uses the `staging` GitHub environment and its `TERROS_API_KEY` secret, owned by a Terros-internal staging user with access to `/openapi`. It hardcodes `TERROS_API_ENDPOINT: https://api.staging.terros.com`; do not reuse the production publishing key from the `terros` environment. The job runs on default-branch pushes or manual runs of that branch and skips on `pull_request`, so PR code never runs with the secret. The first step, `Check staging API key` (`id: configuration`), checks for a non-whitespace key before checkout. Every remaining step is gated on `steps.configuration.outputs.available == 'true'`; a missing or whitespace-only key skips those steps successfully. Only the configuration check, discovery step and user-lookup step receive the staging key. The invalid-key step shares those gates but needs only the endpoint and its own dummy key.

To run locally from the repository root after installing dependencies, supply an authorized staging key through the environment (never commit it):

```sh
pnpm --filter @terros-inc/cli fetch-openapi
pnpm --filter @terros-inc/cli... build
export TERROS_API_ENDPOINT=https://api.staging.terros.com
export TERROS_API_KEY_STAGE_STAGING='<authorized-staging-api-key>'
pnpm --filter @terros-inc/cli smoke
pnpm --filter @terros-inc/cli smoke:user
pnpm --filter @terros-inc/cli smoke:auth
```

Without a non-whitespace `TERROS_API_KEY_STAGE_STAGING` (the scripts read the selected environment's key variable, never the generic `TERROS_API_KEY`), discovery and user lookup print `SKIP` and exit successfully. With a key, `TERROS_API_ENDPOINT` is required; neither script defaults to production. The invalid-key script requires an explicit endpoint but runs independently without the staging secret. All three use a temporary `HOME`, ignore saved CLI logins, and remove that directory afterward. Failures exit with code 1. Discovery and invalid-key failures print the error message and any CLI stderr with every occurrence of the key replaced by `[REDACTED]`; user-lookup failures fully redact error details and CLI stderr to avoid exposing profile data.

To add a check, put it in its own script under `cli/smoke/` and give it its own step in `.github/workflows/cli-smoke.yml`, following the existing sibling checks. Gate the step on the same configuration output, set the explicit staging endpoint and supply the staging key only if the check needs it, and invoke the new script separately. Use a fresh temporary `HOME` with cleanup, skip authenticated checks successfully when the key is unset or whitespace-only, and redact the key from error messages and CLI stderr before printing failures. Keep checks separate so a failure identifies which behavior broke.

## Publishing

- `sdk` and `cli` publish to npm through the manual `publish.yml` workflow. It only stages the version; a `terros-inc` npm org member must approve it on npmjs.com before it is live. See `RELEASING.md`.

## Customer data and confidentiality

This repository is public: anything pushed here, PR text and its edit history included, is permanent public record.

- Never put customer or company names, people's names, Terros IDs (`C.`, `U.`, `Program.`, `Account.` and so on), emails, phone numbers, addresses, internal Slack or Linear links to customer cases, or customer business details into code, tests, fixtures, docs, commit messages, branch names, PR titles or bodies, or review comments.
- Use synthetic placeholders (`C.example`, `user@example.test`, "Acme Solar") and describe a real case generically ("a customer's CRM sync sent a false alert"). A Linear issue's real case (company, people, IDs, config) stays in Linear.
- Check before you push: `git config core.hooksPath .githooks` turns on `scripts/check-public-data.mjs` as a pre-push hook, and the `Public data` workflow runs it on every PR's commits, branch name, title and body. It refuses Terros IDs, emails, phone numbers and the customer names in `PUBLIC_DATA_DENYLIST` (kept privately, never committed here); it does not catch everything above, so still read your diff and PR text. In CI only the default branch's copy of the check ever gets that secret: `public-data-trusted.yml`, a `pull_request_target` job that reads the PR's commits as data and skips fork PRs, while `public-data.yml` (`pull_request`) runs the PR's own copy with no secret (`scripts/public-data-workflow.test.mjs` asserts this). Never give the secret to a step that runs PR code.
- The check reads every commit's message, author and committer, added lines (binary files as text) and file paths (renames too), merge commits included (what a merge adds beyond git's own merge of its parents). It flags a Terros ID by this exact rule: a prefix `C`, `U`, `Program`, `Account`, `Role`, `Group` or `Team`, not after a letter, digit, `_` or `.`; then `.` or `:`; then a key of 4 or more letters, digits, `_` or `-`, not followed by `(`, that names no placeholder (example, placeholder, sample, fake, test, dummy) and has a digit or mixes case with two or more capitals. So `C.example`, `Role.manager`, `Role.ADMIN`, `Team.teamId` and `Program.Status` pass; an all-lowercase or all-capital key without a digit passes too.
- The script is a copy of terros-inc/sergeant `packages/runner/container/check-public-data.mjs`; change it there and copy it here unchanged.
