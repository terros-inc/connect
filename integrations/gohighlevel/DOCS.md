# GoHighLevel

Connects a Terros company to one GoHighLevel location. Four scripts, one install.

| Script                          | Slug                              | Direction            | What it does                                                                                                                                                                                                                       |
| ------------------------------- | --------------------------------- | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GoHighLevel Account Sync        | `gohighlevel-account-sync`        | Terros → GoHighLevel | On each account change: creates or updates the contact, syncs notes both ways, saves the contact ID on the account, and creates the opportunity when the account enters an opportunity stage. Skips an account with no closer yet. |
| GoHighLevel Opportunity Webhook | `gohighlevel-opportunity-webhook` | GoHighLevel → Terros | A GoHighLevel workflow reports the pipeline stage a contact moved to. Moves the matching Terros account to the matching stage and imports notes.                                                                                   |
| GoHighLevel Appointment Sync    | `gohighlevel-appointment-sync`    | Terros → GoHighLevel | Creates a GoHighLevel appointment for a Terros consultation, moves it when the Terros event moves, cancels it when the event is removed.                                                                                           |
| GoHighLevel Appointment Webhook | `gohighlevel-appointment-webhook` | GoHighLevel → Terros | A GoHighLevel workflow reports an appointment change. Moves or removes the linked Terros event.                                                                                                                                    |

Once an opportunity or appointment exists, GoHighLevel owns its stage, status and title. Terros only fills in a missing owner (opportunity) or moves an appointment in time and fills in a missing assignee.

## Setting up an install

1. In GoHighLevel, create a private integration token with access to contacts, notes, opportunities, pipelines, users, calendars and the location. The exact scope names are not verified here. Save it as the `privateIntegrationToken` secret on the install (all scripts except Appointment Webhook, which makes no GoHighLevel calls).
2. Fill in the settings for each script (below). The same value can be used across scripts.
3. In GoHighLevel, create a workflow that POSTs to each webhook script's URL:
   - Opportunity Webhook: send `customData.pipeline_stage` with the new stage name, plus the standard `location.id` and `contact_id`. Optionally also send `customData.pipeline_stage_id` (and `customData.pipeline_id`) for `stageIdMappings`; see Stage mapping.
   - Appointment Webhook: send the standard appointment payload (`location.id` and `calendar.*`).
4. Set `dryRun` to `true` first, check the run logs for `DRY RUN:` lines, then clear it.

## Settings

Switches are text. Blank or `false` (also `no`, `off`, `0`) is off. `true` (also `yes`, `on`, `1`) is on. Any other text, such as `ture`, counts as **on** and logs an error, so a typo makes a script do nothing or write nothing rather than run. Lists are comma-separated text; blanks around items are ignored.

| Setting                | Format                             | Scripts                               | Required | Default           | What it does                                                                                                                                                                                                                                                                                                                    |
| ---------------------- | ---------------------------------- | ------------------------------------- | -------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `locationId`           | text                               | all four                              | yes      | none              | The GoHighLevel location (sub-account). The Opportunity Webhook throws if a webhook comes from another location; the Appointment Webhook logs and ignores it.                                                                                                                                                                   |
| `pipelineId`           | text                               | Account Sync                          | yes      | none              | Pipeline where opportunities are looked up and created.                                                                                                                                                                                                                                                                         |
| `calendarId`           | text                               | Appointment Sync, Appointment Webhook | yes      | none              | Calendar whose appointments are synced. Appointments on other calendars are ignored.                                                                                                                                                                                                                                            |
| `stageMappings`        | key/value rows                     | Account Sync, Opportunity Webhook     | no       | none              | Overrides how stages match, see below.                                                                                                                                                                                                                                                                                          |
| `stageIdMappings`      | key/value rows                     | Opportunity Webhook                   | no       | none              | GoHighLevel stage ID → Terros stage. Checked before `stageMappings`; survives a stage rename, see below.                                                                                                                                                                                                                        |
| `contactFieldMappings` | key/value rows                     | Account Sync                          | no       | none              | Copies Terros account fields into GoHighLevel contact custom fields. Key: `account.<path>` (for example `account.owner.email`) or a custom field ID `CF.…`. Value: a merge field written exactly `{{ contact.field_key }}`. A value in any other form is skipped with a warning. Only text, numbers and true/false can be sent. |
| `opportunityStages`    | comma-separated Terros stage names | Account Sync                          | no       | `Appointment Set` | An account in one of these stages gets an opportunity if it has none. Names are matched ignoring case. Blank means the default.                                                                                                                                                                                                 |
| `opportunityIdFieldId` | `CF.…` custom field ID             | Account Sync                          | no       | none              | Receives the GoHighLevel opportunity ID. Without it the ID is not stored and each run searches for the opportunity again. A value not starting with `CF.` is ignored with a warning.                                                                                                                                            |
| `alertWebhookUrl`      | URL                                | Appointment Sync                      | no       | none              | Receives a JSON POST when a sync needs attention (see Alerts).                                                                                                                                                                                                                                                                  |
| `alertRecipients`      | comma-separated emails             | Appointment Sync                      | no       | none              | Copied into the alert JSON as `recipients`. Nothing is emailed by this integration.                                                                                                                                                                                                                                             |
| `disabled`             | switch                             | all four                              | no       | off               | Kill switch. When on, the script logs that it is disabled and does nothing.                                                                                                                                                                                                                                                     |
| `dryRun`               | switch                             | all four                              | no       | off               | Reads and logs what the script would write, and writes nothing.                                                                                                                                                                                                                                                                 |

Keys not listed here are ignored; each run logs them. `goHighLevelCompanyId` and `teamPipelines` appear in some older installs. Nothing reads either one: the company ID is looked up from the location, and every account uses `pipelineId`, so there is no per-team pipeline.

### Stage mapping

**Terros → GoHighLevel (Account Sync, when it creates an opportunity).** The account's Terros stage name is looked up in the `stageMappings` keys, ignoring case. The matching value is the GoHighLevel stage name. With no match the Terros stage name is used as is. The result must name exactly one stage in the pipeline, otherwise the run fails.

**GoHighLevel → Terros (Opportunity Webhook).** The GoHighLevel stage name is looked up in the `stageMappings` values, ignoring case, and the matching key is sent to Terros as the target stage. With no match the GoHighLevel stage name itself is sent. Terros accepts a stage or action ID, or a name listed in the workflow's integration mappings, and silently ignores anything else. So the key should be a Terros stage ID, or the workflow needs an integration mapping for that name. The webhook also records the GoHighLevel stage name on the account as its source status.

So one table serves both directions only if its keys can be both: a stage name suits outgoing, a stage ID suits incoming. With stage IDs as keys (as in the example below), incoming works and outgoing falls back to the Terros stage name. If two keys share a value, incoming uses the first.

**Matching by GoHighLevel stage ID (Opportunity Webhook).** A renamed GoHighLevel stage no longer matches its `stageMappings` name, and the webhook then sends the new name, which Terros ignores. `stageIdMappings` avoids that: its keys are GoHighLevel pipeline stage IDs, which never change, and its values are Terros stage IDs. Several stage IDs may share one Terros stage. When a stage ID matches, its Terros stage is sent; otherwise the webhook matches by name exactly as described above. The stage ID is taken from `customData.pipeline_stage_id` when the workflow sends it. Otherwise, and only when `stageIdMappings` has entries, the webhook searches GoHighLevel for the contact's opportunities (in `customData.pipeline_id` if sent). With one opportunity its stage is used. With several, it uses the one whose stage currently has the posted name; if that is not exactly one stage (for example two pipelines with a stage of that name), or the search fails, it logs `Could not look up the GoHighLevel stage ID` and matches by name. That never fails the run.

To switch an install over, no other change is needed: existing name mappings keep working.

1. Find the stage IDs: `GET /opportunities/pipelines?locationId=<location id>` lists every pipeline's stages with `id` and `name`. Once a workflow sends `customData.pipeline_stage_id`, the `No stageIdMappings entry matched pipeline stage <name> (<stage id>)` log line shows it too.
2. Add one `stageIdMappings` row per GoHighLevel stage: key the stage ID, value the Terros stage ID used in `stageMappings` today.
3. Optionally add `pipeline_stage_id` (and `pipeline_id`) to the workflow's custom data, which saves the opportunity search and removes any guess.
4. Check the run logs for `by stage ID` on the next stage change. `stageMappings` can stay as the fallback.

### Alerts

`alertWebhookUrl` receives `{ "text", "accountId", "eventId"?, "stage", "message", "recipients" }` as a JSON POST. Trigger:

- Appointment Sync: it refused to create or change an appointment (the linked appointment is missing, on another contact, or the create limit of 2 per event was reached).

Every alert is also logged as `GHL_SYNC_ALERT {…}`. A failed delivery is logged and never fails the sync. Alerts are still sent when `dryRun` is on.

## Worked example: Acme Solar

Acme Solar's Account Sync and Opportunity Webhook config, using placeholder values:

```json
{
  "locationId": "<location id>",
  "pipelineId": "<pipeline id>",
  "contactFieldMappings": {
    "CF.<custom field id>": "{{ contact.<field key> }}",
    "account.owner.email": "{{ contact.<owner email field key> }}"
  },
  "opportunityIdFieldId": "CF.<custom field id>",
  "opportunityStages": "<comma-separated Terros stage names>",
  "stageMappings": {
    "<Terros stage id 1>": "Stage A",
    "<Terros stage id 2>": "Stage B",
    "<Terros stage id 3>": "Stage C"
  },
  "dryRun": "",
  "goHighLevelCompanyId": "<unused>",
  "teamPipelines": { "<team id>": "<pipeline id>" }
}
```

- `dryRun: ""` is off.
- `stageMappings` uses Terros stage IDs as keys. A GoHighLevel move to `Stage A` therefore sends that stage ID to Terros, which accepts it directly. On the Terros → GoHighLevel side these ID keys never match a stage name, so Account Sync uses the Terros stage name (for example `Appointment Set`) as the GoHighLevel stage name; that stage must exist with that name in the pipeline.
- `contactFieldMappings` copies one custom field and the owner's email into two GoHighLevel contact fields.
- `goHighLevelCompanyId` and `teamPipelines` have no effect and can be removed from the install whenever someone is in there; leaving them does no harm.

## Logs worth searching

- `DRY RUN:` a script would have written something.
- `GHL_SYNC_ALERT` an alert was raised; `GHL_SYNC_ALERT delivery failed` the alert webhook did not accept it.
- `Missing required config`, `Unknown config key`, `Config key … is not used` the config needs attention.
- `Config disabled is …` or `Config dryRun is …` a switch holds text that is not true or false.
- `no closer yet` Account Sync skipped an account change with no closer. Expected when an account enters a stage before a booking or a dispatcher assigns the closer: Terros sends the closer's save its own webhook, the account syncs then, and nothing alerts.
- `No GoHighLevel user matched` a closer's email has no GoHighLevel user, so nothing is assigned.
- `no Terros account is linked to this contact, skipping` the Opportunity Webhook found no Terros account for the contact. Expected for appointments booked directly in GoHighLevel; it cannot tell that apart from a lost link, and nothing alerts.
- `pipeline stage is blank, so only notes are imported` the workflow posted no stage (a note-change trigger, or a contact with no opportunity). The stage write is skipped and notes are imported as usual.
- `No stageMappings entry matched pipeline stage` the GoHighLevel stage name was sent to Terros as is.
- `by stage ID` the Opportunity Webhook matched a `stageIdMappings` entry.
- `No stageIdMappings entry matched pipeline stage` the workflow sent, or the search found, a stage ID with no `stageIdMappings` row; the stage was matched by name as usual. The ID in parentheses is the one to add.
- `Could not look up the GoHighLevel stage ID` the opportunity search failed or could not tell which opportunity moved; the stage was matched by name instead.
