# DocuSign integration

This integration follows the standard layout: `package.json`, `tsconfig.json`, `vitest.config.ts`, `src/` and `terros.json`. Use `integrations/gohighlevel` as the reference layout.

`terros.json` holds the `appId` and scripts. Each script declares `name`, `entrypoint`, `type`, `configSchema`, `authSchema`, `permissions` and optionally `slug`. Script types are `incoming` (webhook), `outgoing` (needs `dataType`) and `scheduled` (needs `cron`); their schema is `cli/src/connect/configSchema.ts`.

Wrap handlers with `wrapConnectHandler` from `@terros-inc/sdk`; it supplies the Terros client. Tests use Vitest globals, live beside the code in `src/*.test.ts`, load workspace dependencies from source and must not call live vendor APIs. Follow the testing rules in the root `AGENTS.md`.

Type-check with `pnpm exec tsc --noEmit` here (`build` runs `tsc`). The integration version is the `package.json` version; bump it before publishing because a deployed version cannot be republished, while a draft can be re-uploaded. Publish only through the manual `publish-integrations.yml` workflow. It bundles without type-checking, merging does not publish, and its integration list is hardcoded.

## Send once

Docusign Send creates an envelope only when an account enters `triggerStageId`. `src/claim.ts` keeps one latest record in the custom field named by `claimFieldId` (never `externalLeadId`, which other Connect apps on the same CONNECT webhook own): `sending:`, `sent:` or `failed:`, then the stage entry, then detail. The field holds only the newest entry Send has claimed, and entry times only grow, so an entry no later than the record's is already handled. That includes an undo or a rewritten history that reaches back to an entry that sent before the newest one did. A later entry sends: entering the stage again after a decline sends again, even if no delivery for the exit ever arrived.

The entry is sales's current stage entry (`findCurrentWorkflowStageEntry`): the oldest item of the run of the trigger stage that ends the account's workflow history, so an action that keeps the stage is not a new entry. When history does not end in the trigger stage (the legacy status path writes none, and a caller can backdate a move or write its own), Send logs a warning that the agreement was not sent and sends nothing.

Recipients and tab values come from the stored account read with the entry, not from the delivery, so a delayed delivery from an earlier entry cannot send its old data. If the claim's read-back finds the account left the stage or entered it again, Send releases its claim and sends nothing. Send never clears a record otherwise, and an install may filter its webhook to the trigger stage, which must not be a stage Docusign's own callbacks move accounts into.

The envelope carries `transactionId` and a `terrosSendAttempt` custom field, both `<account ID>:<entry>`. Only Docusign's own error object (an `errorCode` on a 4xx other than 429) counts as a refusal. A 5xx, a lost answer, any other 4xx, and a 2xx for an envelope whose status is not a dispatched one (sent, delivered, signed, completed, declined, voided) leave the attempt unresolved: Send never retries it and a lookup that finds nothing does not resolve it. Recovery by hand replaces the record only while the field still reads the claim token the error message names.

The claim, its release and the final settle are each one conditional save (`onlyIfCustomField` on account update): it applies only while the field still holds what Send read, an empty field meaning empty, and otherwise fails with Conflict, which Send never retries and which stops it before Docusign is called. So of any deliveries that read the same record exactly one claims. If the answer to a conditional save is unknown, Send reads the field back and goes on only if it holds its own token. The save carries no stage condition, so the read-back after the claim also checks the stage entry and releases the claim if the account left or re-entered. Send is not released before the option is live in production.
