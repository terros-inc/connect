# HubSpot Connect app

Creates a HubSpot deal when a Terros account reaches one of the workflow stages you choose. It is one-way: nothing flows back from HubSpot, and a deal is never updated or deleted after it is created.

## What it does

**HubSpot Deal Sync** (outgoing `Account`) runs on every account update. When the account is in one of `triggerStages` and has no HubSpot deal yet, it creates one (`POST /crm/v3/objects/deals`) in the configured `pipeline` and `dealstage`:

- **Deal name:** the account's business name, else the resident's name, else its address.
- **Deal owner:** the HubSpot user whose email matches the Terros account owner's. Without a match the deal is left unassigned.
- **Description:** the address, the Terros rep, the contact's name, email and phone, the account note and the Terros account ID.
- **Mapped properties:** any `dealPropertyMappings` you add.

The deal ID is saved as the account's `externalLeadId`, so an account gets one deal however many trigger stages it moves through. An account that already has an `externalLeadId` is skipped.

## Create a HubSpot Service Key

A HubSpot super admin, or a user with the Developer tools permission, creates the key:

1. In HubSpot, go to **Development → Keys → Service keys** and click **Create service key**.
2. Name it, for example `Terros`.
3. Click **Add new scope** and add `crm.objects.deals.write` and `crm.objects.owners.read`.
4. Click **Create**, then copy the key into the install's `serviceKey` secret in Terros.

A key can only hold scopes its creator has. If deals fail with a `403` naming missing scopes, open the key in HubSpot, check both scopes are saved, and paste the current key into Terros again.

## Find the pipeline and deal stage IDs

In HubSpot, click the settings icon, go to **Objects → Deals** and open the **Pipelines** tab. Select the pipeline and click the code icon next to its name to see its internal ID; hover over a stage and click its code icon to see the stage's internal ID. The default Sales Pipeline's ID is `default`, and its stages use names such as `appointmentscheduled`; other pipelines and stages use numeric IDs.

## Settings

- `triggerStages` (required): comma-separated Terros stage names or stage IDs, for example `Qualified, Proposal Sent`. Case is ignored.
- `pipeline` (required): the HubSpot pipeline ID.
- `dealstage` (required): the HubSpot deal stage ID the new deal starts in. It must belong to `pipeline`.
- `dealPropertyMappings` (optional): key a Terros custom field ID (`CF.…`) or account field such as `address.postal1`; value the HubSpot deal property's internal name. A mapped value replaces the built-in one, so mapping to `dealname` or `description` overrides it. Empty Terros values are not sent.

## When a deal is not created

- HubSpot refused the deal (for example a stage that is not in the pipeline): the run fails with HubSpot's message, and the account's next update tries again once the settings are fixed.
- HubSpot did not answer, or failed with a server error: the deal may exist, so the account's `externalLeadId` is set to a value starting `failed:` and no retry creates a second deal. Every later update of the account in a trigger stage fails with that message until you check HubSpot for the deal, then set `externalLeadId` to its ID, or clear it to send the account again.
- A run stopped while creating the deal: the account keeps an `externalLeadId` starting `pending:`. After five minutes its next update in a trigger stage fails the same way; resolve it as for `failed:`.
