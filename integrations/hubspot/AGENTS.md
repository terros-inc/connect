# HubSpot integration

This package holds the HubSpot Deal Sync handler. Follow the [GoHighLevel integration guidance](../gohighlevel/AGENTS.md) for the standard package layout, handler wrapper, tests, versioning and manual publish workflow. `README.md` is the customer-facing install guide published as the app's docs, so keep developer notes here.

The sync is one-way, Terros to HubSpot CRM v3 (`https://api.hubapi.com`), authenticated with a HubSpot Service Key (`Authorization: Bearer`). Service Keys cannot receive webhooks, so HubSpot to Terros sync needs a different credential.

The account's `externalLeadId` is the only link to its deal: never create a deal without first claiming it with `onlyIfNoExternalLeadId`. Tests must use `src/fakeHubSpot.ts` and must not call live HubSpot APIs.
