# AccuLynx operations runbook

Use this runbook to release the integration, install it for one or more AccuLynx locations, and demonstrate a test record. The [README](README.md) is the configuration and behavior reference.

Never put an API key in script config, logs, screenshots, tickets, or this repository. Use the install's secret field. Use placeholders such as `Location A`, `Team.market-a`, `S.sold-example`, and `A.contract-example` while preparing configuration outside the target environment.

## Confirm the data flow first

Record the answers before installing anything:

- [ ] Does the company need Terros to create AccuLynx contacts, jobs, or neither?
- [ ] Should a Terros account be sent only when it reaches Sold? If so, record the Sold stage ID for `triggerStages`; do not rely on a stage name when an ID is available.
- [ ] Does the company need later Terros changes sent to the linked AccuLynx record? If so, confirm the `syncUpdates` fields and state-field setup described in the README.
- [ ] Does the company need AccuLynx job milestone or status changes to move Terros accounts?
- [ ] If both directions are enabled, should Webhook use `update` so only jobs created and linked by Send can update Terros, or is `upsert` deliberately required for jobs created in AccuLynx?
- [ ] For every AccuLynx milestone and status that can arrive, which Terros stage or action should the workflow Integration Mapping select? Include both `Dead` and `Cancelled` where applicable.
- [ ] Which Terros team IDs route accounts to each AccuLynx location? Confirm that the sets do not overlap and that every intended account has an assigned team or valid owner-team fallback.
- [ ] Who can create one AccuLynx API key and one webhook subscription per location, and who can verify records in both systems during the test session?

## Publish a new version

Publishing is a release-owner operation. Merging a change does not publish it.

1. On a branch from current `main`, update `integrations/acculynx/package.json` to a version that has not been deployed. A deployed version cannot be republished; a draft of the same version can be uploaded again.
2. From the repository root, install the pinned dependencies and validate the integration:

   ```sh
   pnpm install --frozen-lockfile
   pnpm --filter @terros-inc/sdk build
   pnpm --dir integrations/acculynx build
   pnpm --dir integrations/acculynx test
   ```

3. Merge the reviewed change and confirm required CI is green on `main`.
4. In GitHub Actions, open **Publish Integrations**, choose **Run workflow** on `main`, select `acculynx`, and run it. Do not run `terros connect publish` locally for this release.
5. Confirm the workflow completed successfully and that the published AccuLynx version matches `integrations/acculynx/package.json` on `main`. A workflow run is the release record; do not copy credentials or sensitive output elsewhere.

## Install and configure each location

Repeat this section for `Location A`, `Location B`, and every other AccuLynx location. Never reuse one location's API key or subscription for another location.

1. In the Terros Marketplace, select the published AccuLynx app version and create one install for the location. Leave both scripts off until their configuration has been reviewed.
2. In **Install Secrets**, set `apiKey` to the API key created by an AccuLynx administrator for this location.
3. Configure **AccuLynx Send** when Terros → AccuLynx is required:
   - Set `recordType` to `contact` or `job` according to the agreed flow.
   - Set `triggerStages` to the Sold stage ID, for example `S.sold-example`. This is the Sold-only gate for the first create. Do not leave it blank: blank allows a new account at any stage to be sent.
   - For multiple locations, set `accountFilterField` to the chosen team field, normally `teamId` or `owner.teamIds`, and set `accountFilterValues` to only this location's team IDs, such as `Team.market-a`. The stage gate and market filter both have to pass.
   - Set the other required Send values from the README. Keep `syncUpdates` off unless later updates are part of the agreed flow and its state field has been prepared.
   - Turn `testMode` **on before enabling Send**. Keep it on throughout configuration and the dry run.
4. Configure **AccuLynx Webhook** when AccuLynx → Terros is required:
   - Set `workflowId` and choose `requestType`; prefer `update` unless creation from AccuLynx was explicitly agreed.
   - Configure the workflow's Integration Mapping from each AccuLynx source value (`Milestone > Status`, or the milestone alone) to the intended Terros stage/action ID. This is the recommended milestone-to-stage mapping. Use the legacy `milestoneStageMapping` only for an existing install that requires that override.
   - Create the location-specific URL and subscription exactly as described in the README, then set `subscriptionId` to the returned subscription ID.
5. Compare all location installs side by side: each has its own `apiKey` secret and `subscriptionId`, its Send market values name only that location, and its Sold stage and workflow mapping use the intended IDs.
6. Enable only the direction or directions agreed in the checklist. Send remains safe for the dry run because `testMode` is on.

## Test-session script

Use a synthetic test record that can be identified and removed according to the company's normal test-data policy. Run one location at a time.

### 1. Prepare and dry-run with no writes

1. Confirm the install has the intended published version and location-specific key.
2. Confirm `testMode` is **on** before creating or moving the test account. It must stay on for every dry-run event. Do not test the Webhook direction yet: `testMode` protects Send, not incoming webhook writes.
3. If Send is enabled, verify `triggerStages` contains only the Sold stage ID and the market filter contains only the test location's team value.
4. Create or select an unlinked Terros test account in the test location, but outside the Sold stage. Trigger Send and confirm the log says it was skipped for its stage. Confirm AccuLynx has no new contact or job and the Terros account has no new `externalLeadId`.
5. Move the same account to Sold. Confirm the Send log reports a successful read-only key check and a `DRY RUN:` contact payload and, for `recordType: job`, a job payload. Confirm again that AccuLynx has no new record and Terros has no new `externalLeadId`.
6. Test the market boundary before any real send: use an account assigned to a different location and confirm this install logs a market-filter skip.
7. Stop if the key check, stage gate, market routing, payload, or no-write verification is wrong. Correct the configuration and repeat the dry run with `testMode` still on.

### 2. Approved end-to-end send

This phase performs real writes and is not part of a dry run. Do it only in an approved live test session with the people responsible for both systems.

1. Reconfirm the exact account, location, expected contact/job type, and rollback or cleanup owner. Confirm no other account is about to enter Sold.
2. Turn `testMode` **off only now**, immediately before the one approved real send. If approval is withdrawn or the session pauses, turn it back on before continuing.
3. Trigger the Sold event for the approved test account once. Confirm the Send log reports the created AccuLynx ID and read-back result, the expected contact or job exists in the correct location, and the Terros account has the matching `externalLeadId`.
4. If AccuLynx → Terros is in scope, move the linked job to one agreed milestone/status. Confirm its subscription event is accepted and the Terros account moves to the stage/action selected by the workflow Integration Mapping. Do not use an unlinked job when `requestType` is `update`.
5. If both directions are in scope, confirm the inbound stage change does not create another AccuLynx record. If later outbound updates are enabled, change one agreed synced field and confirm the existing record is updated rather than duplicated.
6. Record pass or fail for each agreed direction, the install version, and the non-sensitive run identifiers. Turn Send off, or turn `testMode` back on, until the owner explicitly approves normal operation.

The dry run proves routing and payload selection without writes. Only the approved real-send phase proves an end-to-end sync.
