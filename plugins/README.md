# Agent plugins

Plugins for AI clients, published from this public repository. Everything here is public listing material: no customer
data, credentials or internal links.

- [`terros`](terros/README.md): the customer-facing Terros plugin for Claude and Cursor, the hosted Terros MCP server
  plus shared skills.

## Layout

Each plugin is one folder, holding both clients' manifests and one shared `skills/` directory. Claude and Cursor need
different MCP server addresses, so each has its own file. The repository root lists the plugins for both clients:
`.claude-plugin/marketplace.json` (Claude Code) and `.cursor-plugin/marketplace.json` (Cursor, which reads only the
repository root without it).

| Client | Manifest                     | MCP servers | Submit                                                                                         |
| ------ | ---------------------------- | ----------- | ---------------------------------------------------------------------------------------------- |
| Claude | `.claude-plugin/plugin.json` | `.mcp.json` | Developer portal, repository `terros-inc/connect`, plugin path `plugins/terros`, branch `main` |
| Cursor | `.cursor-plugin/plugin.json` | `mcp.json`  | `cursor.com/marketplace/publish`, repository `https://github.com/terros-inc/connect`           |

Claude's organization sync accepts only a private marketplace repository, so an organization marketplace for Claude
cannot sync this public repository directly. Point a private marketplace's entry at this folder with a `git-subdir`
source (`url` `terros-inc/connect`, `path` `plugins/terros`), or upload a ZIP of the folder.

## Check

`pnpm --filter @terros-inc/plugins test` (part of `pnpm -r test` in CI) validates both marketplaces and each plugin
against Cursor's published schemas (vendored in `cursor-schemas/` from `cursor/plugins`), and checks the exact MCP
server addresses, that no server carries headers or other credentials, that every manifest path is relative and stays
inside its folder, the skills' front matter, that both manifests agree on name and version, and that the plugin folder
bundles no images or fonts: Claude's directory refuses a plugin that does, so the listings name the hosted logo by URL.
Claude's own validator is `claude plugin validate --strict plugins/terros` and `claude plugin validate .`, which need
Claude Code installed.

Raise `version` in both manifests with every release: Claude and Cursor keep users on a version until it changes.
