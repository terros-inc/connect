# Builder Prime integration

This package contains the Builder Prime lead and meeting sync handlers. Follow the [GoHighLevel integration guidance](../gohighlevel/AGENTS.md) for the standard package layout, handler wrapper, tests, versioning and manual publish workflow. The publish bundle is not type-checked and the workflow's integration list is hardcoded.

The sync is one-way, Terros to Builder Prime, against `https://<subdomain>.builderprime.com` ([README](README.md)). Builder Prime has no lead lookup, lead update or meeting delete, so the account's `externalLeadId` (the lead's `clientOpportunityId`) and the event's `sourceId` (the meeting ID) are the only links: never create a lead or meeting without first checking and claiming them.

Keep both scripts' `configSchema` and `authSchema` in `terros.json` identical. Tests must use `src/fakeBuilderPrime.ts` and must not call live Builder Prime APIs. Until the Marketplace app is registered, `terros.json` keeps the placeholder `appId` `App.example`.
