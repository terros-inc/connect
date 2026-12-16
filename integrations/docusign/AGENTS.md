# DocuSign integration

This integration follows the standard layout: `package.json`, `tsconfig.json`, `vitest.config.ts`, `src/` and `terros.json`. Use `integrations/gohighlevel` as the reference layout.

`terros.json` holds the `appId` and scripts. Each script declares `name`, `entrypoint`, `type`, `configSchema`, `authSchema`, `permissions` and optionally `slug`. Script types are `incoming` (webhook), `outgoing` (needs `dataType`) and `scheduled` (needs `cron`); their schema is `cli/src/connect/configSchema.ts`.

Wrap handlers with `wrapConnectHandler` from `@terros-inc/sdk`; it supplies the Terros client. Tests use Vitest globals, live beside the code in `src/*.test.ts`, load workspace dependencies from source and must not call live vendor APIs. Follow the testing rules in the root `AGENTS.md`.

Type-check with `pnpm exec tsc --noEmit` here (`build` runs `tsc`). The integration version is the `package.json` version; bump it before publishing because a deployed version cannot be republished, while a draft can be re-uploaded. Publish only through the manual `publish-integrations.yml` workflow. It bundles without type-checking, merging does not publish, and its integration list is hardcoded.

## Send once

Docusign Send creates an envelope only when an account enters `triggerStageId`. `src/claim.ts` keeps the record in the custom field named by `claimFieldId`, never in `externalLeadId`, which other Connect apps on the same CONNECT webhook own. The record is `sending:`, `sent:` or `failed:`, then the stage entry (the time of the account's latest move into the trigger stage in its workflow history), then detail. A record for an earlier entry never blocks the current one, so entering the stage again sends again even if no delivery for the exit arrived. Send also empties a record when it sees the account outside the trigger stage, which only tidies the field.

Send does not need to be limited to the trigger stage: give it every account change so it can tidy the record, and let it skip the rest. The envelope carries `transactionId` and a `terrosSendAttempt` custom field, both `<account ID>:<entry>`, so one attempt can be found among earlier agreements for the same account.

The API has no conditional save on a custom field, so two deliveries that read an empty record at the same moment are separated by writing a token and reading it back. That narrows the race but is not exclusive. An envelope request that may have been created is never retried: the `sending:` record stays until someone empties it.
