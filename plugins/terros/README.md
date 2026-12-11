# Terros plugin for Claude and Cursor

[Terros](https://www.terros.com) is a sales platform for field sales teams. This plugin connects Claude or Cursor to
your Terros company so you can work with your Terros data in a conversation: search accounts and locations, check and
schedule calendar appointments, record dispositions, manage tasks and custom fields, look up teams and users, set up
training programs, and run competitions.

It contains:

- The hosted Terros MCP server, `https://mcp.terros.com/mcp`, the only service the plugin connects to.
- Skills the agent follows: `using-terros` for sign-in, finding a tool, and confirming changes; `programs` for
  training programs and enrollment; `competitions` for ladders and raffles. Looking something up can proceed when you
  ask. Creating, changing, enrolling, starting, awarding, or messaging waits for your yes.

The plugin runs no local code and sends nothing anywhere except your requests to the Terros MCP server.

## Sign in

You sign in with your own Terros account. The first time the agent uses Terros, your client opens a Terros sign-in
page; approve it and you are connected. There is no API key, token or other setting to enter. The plugin sees and
changes only what your Terros role allows, and it asks you before it deletes anything. You need an existing Terros
account: ask your company's Terros administrator if you don't have one.

## What each client gets

- **Claude** (claude.ai, Cowork and Claude Code) connects to the account, activity, calendar, contact, custom field,
  disposition, game, location, program, report, search, task, team, and user areas of Terros, one tool per operation,
  with changes enabled.
- **Cursor** connects to every area of Terros available to you through three tools that search, describe and call
  Terros operations. This connection is read-only.

## Install

- **Claude:** add Terros from the plugin directory in Claude once it is listed. In Claude Code you can also install it
  from this repository: run `claude plugin marketplace add terros-inc/connect`, then
  `claude plugin install terros@terros`.
- **Cursor:** add Terros from the Cursor Marketplace once it is listed, or import `https://github.com/terros-inc/connect`
  as a team marketplace. To try a local copy, copy this folder to `~/.cursor/plugins/local/terros` and reload Cursor.

## Repository layout

This folder, `plugins/terros` in [terros-inc/connect](https://github.com/terros-inc/connect), is the plugin. Claude
reads `.claude-plugin/plugin.json` and `.mcp.json`, Cursor reads `.cursor-plugin/plugin.json` and `mcp.json`, and both
share `skills/`.

## Links

- Website: https://www.terros.com
- Support: https://help.terros.com/en/
- Privacy policy: https://www.terros.com/privacy-policy
- Terms of service: https://www.terros.com/terms-of-service
