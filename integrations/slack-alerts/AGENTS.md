# Slack Alerts integration

This package holds the Slack Stage Alert handler. Follow the [GoHighLevel integration guidance](../gohighlevel/AGENTS.md) for the standard package layout, handler wrapper, tests, versioning and manual publish workflow. `README.md` is the customer-facing install guide published as the app's docs, so keep developer notes here.

The script is one-way, Terros to a Slack incoming webhook. The webhook URL is the install secret `webhookUrl` and is its own credential: it must start with `https://hooks.slack.com/`, and it is never logged or put in an error message. Slack answers `ok` with 200 and carries no message ID, so a post cannot be looked up or undone.

## Once per account and stage

The alert fires only for a delivery whose `workflowState.stageEnteredAt` is present, which Terros sets on the save that entered the stage and leaves out for an edit within it, an undo or a rollback. The custom field named by `sentStagesFieldId` holds the stage IDs already announced, comma-separated. It is never `externalLeadId`, which other Connect apps on the same webhook own, and a value that is not a stage list is never overwritten.

The stage is added with one conditional save (`onlyIfCustomField` with `customFieldsPatch`) before the post, so parallel deliveries post once, and a Conflict is read again and retried up to three times. The save is taken back out if Slack refuses or does not answer, so a retry can post. The account is read with `consistentRead: true` before every decision. A failure to take the stage back out is a `PermanentError` naming the stage to remove by hand. If the answer to the claim save is lost after it landed, the retry finds the stage listed and posts nothing; that loses one alert rather than risking a second.

The conditional save needs `Feature:AccountUpdateAtomicPatch` on for the installing company, as Docusign Send does (see `../docusign/AGENTS.md`).

Tests use `src/fakeSlack.ts`, which stubs `fetch` for the webhook and keeps accounts in memory with the same conditional-save conflicts, and must not call Slack.
