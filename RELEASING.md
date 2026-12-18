# Releasing

How to release `@terros-inc/cli` and `@terros-inc/sdk` to npm, and how integration publishing differs.

A green **Publish to npm** run does not mean the release is live. The workflow uses npm staged publishing, so each
run only stages the version. Someone in the `terros-inc` npm organization has to approve it on npmjs.com before
anyone can install it.

## npm packages: `@terros-inc/cli` and `@terros-inc/sdk`

### 1. Bump the version

Change `version` in `cli/package.json` or `sdk/package.json`, open a PR, and merge it to `main` before you publish.
The workflow publishes whatever version is in the package's `package.json` on `main`. npm does not accept a version
that has already been published.

For the CLI, add the version's entry to `cli/CHANGELOG.md` in the same PR; that entry is the release notes. A change
that renames or removes commands is breaking: bump the major version and mark it **BREAKING**, listing each old →
new command name.

### 2. Run the Publish to npm workflow

In GitHub, go to **Actions → Publish to npm** (`.github/workflows/publish.yml`), click **Run workflow**, choose the
`main` branch, and pick the package: `sdk` or `cli`. The default is `sdk`, so change it when you release the CLI.

The workflow only publishes from `main`:

- The job has `if: github.ref == 'refs/heads/main'`. If you start it from another branch the job is **skipped**, not
  failed, and nothing is published.
- The job runs in the `npm` GitHub environment, which only allows deployments from `main`.

The job installs dependencies, runs `pnpm -r build`, and then runs `pnpm stage publish --provenance` in the package
directory. It does not run lint or tests (the Compile workflow runs those on PRs and on `main`). It does not create a
git tag or a GitHub release.

The workflow uses npm trusted publishing: it gets an OIDC token from GitHub (`id-token: write`), so there is no npm
token secret. `--provenance` attaches a signed provenance statement to the package.

The package's `prepack` script runs during publish. For the CLI, `prepack` downloads the current OpenAPI spec from
`https://docs.terros.com/openapi/terros.yml` and rebuilds, so the published CLI bundles the spec that is live when you
publish, not a copy committed to the repository. The CLI only falls back to that bundled copy when it cannot fetch the
live spec, so a new endpoint does not need a release; see
[New API endpoints](cli/README.md#new-api-endpoints).

Before it rebuilds, `prepack` runs `pnpm check-schema` (`cli/src/releaseSchema.ts`) on that download and fails the
publish when:

- the spec does not build a valid command tree: an endpoint path lands on a built-in command (`/connect/publish`),
  two paths map to one command, or a path uses `help`. The CLI would fail such a schema's commands at runtime,
  `terros auth login` included.
- a built-in command is missing from the spec's `x-terros-cli-builtins` list. The API's OpenAPI lint only rejects
  paths that land on the built-ins in that list, so a new built-in is added to it, and the docs deployed, before the
  release that adds it.

Run `pnpm check-schema` in `cli` (after `pnpm fetch-openapi` and `pnpm -r build`) to check the live spec before you
start the workflow.

#### CLI release tracking in Linear

After a successful CLI stage publish, the workflow syncs a Linear release using the version from `cli/package.json`
and lets Linear autogenerate the release notes. This happens **before npm approval**, so a Linear release does not
mean the package is available to install. The checkout uses the default shallow depth; the Linear release CLI
deepens history as needed to find the release baseline. There is no path filter that could exclude changes to the
CLI's workspace dependencies. SDK publishes do not sync to Linear.

Before this sync can work, create a scheduled production release pipeline named **CLI** in Linear under
**Settings → Releases**, then store its **pipeline access key** (not a personal API key) as `LINEAR_ACCESS_KEY` in
GitHub's existing `npm` environment. The workflow does not create the pipeline or the secret.

Version reading and Linear sync are non-blocking: a failure in either step leaves the npm stage successful. Check
those steps in the workflow log; npm approval is still required below.

### 3. Approve the staged version

When the run succeeds, the version is only **staged**. The end of the publish step's log looks like this:

```text
✅ Staged package @terros-inc/cli@1.0.25
+ @terros-inc/cli@1.0.25 (staged with id <stage id>)
```

A member of the `terros-inc` npm organization has to approve it. Open the package's versions page and approve the
staged version:

- CLI: https://www.npmjs.com/package/@terros-inc/cli?activeTab=versions
- SDK: https://www.npmjs.com/package/@terros-inc/sdk?activeTab=versions

Whoever runs the workflow (a person or a bot) must hand the approver this link, along with the package and version
that was staged. Until someone approves it,
`npm view @terros-inc/cli version` still shows the previous version.

### 4. Verify the release

After approval, check that the new version is live:

```sh
npm view @terros-inc/cli version      # or @terros-inc/sdk
npm install -g @terros-inc/cli@<version>
terros --version
```

For the SDK, `npm view @terros-inc/sdk version` is enough. Both packages publish under the `latest` dist-tag
(`publishConfig.tag`).

### 5. Approver access

Approvers are members of the `terros-inc` npm organization. Membership is managed in that organization's member
settings on npmjs.com. Ask an organization owner if you need access.

## Integrations: `publish-integrations.yml`

Integrations under `integrations/*` do **not** follow the npm process. They are published to the Terros platform,
not to npm, and there is no staging or approval step.

- In GitHub, go to **Actions → Publish Integrations** (`.github/workflows/publish-integrations.yml`), run it on
  `main`, and pick the integration.
- Before review, run `pnpm exec terros connect validate` from the integration directory. It checks every script
  payload against the server schema and reports all invalid fields together; `pack` and `publish` run the same check
  automatically. For example, `configSchema` must be an array such as `[{ "name": "region", "type": "string" }]`.
- The workflow builds the workspace and runs `pnpm run publish` (`terros connect publish`) in the integration's
  directory. It uses the workspace's own CLI, not the version on npm, so you do not need an npm release first.
- It authenticates with the `TERROS_API_KEY` secret in the `terros` GitHub environment. That environment only allows
  deployments from `main`, so a run from another branch fails.
- The version is the integration's `package.json` `version`. A successful run marks that version `deployed`
  straight away. A version that is already deployed cannot be published again, so bump the version first. A version
  left in `draft` (for example after a failed run) can be published again.
- Each publish also sets the app's help docs (the marketplace Documentation tab) to the integration's `DOCS.md`, or
  `README.md` when there is no `DOCS.md`, next to `terros.json`. Write `DOCS.md` when the README holds developer notes
  (building, testing, internals) that customers installing the app should not read. An empty or whitespace-only file
  counts as missing; with neither file, the app's docs are left as they are. The markdown is sent as is: relative links and images do not resolve in the marketplace,
  so use absolute URLs there.
- The list of integrations is hardcoded in the workflow, so a new integration has to be added to it.

### Marketplace listing: policy links and logo

A publish sets only the app's documentation and repository. Set the rest of the listing on the Connect app record
with `terros connect app update` or in **Integrations → Developer**, not in `terros.json`, which accepts only `appId`,
`repository` and `scripts`.

- **Privacy policy and terms:** for an integration with a third-party vendor, `privacyPolicy` and `termsOfService`
  are URLs on that vendor's own website, never `terros.com` or another Terros page: the listing describes the
  vendor's service. For example, the Gaiia integration links `https://gaiia.com/privacy-policy` and
  `https://gaiia.com/terms`.
- **Logo:** commit the vendor's official logo as `integrations/<name>/logo.png`, a square PNG like
  `integrations/gaiia/logo.png` (256×256), so it is versioned with the integration. Uploading it to the app is still
  a separate step; from the integration's directory run
  `terros connect app update --appId <appId> --uploadFile uploadAvatarUrl=logo.png`.
