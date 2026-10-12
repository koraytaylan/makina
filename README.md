# opencode-makina

A plugin for [OpenCode](https://opencode.ai/v2/) that implements Makina's
plan pipeline in the host, not the prompt: `/makina-plan` authors a plan
under the authoring contract as a draft staged outside the repository,
`/makina-plan-review` shows the staged draft as a full TUI page,
`/makina-plan-approve` publishes the approved draft under `docs/plans/`
(the only step that writes files or commits), and `/makina-implement`
executes it with the factory state machine. Both authoring and the factory
orchestration run **in the invoking session's conversation** — and the
factory delegates each role's work turns to subagents spawned from that same
main thread, running the per-role models configured in
`.makina/factory.toml [models]` (a role left unset keeps its turns in the
conversation).

## Commands

| command | what it does |
| --- | --- |
| `/makina-plan <objective>` | Authors a plan **right here in this conversation**: the command hands the full four-pass protocol (outline → architecture → packets → closure) to the invoking session as a prompt, so the authoring evolves in the main thread, visible and steerable — the objective is never shipped off to a hidden session. Critics and research run as fresh read-only `explore` subagents the main thread spawns per the protocol, and the author iterates against the `makina_validate_plan` tool until the plan would publish. The draft is staged **outside the repository** (`~/.local/state/makina/drafts/<repo>-<hash>/`, or `$MAKINA_DRAFTS_DIR`): the protocol forbids every repository write and every git write command, so no files and no commits are created there until `/makina-plan-approve` — and approval validates fail-closed before publishing anything. |
| `/makina-plan-approve <N or name>` | Approves a staged draft: validates it fail-closed against the authoring contract (nothing publishes on any issue), copies it into `docs/plans/` (renumbering when its number was taken since drafting), commits only the plan directory, and consumes the draft. With no argument, approves the only staged draft or lists the staged ones. This is the only step of plan authoring that writes files or commits in the repository. |
| `/makina-plan-review <N or name>` | **TUI only**: opens the plan review page — a full-page route showing a staged draft with its files in a left sidebar (plan documents first, then task packets) and the selected file's content in a scrollable main area. `↑↓` select a file / scroll content, `tab` switch pane, `r` reload the draft (it may still be growing while the author works), `esc` go back. Read-only: approval stays `/makina-plan-approve`. |
| `/makina-implement <plan-dir or N>` | Runs the factory FSM as host code on a validated plan directory — after refusing any plan whose `PLAN.md` `depends_on` plans are not yet completed in both records — and the run evolves **right here in this conversation**: every factory turn is a prompt the invoking session answers — the user watches each task being built and can steer mid-flight — unless the role's model is configured in `[models]`, in which case the turn runs in a subagent the main thread spawns on that model. Worktrees, task branches, gates, landing, roll-ups, caps, and the lock stay host-owned; reviews keep their independence because each round is judged by a fresh read-only reviewer — a host-spawned subagent on `[models]`.reviewer when configured, else a read-only `explore` subagent the main thread spawns and whose verdict — and only its verdict — is relayed. Turns in the invoking conversation serialize (one conversation answers one prompt at a time); role subagents run their own conversations, so with `concurrency` > 1 they work in parallel while worktree and landing work still serialize. The chat receives the final report when the run finishes; per-task state is visible in the Makina dashboard and the server log. |
| `/makina-config` | **TUI only**: a short guided editor — base branch prompt, land strategy select, concurrency prompt — applied through the validated config editor. Zero model spend. In headless or non-TUI clients, ask the agent to change settings with the `makina_config` tool instead. |
| `/makina-repair` | **TUI only**: audits every published plan's status records against the task packets on disk — a plan whose non-gated tasks are all done must read `completed` in `PLAN.md`, its `STATUS.md`, and its `docs/plans/STATUS.md` row, while a plan still in progress stays untouched. Stale records are rewritten and committed; a plan recorded complete while tasks remain is flagged for a human, never demoted. Before committing it asks whether to commit **directly** on the current branch or on a fresh `repair/<date>` branch. Zero model spend. |

No agent files are installed anywhere: everything ships in the plugin.

`/makina-config` runs from the plugin's TUI entry (`src/tui.ts`, loaded via
`tui.ts` beside `index.ts`): a base branch prompt, a land strategy select,
and a concurrency prompt, applied through the same fail-closed validation
the factory uses. Escape anywhere cancels with nothing written.

`/makina-repair` runs from the same TUI entry: it scans the published plans,
shows the stale status records it found, and asks whether to commit the fixes
directly on the current branch or on a fresh `repair/<date>` branch. It refuses
to write while the working tree is dirty and never demotes a plan a human
recorded as complete.

`/makina-plan-review` runs from the same TUI entry: it registers a
full-page plugin route (`ui.router`) rendered with OpenTUI/solid JSX
(`src/tuiPlan.tsx`) — the staged draft's files in a left sidebar, the
selected file's content in a scrollable main area, bound to `tab` (switch
pane), `r` (reload), and `escape` (back).

## Use

All commands require the session's directory to be a git repository: they
refuse with `refused: <dir> is not a git repository` before any work or model
spend. `/makina-config` reads settings anywhere but writes them only inside a
git repository.

```text
/makina-plan add a retry budget to the HTTP client   # authors right here in the chat; draft staged outside the repo
/makina-plan-review 12                               # TUI page: draft files + content, read-only
/makina-plan-approve 12                              # publishes docs/plans/0012-... and commits
/makina-implement docs/plans/0012-retry-budget
/makina-implement 12
/makina-repair                                        # TUI: reconcile every plan's status records, then ask direct-commit or a new branch
```

Until a draft is approved, `/makina-plan` creates no files and no commits in
the repository whatsoever: the draft lives in the staging area
(`~/.local/state/makina/drafts/<repo>-<hash>/NNNN-slug/`, override the base
with `MAKINA_DRAFTS_DIR`), where you can read and review it — in the TUI,
`/makina-plan-review` renders it as a full page (file sidebar + content).
Only `/makina-plan-approve` writes into the repository, and it validates
fail-closed before it does.

The plan directory follows the Makina authoring contract
(`PLAN.md` with frontmatter `objective`, `depends_on`, `status`, the plan-level
scope below it, `ARCHITECTURE.md` with `## Invariants` / `## State` /
`## Untrusted inputs`, `STATUS.md`, and `tasks/WWSS-*.md` with frontmatter
`id`, `title`, `workstream`, `kind`, `depends_on`, `gated`, `touches`,
`status`, `merged_as`, ordered `**Steps:**`, and exactly one falsifiable
`- **Done when:**`). Historical monolithic task-list plans are refused, not
executed. The `makina_validate_plan` tool returns every independent authoring
issue at once: layout, frontmatter, the task DAG, architecture declarations,
invariant closure (every INV id proved by some task; no task citing an
undeclared one), and intern grain (one owner per file, at most six steps, no
whole-tree globs on construction tasks, no compound package-proof Done whens,
duplicate ids, cycles, all-gated plans).

**Plan-level dependencies.** `PLAN.md`'s `depends_on` names the sibling plans
(under `docs/plans/`) a plan cannot start before; `/makina-implement` refuses
the run until every one is completed. Completion is a plan-level status
recorded in two places — the plan's own `STATUS.md` frontmatter (`status:
completed`) and its row in `docs/plans/STATUS.md` — and the two must agree: an
unaligned pair refuses the dependent run rather than guessing. The factory
writes both at landing, so a landed plan releases the plans that depend on it.
Plan dependencies are authoring-time facts: the validator checks their shape,
never their existence, and approval is not gated on them.

## Install

Load this checkout by adding its absolute directory to the `plugins` array in
your global `~/.config/opencode/opencode.json(c)` (preserving other settings):

```jsonc
{
  "plugins": ["/home/you/Workspace/makina/opencode-makina"]
}
```

Alternatively, add a loader directory under `~/.config/opencode/plugins/`:

```sh
mkdir -p ~/.config/opencode/plugins/makina
cat > ~/.config/opencode/plugins/makina/index.ts <<'EOF'
// Server entry: factory + tools + commands.
export { default } from "file:///home/you/Workspace/makina/opencode-makina/src/index.ts"
EOF
cat > ~/.config/opencode/plugins/makina/tui.ts <<'EOF'
// TUI entry: the native /makina-config picker.
export { default } from "file:///home/you/Workspace/makina/opencode-makina/src/tui.ts"
EOF
```

That is the entire install: `src/index.ts` serves the factory and commands,
`tui.ts` serves the `/makina-config` picker. (The project keeps its own
`node_modules`; the `file://` imports resolve through the real path.)

## Factory config

`.makina/factory.toml` (absent → defaults); unknown keys — obsolete keys left
by an older schema — are ignored so existing files survive
schema changes; zero caps, empty gate arrays, and empty gate names/commands
fail closed, exactly as in Makina.

| key | default | notes |
| --- | --- | --- |
| `base_branch` | `"develop"` | fork source and land target |
| `land_strategy` | `"squash"` | `squash` or `merge` onto the base branch |
| `concurrency` | `1` | parallel dependency-ready tasks |
| `task_grain` | `intern` | accepted (an authoring concern) |
| `caps.gate_iterations` | `5` | develop retries per gate failure |
| `caps.reviewer_iterations` | `3` | review rejects sent back as a checklist |
| `caps.agent_retries` | `3` | transient model/network retries, backoff doubling |
| `caps.agent_retry_backoff_ms` | `500` | backoff before the first retry |
| `caps.plan_critic_iterations` | `3` | accepted (authoring concern) |
| `caps.integration_review_iterations` | `3` | fix-pass rounds over the plan branch |
| `[[gates]]` | one `true`/`true` | run in the worktree after develop |
| `models.spawn` | `false` | explicit opt-in required before configuring any role model |
| `models.developer` | — | subagent model for develop, gate feedback, and conflict resolution; unset → the invoking session works |
| `models.reviewer` | — | subagent model for review rounds and the reviewer edit pass; unset → a relayed `explore` review in the conversation |
| `models.architect` | — | subagent model for the integration review and fix pass; unset → a relayed `explore` review in the conversation |

Per-role models: `[models]` requires `spawn = true` and names a
`provider/model[#variant]` id per role (model IDs may include `/`) —
the factory spawns that role's subagents on it from the main thread, so
orchestration stays in the conversation while the role's work turns delegate.
A role left unset keeps today's behavior: its turns are prompts the invoking
session answers, on the model that session already runs (see *Model*).
Subagents are never spawned model-less.

## Model

The invoking session's model is the pipeline's default: `/makina-plan` authors
in that conversation, and `/makina-implement` runs every factory turn there —
develop, reviews, fixes, integration — for each role left unset in `[models]`.
A role configured there (developer, reviewer, architect) runs in
host-spawned subagents on that model instead: orchestration stays in the
main thread, the role's work turns delegate. Reviews keep their independence
structurally either way — each round is a fresh read-only reviewer (a
host-spawned subagent on the configured reviewer model, or a read-only
`explore` subagent spawned from the main thread) — never the author judging
their own work. Sessions the Makina dashboard creates (run sessions and the
Makina tab) are pinned to the TUI's selected model, and the dashboard
refuses to create a run session when no model is selected, because a
model-less session is resolved by the host to an arbitrary catalog default
(the newest model in the inventory, which changes as new models are released
and may not even be callable).

## Semantics carried over from Makina

- **Host-owned lifecycle**: task status, landing OIDs, and the roll-up are
  written by the factory, never by the conversation.
- **Plan-level gating**: before the lock or any model spend, `/makina-implement`
  refuses a plan whose `PLAN.md` `depends_on` plans are not completed in both
  their own `STATUS.md` and the `docs/plans/STATUS.md` roll-up row; disagreement
  between the two records is refused, not resolved.
- **Isolation**: each task gets a worktree under `.makina/factory/`
  (gitignored, ensured at preflight); every packet forbids git write commands
  — the host owns the branches and does the committing; reviews run as fresh
  read-only subagents that judge but never build — host-spawned on
  `[models]`.reviewer when configured, else `explore` subagents the
  conversation spawns.
- **Plan-record integrity**: during a run no role subagent may edit the plan
  record — `PLAN.md`, `ARCHITECTURE.md`, `STATUS.md`, or a task packet (the
  edit denials). An in-thread turn can still reach those files through the
  shell, so the host also restores the plan directory to its committed state
  before every commit that follows an agent turn, and before landing refuses a
  plan branch whose record changed beyond the host-written `status` and
  `merged_as` fields — a half-done task cannot quietly delete the work it did
  not finish.
- **Gates and review**: the host runs the `[[gates]]`; a fresh reviewer each
  round runs the Done when verbatim and answers a verdict object the host
  reads directly (role subagent) or the invoking session relays (in-thread);
  malformed verdict JSON gets one free retry; review-cap exhaustion grants
  one reviewer edit pass.
- **Conflict replay**: a landing that conflicts with the plan branch is
  replayed into the task worktree and sent back to the implementer; the merge
  budget refills rather than failing the task.
- **Integration review**: after every task lands, gates run on the plan branch
  and a reviewer judges `base..HEAD` against the plan documents and every
  Done when; findings go to a fix pass; caps exhausted → the plan fails and
  the branch does not land, but every task stays landed.
- **Landing**: completion is stamped in both records a dependent plan's start is
  judged on — the plan's own `STATUS.md` (`status: completed`) and its
  `docs/plans/STATUS.md` roll-up row (appended when the board has none) — then
  `squash`/`merge` onto the base branch; the integration worktree and plan
  branch are purged.
- **Lock**: a run lock under `.makina/factory/<slug>/` refuses concurrent
  runs; after 30 minutes a dead owner's lock can be reclaimed, but a live
  owner's lock never expires solely because the run is long.

## Development

```sh
bun install
bun run test    # tests + mock-model runs; requires 80% aggregate line/function coverage
bun run check   # Biome formatting and lint checks
bun run lint    # Biome lint checks only
bun run format  # Apply Biome formatting
bunx tsc --noEmit
```

`bunfig.toml` preloads `@opentui/solid/preload`, so Bun compiles the TUI's
JSX (`.tsx`) with `babel-preset-solid` and runs `solid-js` against the
reactive runtime instead of its server stub; the review page is tested
headlessly with OpenTUI's test renderer (`test/tuiPlan.render.test.tsx`).

## Not implemented (yet)

- `task_grain` and `plan_critic_iterations` enforcement (authoring-time
  concerns of the full Makina host).
- Factory resume across server restarts: a restarted server means rerunning
  `/makina-implement`, which resends the full packet for any unfinished task
  into the invoking session (the stable task worktree keeps the prior work).
- TUI streaming: progress goes to the server log and the Makina dashboard;
  the conversation itself now shows every turn as it happens.
