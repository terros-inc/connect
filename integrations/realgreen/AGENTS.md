# Real Green integration

This package holds the Real Green Lead Sync handler. Follow the [GoHighLevel integration guidance](../gohighlevel/AGENTS.md) for the standard package layout, handler wrapper, tests, versioning and manual publish workflow. `README.md` is the customer-facing install guide published as the app's docs, so keep developer notes here.

The sync is one-way, Terros to the Real Green Service Assistant Common API (`https://saapi.realgreen.com`), authenticated with an `apiKey` header on every request. The API is described by Real Green's Swagger document at `https://saapi.realgreen.com/swagger/v01/swagger.json` (UI at `/swagger/index.html`); request and response shapes here follow its `LeadForm`, `LeadFormResponseObject`, `APIEmployee` and `APIError` schemas. The handler has not yet run against a live Real Green account, so treat those shapes as the document's word until one has.

The account's `externalLeadId` holds the Real Green customer number and is the only link to its lead: never submit a lead without first claiming it with `onlyIfNoExternalLeadId`. Tests must use `src/fakeRealGreen.ts` and must not call live Real Green APIs.
