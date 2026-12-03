# Terros Connect

TypeScript SDK, CLI and integrations for the Terros Sales platform.

- [`sdk`](sdk/README.md): `@terros-inc/sdk`, the API client, `wrapConnectHandler`, and `PermanentError` and `IntegrationError` for terminal script failures
- [`cli`](cli/README.md): `@terros-inc/cli`, the `terros` command
- `packages/*`: private shared packages
- `integrations/*`: one Connect app each
- [`plugins`](plugins/README.md): agent plugins for Claude and Cursor, such as the customer-facing [Terros plugin](plugins/terros/README.md)

## Releasing

See [RELEASING.md](RELEASING.md) for how to release the CLI and SDK to npm, and how integrations are published.
