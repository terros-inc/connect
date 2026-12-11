---
name: programs
description: "Create, edit, clone, or activate a Terros training program and enroll reps or teams. Use when a new hire is starting, someone is onboarding a team or ramping reps, building or changing a curriculum or enrollment dates, or when you notice a newly created rep, a rep's stage, or a team with no training plan. Suggest the skill for those situations. Listing programs and enrollments may run without asking; creating, editing, activating, or enrolling requires an explicit yes."
---

# Training programs

## When to suggest this and why

Suggest this skill, without waiting for the user to name it, when you see any of these:

- The user says a new hire is starting, they are onboarding a team, ramping reps, building or updating a curriculum, or
  changing when someone is enrolled or when a program starts.
- While using other Terros tools: a rep was just created, a rep reached a stage that usually starts training, a team
  has people and no program covering them, or someone asks what training a person is on.

Why it is worth offering:

- A new hire gets one agreed sequence of tasks instead of a scattered checklist.
- A team ramp can start current members now and enroll future joiners when they join.
- Enrollment dates stay aligned to the plan the user already described.

Suggest versus run:

- Read-only lookups may run without asking: listing programs, reading one program, and listing or reading enrollments.
- Creating, editing, cloning, activating, enrolling, dropping, or changing dates is only suggested. Wait for an
  explicit yes that names the program and who it affects. Talking through a plan is not that yes.

## Agree on the program

For a new program, ask for the missing pieces together. What should reps learn? Who is it for (teams, roles, or named
reps)? How long should it run, when should it start, and in which time zone? Which tasks should reps do, what counts
as completion, and does the user want to activate it after reviewing the draft? For a change to an existing program,
read it first and ask only about the requested change. If the user wants ideas or a preview, draft in chat.

Use the signed-in Terros connection. Operation names such as `program_add` are the same in both tool shapes: search,
then describe, then call, or the operation's own tool. Resolve program, team, role, user, and content names in the
caller's company. If a name matches several records, ask which one. If a needed operation or permission is missing,
give the user the draft or the last verified result and identify the missing operation.

## Save and review an inactive draft

Show the draft in chat first. Saving it is a write: wait for an explicit yes before `program_add`, `program_clone`, or
`program_update`. Then save a new program as inactive, read it back, and pause again before activating or enrolling
anyone.

- For a new program, call `program_add` with a `program` object containing the name, `status: "inactive"`, task list,
  explicit `teamIds`, and explicit `triggers`. Set `completion` to `timeline` for completion after `totalDays`, or
  `taskCompletion` for completion by finishing tasks. Use `startWeekday` (for example, `"mon"`) when automatic starts
  should align to a weekday.
- Program `teamIds: []` covers **all teams**. Use it only when that scope is intended. `triggers: []` means **manual
  enrollment only**. While active, any matching rule can enroll an eligible rep. Choose the event the user intended:
  role assignment (`role` + `roleId`), joining a team (`team` + `teamId`), first qualifying account stage (`stage` +
  `stageId`) or action (`action` + `actionId`), completion of another program (`program` + `programId`), or creation
  of a user (`userCreated`). Ask whether "the team" means current members, future joiners, or both.
- For each task, supply `type`, `subject`, `body`, numeric `priority`, `schedule`, and a matching `criteria` array.
  Set `required` and the intended expiration (`0` at due time, minutes after due, or `"programEndDate"`). Day
  schedules count from 1. For a timeline, keep scheduled days and weeks within its duration. For example, a required
  first-day shadow that expires at program end can be saved as:

```json
{
  "type": "SalesTraining",
  "subject": "Shadow your manager",
  "body": "Attend a field visit with your manager.",
  "priority": 1,
  "schedule": { "type": "day", "days": [1] },
  "criteria": [{ "type": "shadow", "target": "manager", "completeWhen": "happened" }],
  "required": true,
  "expiration": "programEndDate"
}
```

- Match the criterion to the learning goal. For `RecordConversation`, use `type: "convo"` and choose the intended
  `completeWhen`, such as `managerFeedback` or `selfAssessed`. For `WatchVideo`, use `type: "video"` with a verified
  `Video_` ID or actual matching `tags`. For `TakeQuiz`, use `type: "quiz"` with a verified `Quiz.` ID. Look up
  titles with the quiz or video list or get operations when the connection offers them. Otherwise use an identifiable
  item from an existing program or ask for the actual ID. Leave unresolved content in the proposal and call out
  anything omitted from the saved draft.
- To adapt a template, call `program_clone` with its verified `programId` and the new name. The copy is inactive, has
  fresh task IDs, and starts with no enrollments. Review its inherited scope and triggers. To edit, read the target
  with `program_get` and send changed settings through `program_update`. If changing tasks, send the entire desired
  list with each retained `programTaskId`; omitted tasks are removed and tasks without IDs are new. For a
  settings-only edit, omit `tasks`.

Read back the saved draft with `program_get`. Show its ID, status, scope, triggers, timing, and task sequence.
**Pause here for confirmation before activating or enrolling anyone**, even if activation was requested during
planning. For an already active program, preview and confirm any edit that would extend automatic enrollment to new
people.

## Activate and enroll

Offer activation and manual enrollment as separate choices. One confirmation can cover both if it identifies the
program, automatic rules, manual audience, and start. A confirmed activation uses `program_update` with only
`program.programId` and `program.status: "active"`. Activation enables matching events going forward. To include
existing members now, confirm that cohort explicitly.

For manual enrollment, check current rows with `program_user_get` (supply both program and user IDs) or
`program_user_list`. Confirm the effect of the selection: enrollment `teamIds` includes each selected team's downline;
`userIds` limits enrollment to named people when sent alone. For a role-based cohort starting now, resolve the
intended current users. A role trigger handles future assignments. The caller needs `program:manage` for the selected
targets.

- Use `program_user_add` with `programId` and the approved `userIds` and/or `teamIds`. Omit `startDate` for now. For
  a future start, convert the agreed local date and time to UTC epoch **milliseconds**; past starts are rejected.
  Future enrollments are `pending`. Pending, active, and completed enrollments are preserved; adding a dropped rep
  restarts their enrollment.
- **Manual enrollment has effects even while a program is inactive.** Adding an enrollment can write it independently
  of program status, and an immediate start can notify reps and their managers. Keep an unapproved draft free of
  enrollments.
- Use `program_user_update` to change `startDate`, `completionDate`, or `droppedDate`. It also enrolls missing users.
  For "reschedule the current cohort," select the verified pending and active user IDs. A future start returns an
  active rep to pending. Dropped and completed rows keep those statuses while their respective dates are set.
  Identify missing or ended enrollments separately and confirm before including them or clearing a date.

Read back the program and affected enrollments. If enrollment returns `queued: true` with an empty `programUsers`,
the batch was accepted. Check `program_user_list` for the program, following its cursor as needed. After a timeout or
partial result, check saved state before retrying. Report the saved program ID, status, and tasks, and distinguish
newly enrolled or pending reps from existing enrollments and any queued or failed targets. For a draft, say whether
anyone was enrolled.
