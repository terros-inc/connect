# Gaiia Connect app

This package holds the Gaiia Connect app's order-link (`src/outgoing.ts`) and webhook (`src/incoming.ts`) handlers. [DOCS.md](DOCS.md) describes their setup and behavior for installers.

## Integration flow

The official handoff URL has this shape:

```text
https://app.gaiia.com/<slug>/orders/active/create?<parameters>
```

The prefilled URL is built locally from the stored Terros account and written to the account custom field named by `orderLinkFieldId`. The platform holds no Gaiia API key for this link. Register the incoming HTTPS webhook in Gaiia Admin → Webhooks. Terros verifies its `X-Gaiia-Webhook-Signature` header with the `webhookSecret` install secret before the script runs, as the script's `incomingAuth` in `terros.json` declares. Its hex encoding and Unix-seconds timestamp are assumptions until a signed Gaiia sandbox delivery confirms them.

Gaiia's events carry no order metadata, so the webhook reads the order (`order(id:)`: `resumeUrl`, `orderMetadata`, `account { id readableId }`) and the account status back from `https://api.gaiia.com/api/v1` with the `apiKey` secret in `X-Gaiia-Api-Key`. Account status updates use Gaiia's current status rather than the event's, so out-of-order deliveries cannot regress it. The account overview link uses the account's `readableId`, an assumption until a sandbox account confirms the URL.

## Marketplace listing

- **Name:** Gaiia
- **Description:** Hands a Terros lead to Gaiia's prefilled order flow and syncs order and account updates back.
- **Terms of service:** https://gaiia.com/terms
- **Privacy policy:** https://gaiia.com/privacy-policy
- **Logo:** [`logo.png`](logo.png), copied from the [official 256×256 PNG](https://cdn.prod.website-files.com/685d8548ff18f67e0ca8eebe/68cac21323ea6040241dca17_gaiia-logo.png)

Set these on the Connect app record after deployment, as [RELEASING.md](../../RELEASING.md#marketplace-listing-policy-links-and-logo) describes.

## Local development

Run `pnpm test` and `pnpm build` from this directory. Tests must use mocked payloads and must not call live Gaiia APIs or webhooks.

## Sandbox test plan

Run this by hand against a Gaiia sandbox after the version under test is published and installed. Use synthetic data only, such as an "Acme Fiber" sandbox, a test account for "Pat Example" with `pat+sandbox@example.test`, a synthetic mobile number, and a street address the sandbox can serve. Never use a real customer's details.

1. **Install.** On a Terros test company, install the app as [DOCS.md](DOCS.md#setup) describes: the sandbox `slug` on both scripts, the order link custom field (`orderLinkFieldId`), the four webhook custom fields, the optional defaults (`accountType`, `language`, `productTypes`, `products`) on **Gaiia Order Link**, and the `webhookSecret` and `apiKey` secrets on **Gaiia Order Webhook**. Map at least `INITIALIZED` in `stageMappings`. To check the link without writing it first, run once with `dryRun` on and read the script logs.
2. **Register the webhook.** In Gaiia Admin → Webhooks, register the **Gaiia Order Webhook** incoming URL from the install with the same shared secret, for `order.created`, `order.status_updated`, `order.abandoned` and `account.status_updated`.
3. **Build the link.** Create or update the test account with a resident (name, email, mobile phone) and a complete address. Expect the order link field to hold `https://app.gaiia.com/<slug>/orders/active/create?…` with those values and the account ID in `metadata`.
4. **Open it.** Signed in to Gaiia as a sandbox agent, open the link from the account's custom field. Expect the order flow prefilled with the contact details and install defaults, and the availability check to run right away for the complete address.
5. **Submit the email.** Expect Gaiia to create the order and the Terros account to hold the order ID and a resume link in place of the create link. The script logs show the delivery was accepted; a delivery refused for its signature means the secret or the signature format differs from the `incomingAuth` assumptions above.
6. **Submit the order.** Expect the Terros account to hold the Gaiia account ID, a working link to the Gaiia account overview, the status `INITIALIZED`, and the mapped stage.
7. **Click again.** Open the link from the account custom field again. Expect it to resume the same order, not start a new one, and a later account update not to replace it with a create link.
8. **Optional.** Abandon a second test order before submitting it and expect the status `ABANDONED` with its resume link kept; change the sandbox account's status and expect the Terros status (and a mapped stage) to follow.
