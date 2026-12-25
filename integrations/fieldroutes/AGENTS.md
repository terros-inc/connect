# FieldRoutes integration

This integration follows the standard layout: `package.json`, `tsconfig.json`, `vitest.config.ts`, `src/` and `terros.json`. Use `integrations/gohighlevel` as the reference layout and `integrations/leadperfection` as the closest design: a Send script that claims an account before it creates anything, and a polling Sync script.

`terros.json` holds the `appId` and scripts. Each script declares `name`, `entrypoint`, `type`, `configSchema`, `authSchema`, `permissions` and optionally `slug`. FieldRoutes Sync is a `scheduled` script: an install runs it on the install script's own `schedule`, not on the script's `cron`.

Wrap handlers with `wrapConnectHandler` from `@terros-inc/sdk`; it supplies the Terros client. Tests use Vitest globals, live beside the code in `src/*.test.ts`, load workspace dependencies from source and must not call live vendor APIs: use `src/fakeFieldRoutes.ts`. Follow the testing rules in the root `AGENTS.md`.

FieldRoutes publishes its API at <https://knowledgebase.fieldroutes.com/apidocs>; those pages are the source of truth for endpoints, parameters and limits. FieldRoutes issues no vendor key: every company asks its own FieldRoutes account team for an authentication key and token, so the fake follows the documented payloads and nothing here has run against a live FieldRoutes tenant. Never put a customer's key, token or subdomain in this repository.

Type-check with `pnpm exec tsc --noEmit` here (`build` runs `tsc`). The integration version is the `package.json` version; bump it before publishing because a deployed version cannot be republished, while a draft can be re-uploaded. Publish only through the manual `publish-integrations.yml` workflow. It bundles without type-checking, merging does not publish, and its integration list is hardcoded.
