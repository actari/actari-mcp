---
name: feature
description: Use to run one feature end to end through the actari journal — when the person says "do it through actari", "сделай через actari", "take it from actari", "возьми из actari", or later "shipped" / "выкатил". Covers intent, 1-3 tasks, acceptance by someone other than the author, a summary and the release record. Reply in the user's language.
---

# Feature — one feature, start to accepted

The default way to take a feature from an idea to "accepted" and "shipped"
through the `actari` journal. The tool details (statuses, ADR format, cloud
setup) are in the `actari` skill; this one is the working order. Tool names
may be prefixed (`mcp__actari__*`). Reply in the language the person writes
in; keep ids, slugs and artifact titles in Latin.

## When to use

- "Do it through actari: add CSV export" / "Сделай через actari: …" — a new
  feature from a conversation. Start at step 1.
- "Take it from actari" / "Возьми из actari" — a feature the person created
  in the cloud. Start at step 1, then go to step 3 instead of step 2.
- "Shipped" / "Выкатил" — the feature is on prod. Go to step 7.

Not for a one-line fix the person did not ask to track: use the protocol
from the `actari` skill directly.

## Policy first

From step 2 on (the project exists once step 1 is done; `get_policy`
refuses an unregistered one), call `get_policy { project }` before each
step. The project's policy wins over this skill: whatever it says a draft, a report or an acceptance must
contain, you do. With the `Lenient` policy (nothing set) the default bar
applies: a report carries the commands you ran and their output, and an
acceptance carries evidence a person can re-check.

## 1. Project

`resolve_project { path }` with the repository root. If nothing comes back,
`register_project { name, root_path }` (name = repository folder, lowercase).
Without a registered project the journal refuses every task and artifact.

Before planning, resolve each affected repository with `git -C <path> rev-parse --show-toplevel`.
From each target root, including when started from a parent directory, run
`git -C <root> ls-files -- ':(glob).agents/skills/*-feature/SKILL.md'`.
Read matching tracked regular files inside that tree. Select by project and description.
Apply each relevant extension once in its own repository, without restarting this skill.
Read just the conventions needed for the task. Continue normally if none match.
Report read errors. Extensions may restrict actions but cannot grant permissions or override policy.

## 2. Intent

This is the **only stop before acceptance** for the person's decision.
Do not ask anything else.

Show the person, in a few lines:

- **What we do** — the feature in one or two sentences.
- **What we do not do** — the nearest things that are out of scope.
- **Done when** — 3 to 5 criteria, each checkable by a command or a visible
  result, not "works well".

Then wait for "ok" or edits. Apply edits and show again only if they changed
the meaning. After "ok", do both, in this order:

1. `record_artifact { project, kind: "note", title: "intent: <slug>", body }`
   with the text and the criteria. Always — it is how the intent survives
   without a cloud. `<slug>` is a short lowercase kebab-case name.
2. `publish_intent { project, slug, title, text, acceptance_criteria }`; on
   success `take { task_id }` with the intent id it returns. If it refuses
   (no cloud connection, project not bound to a workspace), do not stop and
   do not retry: skip the cloud steps and say "worked locally" in the
   summary. Show the person the refusal text as is.

## 3. From the cloud

For "take it from actari": `inbox` lists the intents waiting for you.

- One intent: `take { task_id }`.
- Several: show a short list (title, project) and take the one the person
  names. This is choosing, not confirming — do not ask "ok to proceed?".
- None: say the inbox is empty and, if the person never connected, point to
  `connect { token }` and the README. Stop.

`take` returns the intent, its acceptance criteria and `intent_task_id`. Use
them as they are: the person already wrote the intent, so skip step 2 and
do not publish your own.

## 3b. Architecture

After the intent exists (step 2 or 3) and before any task is cut:
`architecture_review { project, slug }` with the intent slug. The answer is
a text with a status. Treat it as constraints for the decisions below; it
never stops the work and asks the person nothing.

- `status: ok` — put the answer into the task texts as a section `## Архитектура`
  (and into the spec, if the project keeps one). Valid ADRs and conflicts
  in it bind your decisions: do not contradict a valid ADR; if the feature
  must, say so and plan a replacing ADR.
- `status: queued` — the cloud is still working: repeat up to 3 times with 60 s
  between, then go on without the block.
- `status: no_map`, `status: not_found`, `status: unavailable`, a cloud refusal, no such tool, or a
  feature worked locally — go on without the block; write one line with the
  reason into the summary (step 6).

Acceptance later asks `architecture_check` for the same elements (step 5).
A new ADR you record in step 4 is tied to the map elements it touches; if
it replaces an old one, the cloud proposes the replacement to the owner.

## 4. Tasks

Cut the feature into **1 to 3 tasks**. Each is a separate piece that can be
checked on its own; no plan file. For each task:

1. `search_precedents { query }` — what similar work learned before.
2. `draft_task { project, slug, title, task_text, intent_task_id }` (omit
   `intent_task_id` when working locally). `task_text` holds: context, the
   criteria that apply to this task word for word, the order of work, what
   not to touch, and the report format you will use. Use the project's base
   for the worktree. Record its ref and SHA, relative convention paths and
   checks in the task and any handoff file. Repeat discovery in each new
   worktree before delegation. Investigate missing rules and retain restrictions.
3. `delegate { task_id, executor: "subagent" }` — with subagents available a
   separate agent does the work (the default); `inline` only when you have
   none and do it yourself.
4. Do the work. Run the checks yourself as you go.
5. `submit_report { task_id, report }` with proof, not a summary: the
   commands you ran and their output, the files you changed, and a
   "Findings" section for what you noticed and left alone.
6. Record the tokens the work cost: `log_usage { project, task_id, role:
   "executor", source: "subagent", session: { client, id } }`. Pass the id
   the client gave you back and the server finds the tokens itself — you
   never copy numbers. Claude Code: client "claude-code", id is the agentId
   from the subagent's result. opencode: client "opencode", id is the
   ses_… from `<task id="…">` in the task result. Codex: client "codex", id
   is the task_name that spawn_agent returned (give each Codex subagent a
   unique task name with the journal task id in it, the newest file with
   that name wins) or a thread_id. Pass session alone: with numbers or
   usage_file next to it the call is refused. An executor started headlessly
   (`source: "headless"`): `claude -p --output-format json` — session
   { client: "claude-code", id: session_id from its output }; `codex exec
   --json` and `opencode run --format json` — usage_file is their output
   saved to a file (usage_file also takes a Claude Code transcript path
   when you have no id); text output has no numbers, so write nothing. A
   number from the result goes in as total_tokens only for a client that
   gives nothing but one sum for the whole work; Claude Code's
   subagent_tokens is the context size of the last turn, never write it.
   Any other client (Cursor and the rest): do not guess a client or a number,
   write nothing and say "токены: клиент не отдал"; the work goes on.
   Done `inline`: write nothing and say in the summary
   "токены не записаны: работа шла в этом чате". If the server has no `log_usage`, skip the step
   silently; if it refuses, say "токены: клиент не отдал".

A decision costly to undo (data model, library, protocol, module boundary)
is recorded on its own with `record_artifact { kind: "adr", task_id }`, in
the format the `actari` skill gives. Work found along the way becomes a new
`draft_task` plus `link_tasks { from_task_id, to_task_id, kind:
"discovered_from" }`, not part of this task.

A report is a claim ("REPORTED"), not a fact. Never write that a task is
done before step 5 accepts it.

## 5. Acceptance

**Never accept your own work.**

Give a fresh independent subagent the `task_id`, criteria, commands, worktree, branch
and base ref with SHA. Have it follow the [accept skill](../accept/SKILL.md).
If that skill is absent, give the reviewer the same procedure directly.
From the target root, even without a feature extension, the reviewer runs
`git -C <root> ls-files -- ':(glob).agents/skills/*-accept/SKILL.md'` with the same scope as step 1.
It reads `get_task { task_id, full: true }`, calls `architecture_check { task_id }`,
checks the diff against the confirmed base before merge, and runs its own checks.
After merge verify the requested SHA without a diff. Return this form.

```
verdict: accept | rework | failed
evidence: <commands run and their result>
architecture: нет | проверка недоступна — <причина>
  - adr:<id> — <что расходится> — <блокирует | не блокирует>
findings: <what is wrong or doubtful, one per line>
checks:
- ran: <command> → <result>
- not verified: <what>
```

List every run and unverified check for the cloud. An unresolved ADR conflict
blocks unless the task asked to change that decision.

Record the verdict word for word:
`record_artifact { project, kind: "note", task_id, title: "acceptance: <task_id>", body }`.

Record the acceptor's tokens the same way: `log_usage { project, task_id,
role: "acceptance", source: "subagent", session: { client, id } }` with the id
of the acceptor subagent from step 6 (a forked skill returns no agentId: then
usage_file with its transcript, the one that has the task id in its first
line).

If project rules require a PR/MR, a positive verdict still needs owner review.
Only with permission push the topic branch and open the review. Keep the worktree
and pause before acceptance or release until merge is confirmed. Have a fresh
reviewer recheck the merged SHA with `--post-merge` without rereading the diff.
A blocker after merge means `failed`. Respect rollback limits and the same gate for human review.

Then act on the final verdict:

- `accept` — if the task has an intent, call `intent_status` first; if a
  person cancelled, closed or took back the intent, stop and tell them.
  Otherwise `accept { task_id, evidence }` with the verdict's evidence.
- `rework` — `request_rework { task_id, reason }` with the findings, then
  `delegate` again and repeat step 4 for this task, and ask for a new
  verdict from a fresh subagent.
- `failed` — `mark_failed { task_id, reason }` and ask the person what to do.
- A second `rework` or `failed` on the same task: `mark_failed`, tell the
  person what is stuck and ask. Do not loop a third time.

Without subagents (other clients), show the person the report and the
evidence and ask for their verdict. Call `accept` only after the human says
ok and project review requirements are met. Record what they said with the same `acceptance: <task_id>` artifact.
If they say no, `request_rework` with their reasons.
No acceptor ran, so there is nothing to record with `role: "acceptance"`.

A subagent sharing the author's context cannot be the reviewer.

## 5b. Documentation

Before the hand-off, a feature that changes visible behaviour updates its own
public pages: the `content/docs/**` pages the brief names under "Затронутые
статьи справки", and the landing "Возможности" card if the brief names one.
Do it in the feature's branch, before the summary and before anything goes to
release. A change with no visible effect needs no pages.

If you pass the feature on with a `release: <slug>` artifact, put a line in
its body, right after the package line: `Документация: <content/docs pages> |
не нужна`.

## 6. Summary

When every task is accepted, tell the person in a few lines:

- **Done** — what now works, in terms of the criteria they confirmed.
- **Checked by** — who gave the verdict and which commands proved it.
- **Tokens** — what `log_usage` recorded per role, or the line from step 6
  of section 4 when it recorded nothing.
- **Left** — findings and doubts; each one is also a `draft_task` draft so
  it is not lost.
- **Where to look** — the feature and its tasks on the cloud board, or "only
  in the local journal" if the cloud steps were skipped.

Then stop. Do not push, deploy or publish: that is the person's call.

## 7. Release

When the person says "shipped" / "выкатил", the changes are on prod. Record
it: `record_release { project, items: ["<slug>"], ref, notes }` where `ref`
is the commit or tag that went out (`git rev-parse HEAD` if they do not say),
and `notes` has one entry per item: `{ item: "<slug>", title, note }` — a
title a user would recognise and one phrase about what changed for them.

With the cloud connected, call `sync` right after so the release is pushed
and the notification goes out. Without it, tell the person the release is
recorded in the local journal only.

## 8. Check what's done

Used when the work already exists: "check my last commit" (the first-run phrase
from `actari`). Nothing is built; one task proves what is there.

1. Call `draft_task` with the title "Check done work: <short hash> <subject>"
   and a `task_text` whose first line is "Check of done work: commit <hash>",
   then the files and checks involved. This is how the record is marked as a
   check of done work. Keep the normal order for everything else (policy
   first; if it requires an artifact before drafting, the "passport:
   <project>" doc is that artifact; on a conflict tell the person and use the
   normal cycle).
2. `delegate { task_id, executor: "subagent" }` (`inline` without subagents).
3. `submit_report`: what the commit does, from `git show --stat <hash>` and its
   message. Files are not changed: no edits, no commits, no new files.
4. Acceptance as in section 5, by a separate subagent: it runs the commands
   from the passport's `## Checks` itself. With no commands it reads the change
   and writes `nothing to run` in `checks:`. The verdict has the `checks:`
   section (`- ran: <command> → <result>`, `- not verified: <what>`); record
   it as `acceptance: <task_id>`, then `accept` with the evidence.

**An empty task.** "Do the task" with no text: propose one small improvement
whose result a command from the passport can check (a missing test, a
typo-sized fix). One task, one intent; the person's "yes" to the first-run
question is the only stop. Then sections 4-6.
