# Gaiia Connect app

This package holds the Gaiia Connect app's order-link and webhook handlers. The order link (`src/outgoing.ts`) is implemented; the webhook (`src/incoming.ts`) is still a placeholder.

## Integration flow

The official handoff URL has this shape:

```text
https://app.gaiia.com/<slug>/orders/active/create?<parameters>
```

The prefilled URL is built locally from the stored Terros account and written to the account custom field named by `orderLinkFieldId`. The platform holds no Gaiia API key for this link. Register the incoming HTTPS webhook in Gaiia Admin → Webhooks. Terros verifies its `X-Gaiia-Webhook-Signature` header with the `webhookSecret` install secret before the script runs, as the script's `incomingAuth` in `terros.json` declares. Its hex encoding and Unix-seconds timestamp are assumptions until a signed Gaiia sandbox delivery confirms them.

## Marketplace listing

- **Name:** Gaiia
- **Description:** Hands a Terros lead to Gaiia's prefilled order flow and syncs order and account updates back.
- **Terms of service:** https://gaiia.com/terms
- **Privacy policy:** https://gaiia.com/privacy-policy
- **Logo:** [`logo.png`](logo.png), copied from the [official 256×256 PNG](https://cdn.prod.website-files.com/685d8548ff18f67e0ca8eebe/68cac21323ea6040241dca17_gaiia-logo.png)

Set these on the Connect app record after deployment, as [RELEASING.md](../../RELEASING.md#marketplace-listing-policy-links-and-logo) describes.

## Local development

Run `pnpm test` and `pnpm build` from this directory. Tests must use mocked payloads and must not call live Gaiia APIs or webhooks.
