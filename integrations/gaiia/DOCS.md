# Gaiia

Gaiia hands a Terros account to Gaiia's order flow and is intended to sync order and account progress back to
Terros.

**Gaiia Order Link** is available. **Gaiia Order Webhook** is still a placeholder: it does not process webhooks or
sync records yet. The webhook steps and the sync section below describe what will be available after it is
implemented.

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
5. Add a strong shared secret named `webhookSecret` to the install secrets for **Gaiia Order Webhook**.
6. Copy the incoming URL for **Gaiia Order Webhook** from the Terros install. In Gaiia Admin, open **Webhooks** and
   register that HTTPS URL with the same shared secret. Terros checks Gaiia's `X-Gaiia-Webhook-Signature` header with
   the secret and refuses a delivery whose signature is missing, wrong or expired before the script runs.
7. Optionally configure `stageMappings` on **Gaiia Order Webhook** to map Gaiia order or account statuses to Terros
   account stages.

Turn on `dryRun` to see the link in the script logs without writing it to the account.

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

## Intended sync

After implementation, **Gaiia Order Webhook** will use signed Gaiia events and the Terros account reference in the
order metadata to sync:

- the Gaiia order ID and resume link when an order is created;
- the Gaiia account ID, account status, and account overview link when the order creates a Gaiia account; and
- mapped order or account statuses to the configured Terros stages.

Events without a matching Terros account will not change an account. A status without a configured mapping will not
change an account's stage.
