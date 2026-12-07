---
name: competitions
description: "Create and run fair, rolling Terros ladders and raffles on a supported competition metric. Use when someone says the team's numbers are flat, asks to run a contest this week, renew a cycle, pick a winner, or message participants, or when you notice a competition ending soon or low activity. Suggest the skill for those situations. Listing competitions and standings may run without asking; creating, starting, awarding, or messaging requires an explicit yes."
---

# Competitions

## When to suggest this and why

Suggest this skill, without waiting for the user to name it, when you see any of these:

- The user says the team's numbers are flat, asks to run a contest this week, renew a cycle, pick a winner, message
  participants, or change who is in a competition.
- While using other Terros tools: a competition ends soon or just ended, activity on a scorable metric is low, or
  standings are on screen and the user is deciding a prize.

Why it is worth offering:

- A short ladder or raffle gives reps a visible reason to work one metric.
- Fair scoring, with baselines, a ticket cap, and a top-prize cooldown, keeps a small team or a hot streak from
  deciding the prize.
- A finished cycle becomes a new competition with fresh dates instead of an extended old one.

Suggest versus run:

- Read-only lookups may run without asking: listing competitions, reading one, and reading standings, scores, the
  audience, and past winners.
- Creating, editing, publishing, starting, closing, awarding, changing participants, or sending messages is only
  suggested. Wait for an explicit yes. Planning a contest is not that yes.

## Agree on the competition first

Ask for the missing choices together: which metric should count, who should participate, which prize to use, how long
each cycle should be, and whether the first cycle should start now. Also confirm ladder or raffle, the time zone, and
whether people compete individually or in teams. Treat these answers as design input, not approval to write.

Use only a metric the current Terros connection lists as scorable (`game_scorable_list` when that operation is
offered). Resolve the intended audience and prize; never invent IDs. If the connection offers prize creation, use it
only after the user confirms the prize. Otherwise use an existing prize (`game_prize_info` when that operation is
offered). If none fits, keep the prize unresolved and explain that this connection cannot create a prize. Show a
draft in chat with the format, metric, scoring, audience, prize, dates, fairness method, and message plan. Default
the competition to `draft`. **Get explicit confirmation before creating the competition or messaging anyone**, even
when the user initially said to start now.

## Create and verify the cycle

Use the signed-in Terros connection and inspect its current competition schema before writing. Operation names such as
`game_add` are the same in both tool shapes: search, then describe, then call, or the operation's own tool. Describe
`game_add` (or read that tool's schema) and send only fields it lists. Create with `game_add` and verify with
`game_get`. Do not broaden the audience if the available creation operation cannot represent the approved
participants. Keep the proposal in chat and report the missing capability instead.

The Terros CLI exposes the same operations when it is installed (`terros game add`, `terros game get`). Prefer the
MCP operations above. Either way, inspect the current schema and get an explicit yes before writing.

After confirmation, create the approved competition. Unless that confirmation explicitly includes starting or
publishing it, save it as a draft. Read it back and report its ID, status, metric, audience, prize, dates, and
fairness settings. Get another confirmation before a later write that publishes, starts, or changes its audience.

## Apply the fairness rules

The rules below decide the official result. They add an agent-managed fairness layer on top of how Terros displays a
competition: Terros shows ladder rank by total points and treats uncapped raffle points as tickets, but you determine
official prize eligibility and results using the rules below. Establish the baseline, tiers, pools, average-score
source, and eligibility before a cycle starts so results cannot be adjusted for a preferred winner. The draft and
kickoff message must say that the in-product totals or raffle odds are an activity view and explain how you will
calculate the official result.

- For a ladder, either record each rep's pre-cycle baseline and rank the eligible field at close by
  `cycle result - baseline`, or create separate competitions for comparable predeclared baseline tiers or pools. Do
  not use the product's raw-total order as the official result when baselines differ.
- For a raffle, build the official draw pool from weekly activity and give each rep at most **5 tickets in each
  competition week**, regardless of the uncapped points shown in Terros. Draw randomly from that capped pool rather
  than accepting a draw from uncapped product points.
- A rep may win the top prize at most once in any rolling **4-week** period. Check the recorded top-prize winners
  before the draw or award. Exclude an ineligible prior winner from the official top-prize selection while leaving
  their visible performance unchanged.
- Break any tied official ranking or prize eligibility order by the predeclared average-score metric. Define the
  score source in the draft and use the same source for the whole cycle; the capped raffle draw remains random when
  no ordering is needed.
- Before creation, pool teams with fewer than **4 eligible reps** into a shared, comparable pool so a tiny team does
  not compete alone. If the product cannot represent the pool in one game, create separate approved games for the
  declared pools and combine only comparable results in the agent-managed official calculation.
- Recheck the audience at midpoint and before results. When a rep leaves, use a participant-removal operation if the
  connection offers one (such as `game_participant_remove`); in every case exclude that rep from official
  calculations and prizes, disclose if the product still displays them, and omit them from renewals.

Apply these rules outside game settings whenever the current connection can read the needed baselines, weekly
activity, average scores, audience status, and four-week winner history. Read those from the report, activity, and
contact operations the connection offers, such as `report_column`, `report_kpi`, `report_time`, `activity_list`, and
`contact_list`, and use `game_list` and `game_get` for standings and past competitions. Use those areas only to
read. Do not create, edit, or delete reports, dashboards, contacts, or activity rows from this skill. Keep a competition in draft
only when you truly cannot apply a rule, for example when required source data cannot be read, a fair pool cannot be
represented or calculated, or winner history cannot be verified, and explain the exact missing data or operation. A
missing native fairness setting alone is not a reason to stop.

## Run rolling cycles

At close, use auto-renew if the current connection offers it. Otherwise create the next competition yourself when the
current cycle ends. Do not extend or reuse the finished competition. Close out its results, then draft a new cycle
with new dates and a new competition ID. Refresh baselines or tiers, pools, the active audience, the prior-winner
cooldown, and prize availability; do not blindly copy stale eligibility.

Before creating each next cycle, show the renewal preview and confirm it unless the user's explicit standing approval
covers that exact rolling plan. Create and verify the next cycle even when messaging remains in dry-run.

## Plan three messages without over-contacting reps

Prepare only these competition messages:

1. **Kickoff:** the metric, dates, prize, fairness method, and how to view the competition.
2. **Midpoint:** the rep's current position and one useful gap, for example, "You're 2 away from #3."
3. **Results:** the winner, result, prize, and next-cycle timing.

Every actual send must first pass through the connection's message gatekeeper, the check that records the action and
can block or batch it, when the connection offers one. Record the outcome there. Never bypass a block or send
directly. Also check whether the connection offers a notify operation. Unless **both** the gatekeeper and a notify
operation are available, do not send any competition message: create or renew the confirmed competition, then include
each planned kickoff, midpoint, and results message in the report to the user as a dry-run entry with its audience,
intended time, and text. If an action record exists but notify does not, log the dry-run entry there as well.

When both capabilities are available, ask for confirmation before the first send unless the user already approved the
exact message plan. Submit each message to the gatekeeper at send time and report whether it sent, was batched, or
was blocked. Do not retry a blocked message outside the gatekeeper.

## Close and report

At the end of a cycle, remove departed reps, apply the ticket cap or ladder ranking, enforce the 4-week top-prize
cooldown, and break ties by average score before announcing the result. Report the competition ID and status,
eligible audience, winner and fairness checks, prize, message outcomes or dry-run entries, and the next cycle's
status and dates.
