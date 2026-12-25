# Gaiia

Gaiia hands a Terros account to Gaiia's order flow and syncs order and account progress back to Terros.

## Setup

1. Find the order-flow slug in the URL your team uses to create Gaiia orders. For
   `https://app.gaiia.com/<slug>/orders/active/create`, the value between `app.gaiia.com/` and `/orders` is the slug.
2. Set `slug` to that same value on both **Gaiia Order Link** and **Gaiia Order Webhook**. Enter only the slug, not
   the full URL.
3. Create a text custom field on accounts for the Gaiia order link and pick it as `orderLinkFieldId` on **Gaiia Order
   Link**. Agents open the order from this field. Let nothing else write to it.
4. Optionally set install defaults on **Gaiia Order Link**: `accountType` (such as `residential`), `language` (`en`,
   `fr` or `es`), `productTypes` (comma-separated, such as `internet,television`) and `products` (comma-separated
   product slugs). Leave one blank to let the agent pick in Gaiia.
5. Create four more text custom fields on accounts, for the Gaiia order ID, the Gaiia account ID, the Gaiia account
   link and the Gaiia status. On **Gaiia Order Webhook**, pick them as `orderIdFieldId`, `gaiiaAccountIdFieldId`,
   `accountLinkFieldId` and `statusFieldId`, and pick the same order link field as `orderLinkFieldId`. Let nothing
   else write to these fields.
6. Add two install secrets to **Gaiia Order Webhook**: a strong shared secret named `webhookSecret`, and a Gaiia API
   key named `apiKey`. The webhook uses the key only to read orders and account statuses, because Gaiia's events do
   not carry the order metadata.
7. Copy the incoming URL for **Gaiia Order Webhook** from the Terros install. In Gaiia Admin, open **Webhooks** and
   register that HTTPS URL with the same shared secret for the `order.created`, `order.status_updated`,
   `order.abandoned` and `account.status_updated` events. Terros checks Gaiia's `X-Gaiia-Webhook-Signature` header
   with the secret and refuses a delivery whose signature is missing, wrong or expired before the script runs.
8. Optionally configure `stageMappings` on **Gaiia Order Webhook**. The key is a Gaiia status: `INITIALIZED` (the
   order created the Gaiia account), `ABANDONED`, or a Gaiia account status (`LEAD`, `PENDING`, `ACTIVE`,
   `SUSPENDED`, `INACTIVE`). The value is the Terros stage to move the account to.

Turn on `dryRun` on either script to see its changes in the script logs without writing them to the account.

## Handoff

When an account is added or updated, **Gaiia Order Link** builds a link to
`https://app.gaiia.com/<slug>/orders/active/create` and stores it in the order link field. The agent, signed in to
Gaiia, opens it to start an order with these details filled in:

- the resident's email, first and last name, and mobile phone, or the homeowner's when the account has no resident
  contact details;
- the account address, which lets Gaiia check availability right away;
- the Terros account ID, in the order metadata; and
- the install defaults above, when set.

The link creates nothing in Gaiia by itself, and Terros calls no Gaiia API for it. Values the account does not have
are left out. Once the field holds anything other than a Gaiia create link, such as an order's resume link, the script
leaves it alone, so clicking again resumes the same order.

## Sync

**Gaiia Order Webhook** reads each order back from Gaiia and finds the Terros account by the account ID in the order
metadata:

- **Order created:** stores the Gaiia order ID and replaces the create link with the order's resume link, so clicking
  again resumes the same order.
- **Order status `INITIALIZED`** (the order created a Gaiia account): stores the Gaiia account ID, the link to the
  account overview in Gaiia, and the status `INITIALIZED`.
- **Order abandoned:** records the status `ABANDONED` and keeps the resume link, so the agent can continue the order.
- **Account status updated:** finds the Terros account by the stored Gaiia account ID and records Gaiia's current
  account status.

When the recorded status changes and `stageMappings` maps it, the account moves to that stage. A repeated or late
event changes nothing: the first order stored on an account stays, and a later status is never replaced by an older
one. Events for orders without a Terros account ID, events that match no Terros account, and other Gaiia events (such
as work orders, subscriptions and contracts) are skipped without changing an account.
