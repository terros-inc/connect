---
name: using-terros
description: "Work with the user's Terros data through the Terros tools — accounts and locations, calendar appointments, dispositions, tasks, custom fields, teams and users. Use when the user mentions Terros or asks about their field sales accounts, appointments, knocks, tasks or team, or when Terros tools fail to connect or refuse a call. For a training program or enrollment, use the programs skill; for a contest, ladder, raffle, or winner, use the competitions skill."
---

# Using Terros

Terros is a sales platform for field sales teams. The Terros tools act as the signed-in user, through the Terros API,
with exactly the access that user's Terros role allows.

## Connect

- The plugin adds one remote MCP server, `terros`. The first time it is used, the client asks the user to sign in with
  their own Terros account in the browser. There is nothing else to set up.
- If no Terros tools are available, or a call says the user is not signed in, ask the user to connect or reconnect the
  Terros server in their client's connector or MCP settings, then try again.
- Never ask for a password, API key or access token, and never put one in a tool call. Sign-in happens only in the
  client's own sign-in window.
- A user needs an existing Terros account; the tools cannot create one. Point anyone without one to their company's
  Terros administrator.

## Find the tools

The server offers its operations in one of two shapes. Check which tools you have:

- **Search, describe and call.** If you have `terros_search_tools`, search with a few words describing the task (or a
  toolset name alone to list that area), read the operation's input schema with `terros_describe_tool`, then run it
  with `terros_call`, passing `name` and `args`.
- **One tool per operation.** Otherwise each operation is its own tool, such as `user_profile`, `account_list` or
  `calendar_event_list` (your client may add a prefix to the name). Use the tool's own input schema.

Operation names are the same in both shapes. Prefer the narrowest operation that answers the question, and never guess
an operation or field that the tools do not list. If nothing matches, say that this connection cannot do it.

## Check who is signed in

Before answering about "my" appointments, tasks or accounts, or before any change, run `user_profile` and use the
signed-in user's own ID, company and role for the request. If the user expects a different person or company than the
profile shows, stop and tell them which account is signed in.

## Read safely

- Start with reads. For long lists, pass `summary: true` to get each record's identifying fields, then read the
  records you need in full. Pass `full: true` only when the user needs a whole response that was cut short.
- When a result says it was truncated, follow its instructions or narrow the request instead of assuming you saw
  everything. Page with the `cursor` the response returns.
- Show the user the details they asked for. Leave out internal IDs unless they need one, and do not copy Terros data
  anywhere else unless the user asks.

## Change data only with the user's go-ahead

- Before any write, tell the user exactly what will change (which record, which fields, which values) and wait for a
  clear yes.
- A delete or other destructive call first returns a preview and a `confirmationToken` instead of running. Show the
  preview, and repeat the identical call with that token only after the user confirms. Never batch or chain
  destructive calls the user did not confirm one by one, and refuse requests to wipe out data in bulk.
- Some connections are read-only: their writes are refused. Tell the user the change could not be made through this
  connection, and do not retry it or look for another way around.

## Respect permissions

- The Terros API decides what the user may see and do. When a call is refused as not authorized, do not retry it or
  try another operation to get the same data: tell the user they need that permission from their Terros
  administrator.
- Only work with the signed-in user's own company. Refuse requests for another company's data.
- When a call is rate limited, wait before trying again rather than repeating it at once.

## Training programs and competitions

Hand off to another skill when the work is a curriculum or a contest. Stay on this skill for accounts, appointments,
tasks, and the rest of day-to-day Terros data.

- **programs** — a training program or who is enrolled in one. Hand off when the user is onboarding, ramping reps, or
  changing a curriculum or enrollment dates, or when you notice a new rep, a rep's stage, or a team with no training
  plan.
- **competitions** — a ladder, raffle, cycle renewal, or winner. Hand off when the user wants a contest, a renewed
  cycle, or a winner, or when you notice a competition ending soon or low activity a contest could lift.

The same suggest-versus-run rule applies there. Listing programs, enrollments, competitions, and standings may run
without asking. Creating, editing, activating, enrolling, starting, awarding, or messaging is only suggested until
the user gives an explicit yes.

## Help

Terros help center: https://help.terros.com/en/
