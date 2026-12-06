---
name: actari
description: Use when a person pastes the first-run phrase "Подключи actari: адрес …, токен …" / "Connect actari: address …, token …" (follow "First run phrase" exactly), when asked "что сделано в проекте?" / "what was done in the project?" (answer from the journal, see "What was done"), on "обнови паспорт проекта" / "update the project passport" and "зарегистрируй этот проект в actari" / "register this project in actari", when recording delegated work in the actari journal (MCP server) — drafting tasks, delegating, reporting, accepting — and when you need the rules that apply to a project (get_policy). Teaches the protocol, not a methodology.
---

# Actari — the journal protocol

The journal is the `actari` MCP server (tool names may be prefixed, e.g.
`mcp__actari__*`): an append-only event log over SQLite with task,
artifact and incident projections and full-text search. If it is not
connected, add it first:

```json
{ "mcpServers": { "actari": { "command": "npx", "args": ["-y", "actari-mcp"] } } }
```

The server needs Node.js >= 22.5 and keeps its data in `~/.actari/`.

## Getting started

Do these in order the first time you work in a repository:

1. **Register the project first.** Call `resolve_project { path }`; if nothing
   comes back, `register_project { name, root_path }`. Without a registered
   project the journal refuses every task and artifact, so nothing below works
   until this is done.
2. **A task from a human goes through the journal.** When the person asks for
   work ("do X, and track it in actari"), run it as `draft_task` → `delegate`
   → `submit_report` → `accept`. Read `get_policy { project }` before the first
   call — it says what a draft, a report and an acceptance must contain.
3. **A feature from a discussion is published, not drafted.** When a
   conversation ends in an agreed feature, call `publish_intent { project,
   slug, title, text, acceptance_criteria }`; the cloud creates the feature and
   its intent, and the work continues from there with `take`.
4. **Work from the cloud comes through `inbox` and `take`.** `inbox` lists the
   intents waiting for you; `take { task_id }` claims one and returns a blank
   for `draft_task` (pass its `intent_task_id`). Both need a cloud connection:
   if the person gave you an address and a token ("connect actari"), call
   `connect { token }` first.

The default way to run a feature end to end is the `feature` skill
(`actari:feature` in Claude Code): intent, 1-3 tasks, acceptance by someone
other than the author, release record.

If the journal answers that a project is not registered, go back to step 1.
If the cloud shows nothing while the person belongs to several workspaces,
bind the project with `sync_scope`.

## First run phrase

A person pastes one phrase from the cloud's "Start" screen, in Russian or
English, beginning "Подключи actari: адрес <url>, токен act_..." ("Connect
actari: address <url>, token act_..."), followed by "register this
repository, collect the project passport" and either "check my last commit"
or "do the task: <text>". Do exactly this, in order, with **ONE question** to
the person in the whole run. Answer in the language of the phrase:

1. **Is the journal visible?** Say in one line whether you have the `actari`
   tools. If not, tell the person: "restart the agent session after installing
   the plugin" (the plugin needs Node.js >= 22.5), and stop. Do not try to
   work around a missing server.
2. `connect { token }` (the address is in the phrase; pass it as the url argument
   when it is not the default cloud). Say whether it connected.
3. `resolve_project { path }`; if nothing comes back, `register_project
   { name, root_path }` for the current repository.
4. `collect_passport { root_path }` — read-only; it never opens `.env*`, keys
   or secrets and writes nothing to the repository.
5. Show the passport briefly (stack, checks, rules, recent commits) and ask
   the **ONE question**: "Send this passport to the cloud and check commit
   <hash> <subject>?" (the hash and subject are `last_commit`). For the task
   variant ask "Send this passport to the cloud and do the task: <the task,
   with 2-3 criteria checkable by a command from the passport>?". Write
   nothing before the answer. A task phrase with no text means: propose one
   small improvement.
6. After "yes": `record_artifact { project, kind: "doc", title: "passport: <project>",
   body }` with the passport, then continue with `actari:feature`
   — "Check what's done" for the check variant, the intent for the task
   variant (the "yes" already confirms the intent: do not ask again).

If the repository has no commits (`collect_passport` has no `last_commit`),
do not invent one: offer the second variant — one small improvement, checked
by a command from the passport.

**Update the passport.** On "update the project passport" / "обнови паспорт
проекта": run the `passport` prompt (collect, show, one question, and after
"yes" `record_artifact` with the same title — a new version of the same
record, never a second one).

**What was done.** On "what was done in the project?" / "что сделано в
проекте?" answer from the journal, not from memory: `list_tasks { project,
status: "ACCEPTED" }`, `search_precedents { query }` and the `acceptance:
<task_id>` artifacts. Name the accepted tasks, what proved them (the verdict's
checks) and what is not verified. Say plainly if nothing is accepted yet.

## Statuses

```
DRAFT → DELEGATED → REPORTED → ACCEPTED | REWORK (→ DELEGATED …) | FAILED
DRAFT → DROPPED (drop_task, with a reason — closes a draft you don't want)
```

`REPORTED` means *the executor believes it is done*. `ACCEPTED` means
*confirmed by a check*. They are different facts: never present a report as
completion. Status changes happen only through the journal's tools — the
server validates every transition.

## Rules come from the policy, not from this skill

How to draft, what a report must contain, what counts as acceptance — all of
that is the **project's policy**, data the server reads from `policy.json`
(set locally with `set_policy`) or pulls from the project's cloud workspace.

- `get_policy { project }` — the full effective policy: two enforcement
  switches (`accept_requires_evidence`, `draft_requires_artifact`) and free
  text guidance for the four acts `draft`, `delegate`, `report`, `accept`,
  plus where it came from (workspace / project / default / lenient).
- The short version is embedded in the descriptions of `draft_task`,
  `delegate`, `submit_report` and `accept` — read the description before
  calling the tool.
- Without any policy the server is *lenient*: it records, it does not judge.

## Tools

| Group | Tools |
|---|---|
| Registry | `resolve_project`, `register_project`, `list_projects` |
| Task lifecycle | `draft_task`, `delegate`, `submit_report`, `accept`, `request_rework`, `mark_failed`, `drop_task` |
| Knowledge | `search_precedents`, `record_artifact`, `get_artifact`, `list_artifacts`, `record_incident` |
| Release | `record_release` (not tied to a task — records what shipped to prod; pass `notes` with a human title and a one-line "what's new" per item — the cloud builds the Telegram release message from them) |
| Overview | `get_task`, `list_tasks`, `link_tasks` |
| Policy | `get_policy`, `set_policy` |
| Passport | `collect_passport` (read-only repository snapshot; recorded as `doc` "passport: <project>") |
| Cloud (optional) | `connect`, `sync_scope`, `sync`, `inbox`, `take`, `intent_status`, `release_intent`, `publish_intent` |
| Architecture (cloud) | `architecture_review` (review of a feature or a draft text against the system map and valid ADRs), `architecture_check` (valid ADRs of a task's touched elements for acceptance) |
| Time (cloud only) | `log_time` (log hours on a cloud task as the token owner; never writes locally) |
| Usage | `log_usage` (AI tokens spent on a task, by role `executor` / `acceptance`; local journal, any status except DRAFT) |

Prompts: `tasks` (show the journal), `bootstrap` (create the artifact the
policy requires before drafting, if any), `passport` (collect, show and save
the project passport).

## Architecture

Two read-only tools ask the cloud's architect; both answer with a text whose
first line is a status.

- `architecture_review { project, slug? | text?, title? }` — exactly one of
  `slug` (a published feature) or `text` (a draft, e.g. a brief). Returns
  touched components and entities, valid ADRs, conflicts, the architect's
  open questions. Statuses: `ok`, `queued` (still working — retry later),
  `no_map` (the workspace has no system map), `not_found`, `unavailable`
  (AI off or the cloud refused). Open questions are answered on the
  feature's "Архитектура" tab or by replying to the bot; ask no one else.
- `architecture_check { task_id }` — the project is the task id's prefix.
  Returns valid ADRs of the touched elements, a line "Искать в диффе: …"
  and past discrepancies. The acceptor compares the diff with them and
  reports a line `architecture:` in the verdict.

Without a status `ok` carry on without the block and say why in one line.
The `feature` skill (step 3b and acceptance) says when to call them.

## Journal rules

- Projects are registered first (`resolve_project` → `register_project`);
  tasks and artifacts are accepted only for registered projects. A task id
  is `<project>/<date>-<slug>` — the project namespace is part of the id.
- Artifacts (`spec` / `plan` / `adr` / `decision` / `note` / `doc`) are
  versioned: recording the same `title` again creates a new version, the old
  one stays in history.
- `accept` takes `evidence` — what confirmed the acceptance (a commit hash,
  a CI run, a test output). Whether it is required is the policy's call.
- Continuing a closed task is always a **new** task plus `link_tasks`
  (`kind: continues`); the rework cycle lives only inside an open task. Work
  discovered along the way becomes a new task plus `discovered_from`.
- The journal is information for search and retrospectives; whatever proves
  acceptance in your team is defined by your policy, not by a database row.

## ADR

Record an architectural decision as its own artifact: `record_artifact
{ project, kind: "adr", title, body, task_id }`.

- **When.** A choice of data model, library, protocol or module boundary, or
  any decision that is costly to reverse. A decision made during a task is
  recorded as an ADR in its own right — not buried in the report, a spec or a
  note. Routine implementation choices are not ADRs.
- **Format.** A markdown body with sections `## Context` and `## Decision`
  (both required), plus optional `## Consequences` and `## Alternatives`.
  Russian headings (`Контекст`, `Решение`, `Последствия`, `Альтернативы`) work
  the same. Without a non-empty Context and Decision the journal refuses the
  record and answers with a template.

  ```
  ## Context
  Reports are rendered on three screens; each parses the text differently.

  ## Decision
  Store the report as structured sections and render them in one place.

  ## Consequences
  A migration for old reports; one renderer to maintain.

  ## Alternatives
  Keep free text and parse on read: cheaper now, fragile later.
  ```
- **Binding.** Pass the `task_id` of the task the decision belongs to — the
  cloud then attaches the ADR to that task's feature. A spec-level decision is
  bound to the first task it affects. Without a `task_id` the ADR goes to the
  workspace's general section.
- **Updating.** Recording the same `title` again updates the same ADR in the
  cloud (a new version; the old one stays in the journal history).
- **In the cloud.** The ADR appears in the feature's documents and on the
  Documentation page, marked "from the journal". Its status follows the task:
  proposed until the task is accepted, then accepted.

## The cloud — optional

`connect` checks the connection and writes the sync config; every journal
write is then pushed upstream. `sync_scope` binds projects to workspaces.
`sync` forces a push and refreshes the cached workspace policies. `inbox` /
`take` pull task intents from the cloud. The cloud never rewrites the
journal. A human can cancel, close or take back an intent and change its acceptance criteria; the server then refuses the next act and says why. `intent_status` shows the intent; `release_intent` gives a taken intent back. `publish_intent` publishes a brief to the cloud: it creates or updates a feature and its intent keyed by `(project, slug)`; a card closed by a human is never recreated.

`log_time { task_id, hours, date?, note? }` logs time on a cloud task (a cloud task id, or a journal task id that has an `intent_task_id`); minimum 15 minutes, `date` defaults to today, nothing is written to the local journal. When you submit a report, pass `duration_minutes` (integer 1–1440) if you know how long the work took — the cloud then uses it as the AI time instead of estimating.

`log_usage { project, task_id, role, source, session?, usage_file? }` records the AI tokens a task cost: `role` is `executor` or `acceptance`, `source` is `subagent` (a Claude Code subagent or forked skill) or `headless` (an external executor). The caller is whoever ran the work — the `feature` skill after the executor and after the acceptor. Pass `session: { client, id }` and the server finds the tokens by the id the client returned: `claude-code` — the `agentId` of a subagent or the `session_id` of `claude -p`; `opencode` — the `ses_…` id from `<task id="…">`; `codex` — the `task_name` from `spawn_agent` (the newest rollout with that name) or a `thread_id`. Or pass `usage_file` and the server counts the tokens from a Claude Code transcript (`~/.claude/projects/…/subagents/agent-<id>.jsonl`), the output of `claude -p --output-format json`, `opencode run --format json` or `codex exec --json`. One source per call: `session`, `usage_file` or numbers, never together. Numbers (`total_tokens` or the input/output/cache breakdown) only when the client gives nothing but one sum for the whole work; Claude Code's `subagent_tokens` is the context size of the last turn, not the sum, and must not be written. The client files are internal formats: when the tokens are not found the call is refused and nothing is recorded. It never changes the task status.
