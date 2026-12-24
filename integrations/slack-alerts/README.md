# Slack Alerts Connect app

Posts a message to a Slack channel when a Terros account enters one of the workflow stages you choose, for example when a rep sets an appointment or closes a sale. It is one-way: nothing flows back from Slack, and Terros never changes the account except to remember which stages it has already announced.

## What it does

**Slack Stage Alert** (outgoing `Account`) runs on every account update. When the update is the one that moved the account into one of `triggerStages`, it posts one message to your Slack webhook. An account alerts **once per stage**: if the rep moves it out and back in, or Terros delivers the same move twice, the stage does not alert again. Entering a different trigger stage alerts for that stage.

An edit made while the account stays in the stage, such as a new note or phone number, never alerts. A move that Terros records as dated more than a minute before it was saved, as an integration sync or an import can, does not alert either.

The message is `messageTemplate`, then one `Label: value` line for each of your `extraFields` the account has a value for.

## Set it up

1. **Create the webhook.** A Slack workspace admin, or a member the admin allows, goes to [api.slack.com/apps](https://api.slack.com/apps), creates an app (**From scratch**), turns on **Incoming Webhooks**, clicks **Add New Webhook to Workspace** and picks the channel. Copy the webhook URL, which starts with `https://hooks.slack.com/services/`. Incoming webhooks are free on every Slack plan.
2. **Create the sent-stages field.** In Terros, add an account custom field of type text, for example `Slack alerts sent`, and copy its ID (`CF.…`). Nobody should edit it: the app writes the IDs of the stages it has announced there, separated by commas. You may hide it from reps; the install keeps its own access.
3. **Install the app** in Terros and put the webhook URL in the `webhookUrl` secret. Treat it like a password: anyone with it can post to your channel.
4. **Try it with `dryRun`.** Turn `dryRun` on, move a test account into a trigger stage and read the run's log: it shows the message the script would post. Nothing is posted or saved. Turn it off to go live.

## Settings

- `triggerStages` (required): comma-separated Terros stage names or stage IDs, for example `Appointment Set, Sold`. Case is ignored.
- `sentStagesFieldId` (required): the ID of the text custom field from step 2.
- `messageTemplate` (optional): the first line of the message. Default: `*{account}* reached *{stage}* (owner: {rep})`. Placeholders:
  - `{rep}`: the account owner's name, else their email, else `No rep`
  - `{account}`: the business name, else the resident's name, else the address
  - `{stage}`: the stage name
  - `{address}`: the account's address on one line

  Write the text in [Slack's mrkdwn](https://api.slack.com/reference/surfaces/formatting) (`*bold*`, `:emoji:`, `<!here>`). Values filled in from the account are escaped, so a name never starts a mention or a link.

- `extraFields` (optional): key a Terros custom field ID (`CF.…`) or an account field such as `resident.phone` or `address.postal1`; value the label shown in Slack, for example `Phone`. A field the account has no value for is left out.
- `dryRun` (optional): test mode described above.

## When an alert is not posted

- Slack answered with a rate limit or a server error: the run fails and Terros tries again, and the stage is not marked as announced until Slack takes the message.
- Slack refused the message, for example `no_service` for a deleted webhook, `invalid_token` or `channel_is_archived`: the run fails with Slack's reason and is not retried. Create a new webhook, update the `webhookUrl` secret, and move the account into the stage again.
- Slack gave no answer (a dropped connection): the run fails and is not retried, because Slack may already have posted the alert, so the stage stays marked as sent. Check the channel; if the alert is missing, remove that stage ID from the sent-stages field and move the account into the stage again.
- The sent-stages field holds something that is not a list of stage IDs: the script never overwrites it and fails the run. Clear the field, or point `sentStagesFieldId` at a field only this app uses.
- The run fails saying the field could not be saved: the install needs write access to the field, and the company's `Feature:AccountUpdateAtomicPatch` must be on. Nothing is posted until the field can be saved.
- To announce a stage again for one account, remove that stage's ID from its sent-stages field.
