# FieldRoutes integration

Connects a Terros company to [FieldRoutes](https://www.fieldroutes.com) through the [FieldRoutes API](https://knowledgebase.fieldroutes.com/apidocs). Two scripts; turn on the direction(s) you need.

| Script           | Slug               | Direction            | What it does                                                                                                                                                        |
| ---------------- | ------------------ | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| FieldRoutes Send | `fieldroutes-send` | Terros → FieldRoutes | When an account is in one of the stages you pick, creates it as a FieldRoutes customer, once, and books one appointment for its Terros appointment date.            |
| FieldRoutes Sync | `fieldroutes-sync` | FieldRoutes → Terros | Every few minutes, reads the appointments FieldRoutes updated recently and moves each matching Terros account to the stage you mapped for the appointment's status. |

FieldRoutes documents no webhooks, so Sync polls.

## For your FieldRoutes admin

FieldRoutes does not issue keys to software vendors: the company that owns the FieldRoutes account asks its FieldRoutes account team for one.

1. Ask your account team for an API key with an authentication key and an authentication token. Read and write access to customers, appointments and spots covers both scripts; Sync alone needs read access to appointments.
2. Send Terros your FieldRoutes subdomain (`acme` for `acme.fieldroutes.com`), the authentication key and the token through a secure channel, never plain email.
3. Find the numeric ID of the service type the appointments use. It must not be a service plan type, which the API cannot book. Optionally find the route IDs whose spots may take these appointments.

FieldRoutes limits each key per minute and per day. A request over the limit is answered `429`; the scripts wait and try again.

## Install and configure

1. **Secrets.** In the install's Install Secrets section set `subdomain`, `authenticationKey` and `authenticationToken`.
2. **FieldRoutes Send** config:
   - `sendStageIds` (required): comma-separated Terros stage IDs, such as the stage where an appointment is set.
   - `serviceTypeId` (required): the numeric FieldRoutes service type of the appointment.
   - `routeIds` (optional): comma-separated FieldRoutes route IDs whose spots may take the appointment. Blank uses any route open to the API on the appointment's day.
   - `dryRun` (optional): reads from FieldRoutes and logs what Send would create, and changes nothing in FieldRoutes or Terros.
3. **FieldRoutes Sync** config:
   - `workflowId` (required): choose the Terros workflow whose stages Sync can move accounts to.
   - `serviceTypeId` (required): the same service type Send books. Sync follows only appointments of this type.
   - `resultStages`: map each FieldRoutes appointment status (`Completed`, `Cancelled`, `Rescheduled`, `No Show`) to a stage picked from that workflow. Statuses not listed leave the account alone.
   - `lookbackDays` (optional): days before today, in Pacific time, that each run reads again. Defaults to 1: today and yesterday.
   - `dryRun` (optional): logs the accounts Sync would move and moves none.
4. **Schedule.** Set the Sync install script's schedule to `rate(10 minutes)`.

## What Send does

For an account in one of `sendStageIds`:

1. It claims the account with a pending `externalLeadId` that only one delivery can set, so a booking and a stage change arriving together make one customer.
2. It creates the FieldRoutes customer, or reuses the one FieldRoutes already holds for the account, because the Terros account ID is the customer's `customerLink`. The customer ID replaces the claim as the account's `externalLeadId`.
3. When the account has an appointment date, it books one appointment of `serviceTypeId` on an open spot of that day. The date is the account's next Consultation on the Terros calendar, else its `appointmentDate`, read in Pacific time. A customer that already has a pending or completed appointment of that type is not booked again; a cancelled, rescheduled or no-show one is.

| FieldRoutes                | Terros                                                                                        |
| -------------------------- | --------------------------------------------------------------------------------------------- |
| `fname`, `lname`           | Resident's first and last name; an account with neither a name nor a business name is skipped |
| `companyName`              | Resident's business name; the customer becomes a commercial account                           |
| `address`, `city`, `state` | Address line 1, city and two-letter state                                                     |
| `zip`, `lat`, `lng`        | First five characters of the ZIP code, and the address coordinates                            |
| `phone1`, `email`          | Resident's phone as ten digits, and email                                                     |
| `notes`                    | Account note                                                                                  |
| `customerLink`             | Terros account ID                                                                             |

The appointment's `notes` carry the Terros appointment time in the owner's time zone. FieldRoutes chooses the technician and time window from the spot, so the booked time can differ from the Terros appointment time. Send does not move or cancel an appointment when the Terros appointment changes.

A customer FieldRoutes refuses leaves the account's `externalLeadId` as `failed:` and the reason: fix the cause, then clear it to send again. A create that may have gone through leaves it as `pending:`: look for the account ID as `customerLink` in FieldRoutes and set `externalLeadId` to that customer's ID, or clear it: Send then reuses the customer that holds that `customerLink` instead of creating a second one.

## What Sync does

Each run reads the appointments of `serviceTypeId` that FieldRoutes updated on each day of the window, for every status including Pending. FieldRoutes filters `dateUpdated` by day, so the window is whole Pacific days. For each customer the newest appointment decides, so a new Pending appointment keeps an older Cancelled one from moving the account. Sync moves an account whose `externalLeadId` is that customer's ID to the mapped stage, unless it is already there. Customers that Send did not create have no account to match and are skipped. Because the match is on `externalLeadId` alone, install FieldRoutes in a company where no other integration saves plain numeric IDs there.

If a reply says FieldRoutes ignored a parameter, the run stops: a search that lost its service type filter would read every appointment of the company.
