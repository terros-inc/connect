# DocuSign integration

This integration follows the standard layout: `package.json`, `tsconfig.json`, `vitest.config.ts`, `src/` and `terros.json`. Use `integrations/gohighlevel` as the reference layout.

`terros.json` holds the `appId` and scripts. Each script declares `name`, `entrypoint`, `type`, `configSchema`, `authSchema`, `permissions` and optionally `slug`. Script types are `incoming` (webhook), `outgoing` (needs `dataType`) and `scheduled` (needs `cron`); their schema is `cli/src/connect/configSchema.ts`.

Wrap handlers with `wrapConnectHandler` from `@terros-inc/sdk`; it supplies the Terros client. Tests use Vitest globals, live beside the code in `src/*.test.ts`, load workspace dependencies from source and must not call live vendor APIs. Follow the testing rules in the root `AGENTS.md`.

Type-check with `pnpm exec tsc --noEmit` here (`build` runs `tsc`). The integration version is the `package.json` version; bump it before publishing because a deployed version cannot be republished, while a draft can be re-uploaded. Publish only through the manual `publish-integrations.yml` workflow. It bundles without type-checking, merging does not publish, and its integration list is hardcoded.

## Send once

Docusign Send creates an envelope only when an account enters `triggerStageId`. `src/claim.ts` keeps the record in the custom field named by `claimFieldId`, never in `externalLeadId`, which other Connect apps on the same CONNECT webhook own. The record is `sending:`, `sent:` or `failed:`, then the stage entry, then detail. The entry is sales's current stage entry (`findCurrentWorkflowStageEntry`): the oldest item of the run of the trigger stage that ends the account's workflow history, so an action that keeps the stage is not a new entry. A record for an earlier entry never blocks the current one, so entering the stage again sends again. Send never clears the record, and it needs no delivery from outside the trigger stage; an install may filter its webhook to the trigger stage.

Send sends nothing, and says why in its log, when it cannot tell the entry: history that does not end in the trigger stage (the legacy status path writes none, and a caller can backdate a move or write its own history) is never guessed at. An undo back into the stage that rewrites history to its earlier form keeps the earlier entry and sends nothing.

The envelope carries `transactionId` and a `terrosSendAttempt` custom field, both `<account ID>:<entry>`. An attempt that may have created an envelope stays unresolved: Send never retries it, and an empty or failed Docusign lookup does not resolve it. Only one listed envelope whose status says it was dispatched counts as sent.

The API has no conditional save on a custom field, so two deliveries that read an empty record at the same moment are separated by writing a token and reading it back, and a finished send replaces only its own claim. That narrows the races but is not exclusive; a save that applies only if the field holds an expected value would close them.
