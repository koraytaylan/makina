# opencode-makina

A plugin for [OpenCode](https://opencode.ai/v2/) that executes
[Makina](https://github.com/)‑style plan directories the way Makina's factory
does: the host, not the agent, owns the pipeline.

`/implement-plan <plan-dir>` drives the factory state machine as code:

```
register ─▶ per dependency-ready task ─▶ integration review ─▶ land the plan
             claim   (frontmatter in_progress, own worktree)
             develop (child session: packet + instruction files)
             gates   (host runs [[gates]] in the task worktree)
             review  (permission-isolated child session, verdict JSON,
                      runs the Done when verbatim)
             land    (merge into plan/<slug>, status: done + merged_as)
```

Every task runs in its own worktree, so `concurrency` runs independent tasks
in parallel. Task frontmatter is the durable checkpoint: `status: done` with
`merged_as` marks a landed task, `in_progress` / `in_review` resume at that
stage on the next run, and `failed` tasks are retried with a fresh budget.

## Install

Global plugin discovery loads direct `.ts` files from
`~/.config/opencode/plugins/`. Since this project lives outside that
directory, add a one-line loader file there:

```sh
cat > ~/.config/opencode/plugins/opencode-makina.ts <<'EOF'
export { default } from "file:///home/you/Workspace/makina/opencode-makina/index.ts"
EOF
```

(The project keeps its own `node_modules`; the `file://` import resolves
through the real path. Note: a `plugins` entry inside `opencode.json(c)` with
a local directory path is ignored by the V2 config loader — use the loader
file instead.)

## Use

```text
/implement-plan docs/plans/0001-add-math-module
/implement-plan 1
```

The plan directory follows the Makina authoring contract
(`SCOPE.md`, `ARCHITECTURE.md` with `## Invariants` / `## State` /
`## Untrusted inputs`, `STATUS.md`, and `tasks/WWSS-*.md` with frontmatter
`id`, `title`, `workstream`, `kind`, `depends_on`, `gated`, `touches`,
`status`, `merged_as`, ordered `**Steps:**`, and exactly one falsifiable
`- **Done when:**`). Historical monolithic task-list plans are refused, not
executed.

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