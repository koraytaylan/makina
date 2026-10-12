# opencode-makina

A plugin for [OpenCode](https://opencode.ai/v2/) that implements Makina's
plan pipeline in the host, not the prompt: `/makina-plan` authors a plan
under the authoring contract, `/makina-implement` executes it with the
factory state machine.

## Commands

| command | what it does |
| --- | --- |
| `/makina-plan <objective>` | Switches the session to the `makina-plan` agent: four authoring passes (outline → architecture → packets → closure), a fresh `makina-critic` subagent per pass, `explore` subagents for repo inventory, host validation via the `makina_validate_plan` tool until the plan would publish, then the plan is committed under `docs/plans/`. |
| `/makina-implement <plan-dir or N>` | Runs the factory FSM as host code on a validated plan directory. `/implement-plan` is an alias. |
| `/makina-config` | Opens an interactive popup with this repo's factory settings — per-role models, base branch, land strategy, concurrency — and applies your answers through the validated `makina_config` tool. |

`/makina-config` presents the popup through the session's `question` tool
(the TUI's native form): the command embeds the current settings and the
available models, the session agent asks one question per setting (current
value, "unset — inherit the default model", or a free-form `provider/model`
id), and every change is applied by the host tool — `makina_config set`
edits `.makina/factory.toml` preserving comments and untouched sections,
and writes only when the result passes the same fail-closed validation the
factory uses. Any session can also change settings conversationally: ask the
agent to call `makina_config` with `action: "get"` or `"set"`.

## Use

```text
/makina-plan add a retry budget to the HTTP client
/makina-implement docs/plans/0012-retry-budget
/makina-implement 12
```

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
cat > ~/.config/opencode/plugins/opencode-makina.ts <<'EOF'
export { default } from "file:///home/you/Workspace/makina/opencode-makina/index.ts"
EOF
```

The two agents are shipped in this repository and must be discoverable
(plugins cannot register agents); symlink them:

```sh
ln -s ~/Workspace/makina/opencode-makina/agents/makina-plan.md   ~/.config/opencode/agents/
ln -s ~/Workspace/makina/opencode-makina/agents/makina-critic.md ~/.config/opencode/agents/
```

(The project keeps its own `node_modules`; the `file://` import resolves
through the real path. Note: a `plugins` entry inside `opencode.json(c)` with
a local directory path is ignored by the V2 config loader — use the loader
file instead.)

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

## Models per role

Three roles, exactly Makina's taxonomy. In the repo's `.makina/factory.toml`:

```toml
[models]
developer = "anthropic/claude-haiku-5.5"   # packet implementers + conflict resolution
reviewer   = "ollama-cloud/glm-5.3"         # packet reviews + the reviewer edit pass
architect  = "anthropic/claude-haiku-5.5#high"  # integration review + fix pass
```

Model ids are `provider/model` with an optional `#variant`; `opencode models`
lists what is available. A role left unset inherits the session's default
model. On the authoring side, pin models in the agents' frontmatter — add
`model: provider/model` to `agents/makina-plan.md` or
`agents/makina-critic.md` (subagents use their configured model, or inherit
the parent session's when none is set).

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

## Not implemented (yet)

- `task_grain` and `plan_critic_iterations` enforcement (authoring-time
  concerns of the full Makina host).
- Developer-session resume across server restarts: resumed tasks spawn a
  fresh developer session with the full packet (the stable task worktree
  keeps the prior work).
- TUI streaming: progress goes to the session title, synthetic session notes,
  and the server log.