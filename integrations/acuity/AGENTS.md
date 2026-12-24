# Acuity integration

This package contains the Acuity Scheduling appointment sync and webhook handlers. Follow the [GoHighLevel integration guidance](../gohighlevel/AGENTS.md) for the standard package layout, handler wrapper, tests, versioning and manual publish workflow, and the [Apptoto integration](../apptoto/AGENTS.md) for the appointment sync pattern. In particular, the publish bundle is not type-checked and the workflow's integration list is hardcoded.

Acuity API calls use HTTP Basic authentication with the numeric user ID and API key against `https://acuityscheduling.com/api/v1`; the API needs the Premium plan. Acuity signs webhooks with an HMAC-SHA256 of the raw body keyed by the API key, so the Webhook script's `incomingAuth` names the `apiKey` install secret and Terros verifies the `x-acuity-signature` header before the handler runs; the handler does not check it again.

Acuity has no external ID. A Terros event's `sourceId` holds the Acuity appointment ID (with a `pending:` marker while one is being created), and the appointment's notes carry the Terros event ID. The Webhook script acts only when both point at each other.

Acuity's notification body is form-encoded, which the Terros incoming route does not parse yet, so the Webhook script's payload is the object of form fields it expects the route to produce. Several Acuity details come from its documentation, not a live account: the `+0000` datetime offset, the `action` spelling of dynamic-webhook deliveries (bare `scheduled` or `appointment.scheduled`; the handler accepts both), canceled appointments showing `canceled: true` or a `noShow` attribute, and `noEmail` suppressing every email. The README's trial-account test plan checks them; correct the code if a trial shows otherwise.

Keep the outgoing and incoming handlers' config schemas aligned where they share install settings. Tests must not call live Acuity APIs.
