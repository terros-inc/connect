# Real Green Connect app

Sends a Terros account to Real Green Service Assistant as a lead when it reaches one of the workflow stages you choose. It is one-way: nothing flows back from Real Green, and a lead is sent once per account.

## What it does

**Real Green Lead Sync** (outgoing `Account`) runs on every account update. When the account is in one of `triggerStages` and has not been sent yet, it submits the account through Real Green's lead form (`POST /LeadForm/Submit`):

- **Name:** the resident's first and last name. A resident with only a full name has it split at the last space, and one with only a business name gets it in both.
- **Contact:** the resident's email and phone (sent as the cell phone, 10 digits).
- **Address:** the account's street, unit, city, state, zip and map position. Real Green requires a zip code, so an account without one is not sent.
- **Employee:** the active Real Green employee whose email matches the Terros account owner's, else `employeeId`.
- **Call log note:** the Terros rep, stage, account note and Terros account ID, logged under the `actionReasonId` call reason.
- **Source and branch:** `sourceCode` and `branchId` when you set them.

Real Green's customer number is saved as the account's `externalLeadId`, so an account is sent once however many trigger stages it moves through. An account that already has an `externalLeadId` is skipped.

## Get a Real Green API key

Real Green issues API keys for the Service Assistant API. Ask your Real Green account manager or Real Green support for an API key for your company, then paste it into the install's `apiKey` secret in Terros.

## Settings

- `triggerStages` (required): comma-separated Terros stage names or stage IDs, for example `Qualified, Appointment Set`. Case is ignored.
- `actionReasonId` (required): the ID of the Real Green call reason logged with each new lead.
- `employeeId` (required): the Real Green employee ID a lead is entered under when the Terros rep's email matches no active Real Green employee.
- `sourceCode` (optional): the Real Green source code ID for every lead, for example your door-knocking source.
- `branchId` (optional): the ID of the Real Green branch the lead belongs to.

## When a lead is not sent

- Real Green refused the lead (for example an unknown call reason): the run fails with Real Green's message, and the account's next update tries again once the settings are fixed.
- Real Green did not answer, or failed with a server error: the lead may exist, so the account's `externalLeadId` is set to a value starting `failed:` and no retry sends a second lead. Every later update of the account in a trigger stage fails with that message until you check Real Green for the customer, then set `externalLeadId` to its customer number, or clear it to send the account again.
- A run stopped while sending the lead: the account keeps an `externalLeadId` starting `pending:`. After five minutes its next update in a trigger stage fails the same way; resolve it as for `failed:`.
