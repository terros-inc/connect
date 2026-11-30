# Apptoto appointment integration

This Connect app keeps Terros appointments and Apptoto reminders together:

- **Terros → Apptoto:** creating or updating a Terros appointment creates or updates its Apptoto event; cancelling the appointment deletes that event so Apptoto stops its reminders.
- **Apptoto → Terros:** a confirmation, not-coming response, or reschedule request can move the appointment's account to a configured Terros stage. Updating an Apptoto event's time reschedules the linked Terros appointment, and deleting the event deletes the Terros appointment.

Only events originally synced from Terros are changed in Terros. Apptoto-only events are ignored.

## Before installing

You need:

- An Apptoto account on any plan. API and webhook access are included; see [Apptoto pricing](https://www.apptoto.com/pricing).
- The account username (its email address) and an API key from **Settings → Integrations**. See [Apptoto API keys](https://www.apptoto.com/apptoto-manual/article/connecting-apptoto-to-your-data/api-keys/).
- The ID of the one Apptoto calendar this install will sync.
- The required auto-message templates already configured and enabled in the Apptoto portal. The app does not create templates or add `#auto` to events.
- Optionally, a Terros account stage for each participant response you want to act on.
- A dedicated, low-privilege Terros API key for the incoming webhook URL. This is separate from the Apptoto API key stored in the install.

There is no Apptoto sandbox. Configure and verify the integration with a live or trial Apptoto account.

## Install and configure

Enable both scripts on the same Connect install, then enter these values:

### Install secrets

| Name       | Value                                                 |
| ---------- | ----------------------------------------------------- |
| `username` | The Apptoto account email.                            |
| `apiKey`   | The Apptoto API key from **Settings → Integrations**. |

The two scripts share these install secrets.

### Script config

| Name                    | Script(s)        | Value                                                                                                                                                                                                     |
| ----------------------- | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `calendarId`            | Sync and Webhook | The ID of the single Apptoto calendar to sync. Use the same value for both scripts.                                                                                                                       |
| `responseStageMappings` | Webhook only     | Optional mapping from `participant_confirmed`, `participant_not_coming`, and `participant_needs_reschedule` to Terros account stages. Leave a response blank to keep the current stage for that response. |
| `dryRun`                | Sync and Webhook | Turn on to log the changes the script would make without writing them. Use this to verify configuration before enabling writes.                                                                           |
| `disabled`              | Sync and Webhook | Kill switch. Turn on to make the script do nothing.                                                                                                                                                       |

Start with `dryRun` on and `disabled` off. Check both scripts' run logs with a representative appointment and response, then turn `dryRun` off to enable writes.

## Subscribe Apptoto webhooks

Apptoto does not sign webhook deliveries. Protect the endpoint by appending a dedicated Terros API key to this install's **Apptoto Appointment Webhook** incoming script URL using the exact query parameter `apiKey`:

```text
https://<terros-api>/connect/incoming/<install-id>/apptoto-appointment-webhook?apiKey=<dedicated-terros-api-key>
```

The `apiKey` in this URL is the webhook's secret and must be a **Terros** API key owned by a user in the install's company. It is not the Apptoto `apiKey` in Install Secrets. Give the dedicated key only the permissions the incoming script needs: `account:save`, `event:read`, `event:save`, `event:delete`, and `event:manage`. Treat the full URL as a secret and rotate the key if the URL is exposed.

Subscribe that same URL to all five event types:

- `participant_confirmed`
- `participant_not_coming`
- `participant_needs_reschedule`
- `event_updated`
- `event_deleted`

### In the Apptoto portal

Open **Settings → Integrations → Webhooks** and create one enabled webhook per event type above. Use the complete secret-bearing URL for each. Apptoto's delivery log on that page can be used to inspect or retry failed deliveries.

### With the Apptoto API

Alternatively, create one webhook per event type with [`POST /v1/webhooks`](https://apidocs.apptoto.com/reference/v1webhooks-1). For example:

```sh
webhook_url='https://<terros-api>/connect/incoming/<install-id>/apptoto-appointment-webhook?apiKey=<dedicated-terros-api-key>'

for event_type in \
  participant_confirmed \
  participant_not_coming \
  participant_needs_reschedule \
  event_updated \
  event_deleted
do
  curl --fail-with-body \
    --user '<apptoto-username>:<apptoto-api-key>' \
    --header 'Content-Type: application/json' \
    --data "{\"event_type\":\"${event_type}\",\"url\":\"${webhook_url}\",\"enabled\":true}" \
    https://api.apptoto.com/v1/webhooks
done
```

The app does not auto-register subscriptions. Manual portal or API setup is required. See Apptoto's [webhook payload and delivery documentation](https://apidocs.apptoto.com/reference/webhook-payloads) for delivery behavior; webhook requests are unsigned, so do not omit the URL key.

## Trial-account test plan

Run this after publishing against a disposable Apptoto trial account. Use only synthetic records, such as an account named **Example Household** and appointments titled **Trial reminder check**. Keep the Apptoto delivery log and both Connect script run logs open while testing.

1. Turn `dryRun` off for both scripts. In Terros, create a future **Trial reminder check** appointment linked to **Example Household**. Confirm that exactly one event appears on the configured Apptoto calendar with the same time and the account's synthetic participant details.
2. Move the Terros appointment. Confirm that the existing Apptoto event moves instead of a second event being created.
3. Cancel the Terros appointment. Confirm that the Apptoto event is deleted or cancelled and will send no reminder.
4. Create a fresh linked test appointment for each remaining scenario. From Apptoto's webhook test or delivery tools, fire or simulate `participant_confirmed`, `participant_not_coming`, and `participant_needs_reschedule`. After each delivery, confirm that the linked Terros account moves to the configured stage. Repeat one response whose mapping is blank and confirm that the account's stage does not change.
5. Change a fresh event's time in Apptoto and deliver `event_updated`. Confirm that the linked Terros appointment moves to the new start time and duration, with no duplicate appointment.
6. Delete a fresh event in Apptoto and deliver `event_deleted`. Confirm that the linked Terros appointment is cancelled or removed.
7. Send a webhook once without the URL's `apiKey` and once with a placeholder wrong value. Confirm that both requests are rejected, neither appears as a Connect script run, and no Terros account or appointment changes.
8. Deliver an event webhook whose `external_id` is a synthetic value that does not identify a Terros event. Confirm that the delivery succeeds without creating or changing a Terros appointment.

For every accepted delivery, confirm a successful entry in Apptoto's delivery log and the corresponding Connect run log. Remove the synthetic records and rotate the dedicated webhook API key when the test is complete.

## Limits and scope

- One Apptoto calendar is supported per install. Use another install for another calendar.
- The Apptoto API cannot move an existing event between calendars. If `calendarId` changes while a linked event remains on the old calendar, the app skips that event rather than moving it.
- Apptoto has no sandbox; test against a live or trial account with `dryRun` enabled first.
- OAuth, Apptoto booking pages, and two-way SMS or a Terros conversation inbox are out of scope.
- Merging this package does not publish it. Publishing is a separate human step performed by the issue owner through the manual `publish-integrations.yml` workflow.
