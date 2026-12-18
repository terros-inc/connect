# Terros plugin for Claude and Cursor

[Terros](https://www.terros.com) is a sales platform for field sales teams. This plugin connects Claude or Cursor to
your Terros company so you can work with your Terros data in a conversation: search accounts and locations, check and
schedule calendar appointments, record dispositions, manage tasks and custom fields, and look up teams and users.

It contains:

- The hosted Terros MCP server, the only service the plugin connects to.
- The `using-terros` skill, which tells the agent how to sign in, check who is signed in, find the right tool, and
  change data only with your confirmation and within your permissions.

The plugin runs no local code and sends nothing anywhere except your requests to the Terros MCP server.

## Sign in

You sign in with your own Terros account. The first time the agent uses Terros, your client opens a Terros sign-in
page; approve it and you are connected. You don't need to enter anything else to connect. The plugin sees and
changes only what your Terros role allows, and it asks you before it deletes anything. You need an existing Terros
account: ask your company's Terros administrator if you don't have one.

## What you get

Claude (Claude on the web, Cowork and Claude Code) and Cursor both connect to every area of Terros available to you
through three tools that search, describe and call Terros operations. Changes are on by default, limited by your Terros
role.

## Links

- [Website](https://www.terros.com)
- [Support](https://help.terros.com/en/)
- [Privacy policy](https://www.terros.com/privacy-policy)
- [Terms of service](https://www.terros.com/terms-of-service)
