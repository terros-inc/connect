# Acuity Scheduling appointment integration

This Connect app keeps Terros appointments and Acuity Scheduling appointments together:

- **Terros → Acuity:** creating a Terros appointment books an Acuity appointment for the linked account's resident; moving it reschedules that Acuity appointment; removing it cancels the Acuity appointment.
- **Acuity → Terros:** a scheduled or rescheduled appointment moves the linked Terros appointment to its time and sets the Terros appointment's duration to the Acuity appointment type's, so a Terros appointment takes the type's length once booked. A canceled appointment removes the linked Terros appointment. Each of scheduled, rescheduled and canceled can also move the appointment's account to a configured Terros stage.

Only appointments booked from Terros are changed in Terros. An appointment a client books in Acuity alone has no linked Terros appointment and is ignored.

## Before installing

You need:

- An Acuity account on the **Premium** plan. Acuity's API is not available on other plans, and there is no sandbox, so configure and verify the integration with a Premium account or a Premium trial.
- The account's numeric **User ID** and **API key**, from Acuity **Integrations → API** (see [Acuity's getting started guide](https://developers.acuityscheduling.com/docs/getting-started)).
- The ID of the one Acuity calendar this install will sync, and the ID of the Acuity appointment type given to appointments created from Terros. Both are listed by `GET /calendars` and `GET /appointment-types` in the [Acuity API](https://developers.acuityscheduling.com/reference).
- Optionally, a Terros account stage for each of scheduled, rescheduled and canceled.
- Terros built to accept Acuity's form-encoded webhook body and the `incomingAuth` option in script manifests. See [Platform requirements](#platform-requirements).

## Install and configure

Enable both scripts on the same Connect install, then enter these values:

### Install secrets

| Name     | Value                                                                       |
| -------- | --------------------------------------------------------------------------- |
| `userId` | The numeric Acuity user ID.                                                 |
| `apiKey` | The Acuity API key. Terros also uses it to verify each webhook's signature. |

The two scripts share these install secrets.

### Script config

| Name                       | Script(s)        | Value                                                                                                                                                     |
| -------------------------- | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `calendarId`               | Sync and Webhook | The numeric ID of the single Acuity calendar to sync. Use the same value for both scripts.                                                                |
| `appointmentTypeId`        | Sync only        | The numeric ID of the appointment type for appointments created from Terros. The type sets the appointment's duration; Terros's duration is not sent.     |
| `sendEmails`               | Sync only        | Turn on to let Acuity email the client when a Terros change creates, reschedules or cancels an appointment. Off by default, so Terros changes are silent. |
| `appointmentStageMappings` | Webhook only     | Optional mapping from `scheduled`, `rescheduled` and `canceled` to Terros account stages. Leave a webhook blank to keep the current stage.                |
| `dryRun`                   | Sync and Webhook | Turn on to log the changes the script would make without writing them. Use this to verify configuration before enabling writes.                           |

Start with `dryRun` on. Check both scripts' run logs with a representative appointment, then turn `dryRun` off to enable writes.

## Subscribe Acuity webhooks

Acuity signs each delivery with an HMAC-SHA256 of the request body, made with the API key of the user who created the webhook, in the `x-acuity-signature` header. The Webhook script declares that scheme, so Terros rejects an unsigned or wrongly signed request before the handler runs. Create the webhooks with the same user's API key as the install's `apiKey` secret.

Create one [dynamic webhook](https://developers.acuityscheduling.com/page/webhooks-webhooks-webhooks) per event, each with the Webhook script's URL as `target`:

```sh
webhook_url='https://<terros-api>/connect/incoming/<install-id>/acuity-appointment-webhook'

for event in appointment.scheduled appointment.rescheduled appointment.canceled
do
  curl --fail-with-body \
    --user '<acuity-user-id>:<acuity-api-key>' \
    --header 'Content-Type: application/json' \
    --data "{\"event\":\"${event}\",\"target\":\"${webhook_url}\"}" \
    https://acuityscheduling.com/api/v1/webhooks
done
```

The app does not register subscriptions. Acuity allows 25 webhooks per account, retries a failed delivery for 24 hours and disables a webhook after 5 days of failures; re-enable it through the API.

The webhook script accepts each delivery's `action` as `scheduled` or `appointment.scheduled`, and likewise for the other two, because Acuity's documentation does not say which spelling dynamic webhooks deliver. The `appointment.changed` and `order.completed` events are not handled; a delivery for either is logged and skipped.

## Platform requirements

- **Form-encoded webhook bodies.** Acuity's notification is `application/x-www-form-urlencoded` (`action`, `id`, `calendarID`, `appointmentTypeID`). The Terros incoming route parses request bodies as JSON only, so until it also reads form bodies, Acuity's deliveries are answered with an error and never reach the handler. Do not install this app for a customer before that change is live.
- **`incomingAuth`.** The API that accepts `incomingAuth` must be deployed before this app is published, or the signature requirement is dropped from the script.

## How appointments are linked

Acuity has no external ID, so the link is stored on both sides:

- The Terros appointment's `sourceId` holds the Acuity appointment ID. No other Connect app that stores its own ID in `sourceId` (Builder Prime, GoHighLevel) may sync the same appointments.
- The Acuity appointment's notes begin with `Terros event: <Terros event ID>`. Do not edit that line in Acuity. The Webhook script finds the Terros appointment from it and acts only when that appointment's `sourceId` is the same Acuity appointment.

## Trial-account test plan

Run this after publishing against a disposable Acuity Premium trial. Use only synthetic records, such as an account named **Example Household** and appointments titled **Trial reminder check**. Keep Acuity's webhook delivery view and both Connect script run logs open while testing. Several behaviors below are provisional because Acuity's documentation does not state them: confirm each one.

1. Create the webhooks, then turn `dryRun` off for both scripts. In Terros, create a future **Trial reminder check** appointment linked to **Example Household**. Confirm that exactly one appointment appears on the configured Acuity calendar at the same time, with the resident's name, phone and email, and notes starting `Terros event:`. Confirm the Terros appointment's `sourceId` is the Acuity appointment ID and that the client gets no email while `sendEmails` is off. Confirm Acuity accepts the `+0000` offset in `datetime` and shows the right local time.
2. Move the Terros appointment. Confirm that the Acuity appointment moves instead of a second one being booked.
3. Cancel the Terros appointment. Confirm that the Acuity appointment is canceled.
4. For each of `scheduled`, `rescheduled` and `canceled`, note the exact `action` spelling Acuity delivers and confirm that a delivery moves the linked account to the configured stage, and that a blank mapping leaves the stage alone.
5. Reschedule a fresh appointment in Acuity. Confirm that the linked Terros appointment moves to the new start time and keeps no duplicate.
6. Cancel a fresh appointment in Acuity. Confirm that the linked Terros appointment is removed, and that the canceled appointment is reported as canceled by `GET /appointments/<id>` (this app reads either `canceled: true` or a `noShow` attribute).
7. Send a webhook with a missing signature and with a wrong one. Confirm both are rejected, neither appears as a Connect script run, and nothing changes in Terros.
8. Book an appointment in Acuity alone. Confirm the delivery succeeds without creating or changing a Terros appointment.

Remove the synthetic records when the test is complete.

## Limits and scope

- One Acuity calendar is supported per install. Use another install for another calendar.
- A Terros appointment whose `sourceId` holds another app's ID is skipped, never booked in Acuity, so that link is not overwritten.
- A reschedule keeps the appointment's calendar and its appointment type's duration. Terros duration changes are not sent to Acuity.
- Terros bookings skip Acuity's availability rules (`admin=true`), so a rep can book a time Acuity's own booking page would refuse.
- Acuity cannot un-cancel an appointment, so a Terros appointment linked to a canceled appointment is left alone.
- OAuth, Acuity packages, classes and intake-form fields are out of scope.
- Merging this package does not publish it. Publishing is a separate human step through the manual `publish-integrations.yml` workflow.
