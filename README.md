# opencode-makina

A plugin for [OpenCode](https://opencode.ai/v2/) that implements Makina's
plan pipeline in the host, not the prompt: `/makina-plan` authors a plan
under the authoring contract as a draft staged outside the repository,
`/makina-plan-review` shows the staged draft as a full TUI page,
`/makina-plan-approve` publishes the approved draft under `docs/plans/`
(the only step that writes files or commits), and `/makina-implement`
executes it with the factory state machine.

## Commands

| command | what it does |
| --- | --- |
| `/makina-plan <objective>` | Authors a plan in a standalone child session: the full four-pass protocol (outline → architecture → packets → closure) rides in the prompt, critics run as fresh read-only `explore` subagents with the mandate in their prompt, and the session iterates against the `makina_validate_plan` tool until the plan would publish. The draft is staged **outside the repository** (`~/.local/state/makina/drafts/<repo>-<hash>/`, or `$MAKINA_DRAFTS_DIR`): session permission rules deny every edit and every git write inside the repository, so no files and no commits are created there — only the staging area is writable. The invoking chat stays idle by design: a framed status note announces the authoring session and the author's report is relayed when the draft is complete — never per-step progress, because every message injected into the invoking chat wakes that session's agent into a model turn, and an unframed one reads like a task assignment. Live progress is visible in the authoring session's tab (the TUI focuses it automatically) and the server log. |
| `/makina-plan-approve <N or name>` | Approves a staged draft: validates it fail-closed against the authoring contract (nothing publishes on any issue), copies it into `docs/plans/` (renumbering when its number was taken since drafting), commits only the plan directory, and consumes the draft. With no argument, approves the only staged draft or lists the staged ones. This is the only step of plan authoring that writes files or commits in the repository. |
| `/makina-plan-review <N or name>` | **TUI only**: opens the plan review page — a full-page route showing a staged draft with its files in a left sidebar (plan documents first, then task packets) and the selected file's content in a scrollable main area. `↑↓` select a file / scroll content, `tab` switch pane, `r` reload the draft (it may still be growing while the author works), `esc` go back. Read-only: approval stays `/makina-plan-approve`. |
| `/makina-implement <plan-dir or N>` | Runs the factory FSM as host code on a validated plan directory: develop → gates → review → land per task (worktrees, task branches, per-task reviewer verdicts), then integration review and the plan landing. The invoking chat receives exactly one framed start note and the final report; per-task progress is visible in the Makina dashboard and the server log, never as chat messages. |
| `/makina-config` | **TUI only**: opens OpenCode's own searchable picker — native `select` dialogs with search, live model inventory with variants and pricing, applied through the validated config editor. Zero model spend. In headless or non-TUI clients, ask the agent to change settings with the `makina_config` tool instead. |

No agent files are installed anywhere: everything ships in the plugin.

`/makina-config` runs from the plugin's TUI entry (`src/tui.ts`, loaded via
`tui.ts` beside `index.ts`): base branch and concurrency prompts, a land
strategy select, and per role a **searchable model picker** built from the
live inventory (id, name, variants, pricing in every option), followed by a
variant select when the chosen model has variants. Every write passes the
same fail-closed validation the factory uses. Escape anywhere cancels with
nothing written.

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
/makina-plan add a retry budget to the HTTP client   # drafts, staging outside the repo
/makina-plan-review 12                               # TUI page: draft files + content, read-only
/makina-plan-approve 12                              # publishes docs/plans/0012-... and commits
/makina-implement docs/plans/0012-retry-budget
/makina-implement 12
```

Until a draft is approved, `/makina-plan` creates no files and no commits in
the repository whatsoever: the draft lives in the staging area
(`~/.local/state/makina/drafts/<repo>-<hash>/NNNN-slug/`, override the base
with `MAKINA_DRAFTS_DIR`), where you can read and review it — in the TUI,
`/makina-plan-review` renders it as a full page (file sidebar + content).
Only `/makina-plan-approve` writes into the repository, and it validates
fail-closed before it does.

The plan directory follows the Makina authoring contract
(`SCOPE.md`, `ARCHITECTURE.md` with `## Invariants` / `## State` /
`## Untrusted inputs`, `STATUS.md`, and `tasks/WWSS-*.md` with frontmatter
`id`, `title`, `workstream`, `kind`, `depends_on`, `gated`, `touches`,
`status`, `merged_as`, ordered `**Steps:**`, and exactly one falsifiable
`- **Done when:**`). Historical monolithic task-list plans are refused, not
executed. The `makina_validate_plan` tool returns every independent authoring
issue at once: layout, frontmatter, the DAG, architecture declarations,
invariant closure (every INV id proved by some task; no task citing an
undeclared one), and intern grain (one owner per file, at most six steps, no
whole-tree globs on construction tasks, no compound package-proof Done whens,
duplicate ids, cycles, all-gated plans).

## Install

Global plugin discovery loads direct `.ts` files from
`~/.config/opencode/plugins/`. Since this project lives outside that
directory, add a one-line loader file there:

```sh
mkdir -p ~/.config/opencode/plugins/makina
cat > ~/.config/opencode/plugins/makina/index.ts <<'EOF'
// Server entry: factory + tools + commands.
export { default } from "file:///home/you/Workspace/makina/opencode-makina/index.ts"
EOF
cat > ~/.config/opencode/plugins/makina/tui.ts <<'EOF'
// TUI entry: the native /makina-config picker.
export { default } from "file:///home/you/Workspace/makina/opencode-makina/src/tui.ts"
EOF
```

That is the entire install: `index.ts` serves the factory and commands,
`tui.ts` serves the `/makina-config` picker. (The project keeps its own
`node_modules`; the `file://` imports resolve through the real path. Note: a
`plugins` entry inside `opencode.json(c)` with a local directory path is
ignored by the V2 config loader — use the loader directory instead.)

## Factory config

`.makina/factory.toml` (absent → defaults); unknown keys, zero caps, empty
gate arrays, and empty gate names/commands fail closed, exactly as in Makina.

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
| `[models] developer` | unset | model for develop and conflict-resolution sessions |
| `[models] reviewer` | unset | model for packet reviews and the reviewer edit pass |
| `[models] architect` | unset | model for the integration review and the integration fix pass |
| `[models] author` | unset | model for the `/makina-plan` authoring session |

A role left unset inherits the invoking session's active model; when that
cannot be determined the command refuses to start (see *Models per role*).

## Models per role

Four roles. In the repo's `.makina/factory.toml`:

```toml
[models]
author    = "anthropic/claude-haiku-5.5"        # /makina-plan authoring session
developer = "anthropic/claude-haiku-5.5"        # packet implementers + conflict resolution
reviewer   = "ollama-cloud/glm-5.3"             # packet reviews + the reviewer edit pass
architect  = "anthropic/claude-haiku-5.5#high"  # integration review + fix pass
```

Model ids are `provider/model` with an optional `#variant`; `opencode models`
lists what is available. A role left unset inherits the invoking session's
active model — the model that session actually runs on. When even that cannot
be determined (a model-less invoking session), the command refuses to start
rather than spawning child sessions the host would silently run on an
arbitrary catalog default (the newest model in the inventory, which changes as
new models are released and may not even be callable). The same rule applies to
the `author` role and `/makina-plan`. Sessions the Makina dashboard creates
(run sessions and the Makina tab) are pinned to the TUI's selected model, and
the dashboard refuses to create a run session when no model is selected.

## Semantics carried over from Makina

- **Host-owned lifecycle**: task status, landing OIDs, and the roll-up are
  written by the factory, never by the workers.
- **Isolation**: each task gets a worktree under `.makina/factory/`
  (gitignored, ensured at preflight); developers cannot run git write
  commands; reviewers cannot edit at all (session permission rules).
- **Gates and review**: the host runs the `[[gates]]`; a fresh reviewer each
  round runs the Done when verbatim and answers a verdict object; malformed
  verdict JSON gets one free retry; review-cap exhaustion grants one
  reviewer edit pass.
- **Conflict replay**: a landing that conflicts with the plan branch is
  replayed into the task worktree and sent back to the implementer; the merge
  budget refills rather than failing the task.
- **Integration review**: after every task lands, gates run on the plan branch
  and a reviewer judges `base..HEAD` against the plan documents and every
  Done when; findings go to a fix pass; caps exhausted → the plan fails and
  the branch does not land, but every task stays landed.
- **Landing**: roll-up rows (plan `STATUS.md`, `docs/plans/STATUS.md` when
  present) are committed on the plan branch, then `squash`/`merge` onto the
  base branch; the integration worktree and plan branch are purged.
- **Lock**: a run lock under `.makina/factory/<slug>/` refuses concurrent
  runs and goes stale after 30 minutes.

## Development

```sh
bun install
bun test        # unit tests + mock-model end-to-end runs of the full FSM (no model calls)
bunx tsc --noEmit
```

`bunfig.toml` preloads `@opentui/solid/preload`, so Bun compiles the TUI's
JSX (`.tsx`) with `babel-preset-solid` and runs `solid-js` against the
reactive runtime instead of its server stub; the review page is tested
headlessly with OpenTUI's test renderer (`test/tuiPlan.render.test.tsx`).

## Not implemented (yet)

- `task_grain` and `plan_critic_iterations` enforcement (authoring-time
  concerns of the full Makina host).
- Developer-session resume across server restarts: resumed tasks spawn a
  fresh developer session with the full packet (the stable task worktree
  keeps the prior work).
- TUI streaming: progress goes to the session title, synthetic session notes,
  and the server log.