# DocuSign integration

This integration follows the standard layout: `package.json`, `tsconfig.json`, `vitest.config.ts`, `src/` and `terros.json`. Use `integrations/gohighlevel` as the reference layout.

`terros.json` holds the `appId` and scripts. Each script declares `name`, `entrypoint`, `type`, `configSchema`, `authSchema`, `permissions` and optionally `slug`. Script types are `incoming` (webhook), `outgoing` (needs `dataType`) and `scheduled` (needs `cron`); their schema is `cli/src/connect/configSchema.ts`.

Wrap handlers with `wrapConnectHandler` from `@terros-inc/sdk`; it supplies the Terros client. Tests use Vitest globals, live beside the code in `src/*.test.ts`, load workspace dependencies from source and must not call live vendor APIs. Follow the testing rules in the root `AGENTS.md`.

Type-check with `pnpm exec tsc --noEmit` here (`build` runs `tsc`). The integration version is the `package.json` version; bump it before publishing because a deployed version cannot be republished, while a draft can be re-uploaded. Publish only through the manual `publish-integrations.yml` workflow. It bundles without type-checking, merging does not publish, and its integration list is hardcoded.

## Send once

Docusign Send creates an envelope only when an account enters `triggerStageId`. `src/claim.ts` keeps the record in the custom field named by `claimFieldId` (`sending:`, `sent:` or `failed:` plus detail), never in `externalLeadId`, which other Connect apps on the same CONNECT webhook own. Send empties the record when an account is outside the trigger stage, so entering the stage again sends again. The API has no conditional save on a custom field, so two parallel deliveries are separated by writing a token and reading it back, which narrows the race but is not atomic. An envelope request that may have been created is never retried: the `sending:` record stays until someone empties it.
