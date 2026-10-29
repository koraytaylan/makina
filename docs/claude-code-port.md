# Claude Code port design

Status: proposal for review. Nothing here changes behavior until its phase lands.

## Goal and invariants

Ship Makina as a Claude Code plugin alongside the OpenCode plugin, from one
repository and one core. The plan authoring, approval, execution, repair and
safety contracts in `README.md` and every Safety article of `CONTRIBUTING.md`
stay exactly as they are; only the host layer changes. Where a Claude Code
construct fits better than a literal translation, the port uses it and says so
below.

Verified against Claude Code 2.1.312 (mod API types shipped with that build) and
the code.claude.com docs on 2026-10-28. Items marked **spike** are unconfirmed
and must pass Phase 0 before anything depends on them.

## What is host-coupled today

Phase 1 split the host layer out. Of roughly 100 `src` modules, only the two
entries and the `src/opencode/` adapter touch OpenCode:

| Module | OpenCode dependency |
| --- | --- |
| `src/index.ts`, `src/tui.ts` | server and TUI plugin entries (`Plugin.define`) |
| `src/opencode/plugin.ts` | binds `MakinaHost`: `command.transform`, `tool.transform`, `event`, `model.list`, `location` |
| `src/opencode/pluginSessions.ts`, `src/opencode/locationAnchor.ts`, `src/opencode/initSession.ts` | native session domain, `shell` and `session` hooks (env injection, admission evidence, foreground shell), execution holds and location anchors, session move |
| `src/opencode/tui.ts`, `src/opencode/tuiCommand.ts`, `src/opencode/tuiDashboard.tsx`, `src/opencode/tuiModel.ts`, `src/opencode/tuiStop.ts`, `src/opencode/tuiProgress.ts`, `src/opencode/factoryProgressView.tsx` | OpenTUI/Solid rendering, `ui.dialog`, `ui.toast`, `ui.slot`, panels, tabs, keymaps |

Everything else, including the plugin lifetime (`src/plugin.ts`, `MakinaHost`
and `startMakina`), the `SessionApi` contract (`src/sessions.ts`) and repair
sessions (`src/repairAgent.ts`), imports no host package or adapter and calls
the host only through `MakinaHost`, `SessionApi`, `Notifier` and plain files,
so it is the shared core. Some of its text and shapes are still
OpenCode-specific (see Known gaps).

## Architecture

```text
Claude Code session
├─ mod (hooks/register.ts)       thin host adapter, no Node APIs
│   ├─ commands, panes, band, status line, toasts, dialogs
│   ├─ role control: interrupt and stop markers for engine-spawned roles
│   ├─ tool.call hook: per-role permission enforcement
│   └─ bridge client ── $.mcp.call("makina", "host_*") ──┐
└─ stdio MCP server (bun src/claude/server.ts)            │
    ├─ the unchanged core (factory, planning, repair) ◄───┘
    ├─ model-facing tools: makina_plan, makina_implement, makina_repair,
    │   makina_config, makina_validate_plan, makina_task, makina_verify, ...
    └─ ClaudeSessionApi: SessionApi over the bridge
```

Two processes are needed: a mod runs in the engine's sandbox with no Node,
filesystem-process or Git access beyond `$.fs`/`$.process`, while the core needs
`node:fs`, `runShell` and Git. The MCP server is the core's process, so Claude
Code owns its lifetime exactly as OpenCode owns the server plugin's.

### Decisions

1. **One core with two host adapters (no fork).** Move the host-coupled modules
   to `src/opencode/` and add `src/claude/`. All other modules stay where they
   are. Biome `noRestrictedImports` overrides (`biome.json`, which also refuse
   relative paths into `node_modules` and, in core, parent or absolute paths,
   the package's own name and the entrypoints), the Biome plugin
   `lint/coreRuntimeRequire.grit` and a type-check of core with every host
   package unresolvable (`tsconfig.core.json`, run by
   `test/hostBoundary.test.ts`, which also holds core to plain `.ts` modules
   and judges every resolution a core module makes, so `@ts-nocheck` cannot
   hide a host, adapter or unloadable import)
   fail if any core module imports from `@opencode/*`, `@opentui/*`,
   `solid-js`, `src/opencode/` or `src/claude/`; the adapters never import each
   other. The plugin's patterns are the one deny-list of runtime loaders,
   loader carriers and module escapes core may not use, so a loader name
   assembled at runtime stays with review.
2. **Engine lifetime equals plugin-instance lifetime.** The MCP server starts
   with the session. Session exit or `/reload-plugins` is the existing *unload*:
   it aborts runs, saves checkpoints and leaves resume markers. Server start is
   the existing *load*: it adopts and auto-resumes runs. No new daemon is added,
   so the "runs, stops and resume" articles hold unchanged. The resume path
   absorbs the fact that stdio MCP background work does not survive exit.
3. **Role sessions are headless Claude Code processes, not subagents.** The
   first spike's subagent route works, but it fails the "child sessions never
   wake the parent" requirement unless invasive workarounds are added: every
   role completion is handed back to the main loop, suppressing that needs a
   `prompt.submit` drop (a notice line per role) and a `session.append` scrub
   whose leftovers can still reach the model, `$.agent.spawn` ignores `cwd`, and
   a hook can only run for 10 s. Each role session is therefore a `claude -p`
   process that the engine spawns through `runShell`-style process management:

   ```text
   claude -p --input-format stream-json --output-format stream-json --verbose
     --model <id> --effort <level> --permission-mode dontAsk
     --allowedTools=... --disallowedTools=SendMessage,ListAgents,...
     --settings '{"crossSessionInbound":"refuse"}'
     --strict-mcp-config --mcp-config <role config>
     --plugin-dir <role-enforcement mod>
   ```

   - The working directory is the role's checkout.
   - The environment is scrubbed of `CLAUDECODE`, `CLAUDE_PID`, `CLAUDE_EFFORT`,
     `CLAUDE_CODE_*` and `ANTHROPIC_API_KEY`, then carries the role environment
     (`TMPDIR`, build directories) and `MAKINA_ROLE` with its token.
   - It bills through the same Claude Code login (confirmed).
   - Mapping to `SessionApi`:

     | Operation | Mechanism |
     | --- | --- |
     | Turn | stdin user message |
     | Wait | `result` event |
     | Context | stream log plus transcript |
     | Usage and model | `result.usage` and `assistant.message.model` |
     | Interrupt | `control_request` interrupt (about 0.3 s, kills the Bash tree; the process stays usable) |
     | Shutdown | stdin close, then SIGTERM |
     | Resume | `--resume <session_id>` |
     | Compaction | `system/compact_boundary`, automatic and manual |

   - Each live role uses about 250-310 MB RSS and 0.3-1 s to start. The count is
     bounded by `concurrency` plus suspended parents, the same pool as today.
   - Roles still appear in other sessions' peer listings, which is unavoidable
     without `--bare` (that requires an API key). Roles show in the Makina
     dashboard pane and progress band, not in Claude Code's agent list.
4. **Enforcement lives inside each role process.** A small role-enforcement
   mod, shipped in the repository and loaded with `--plugin-dir`, reads the
   role's rule set from a file the engine writes, named by an environment
   variable. It:
   - denies tools outside the rules in `tool.call`;
   - rewrites Bash to the foreground and injects the role environment
     (confirmed);
   - grants allowed calls in `tool.check` (confirmed).

   The static allow and deny lists on the command line are a second fence. Mod
   denials do not appear in `permission_denials`, so the mod logs them to a file
   the engine reads. Raw Bash is denied for developer and reviewer roles, and
   read-only architects get `readOnlyArchitectRules()` translated to tool names,
   never a bare allow-all. This replaces the OpenCode permission rules, the
   `shell` hook, `verificationShellRestricted` and `foregroundShell`.

5. **OpenCode location workarounds are dropped, not ported.** These exist only
   because OpenCode evicts idle locations: `locationAnchor.ts`, `holdExecution`,
   `move` and the anchor-transcript refusal. Claude roles get their checkout as
   the spawn `cwd`. `holdExecution` is already confined to the OpenCode
   adapter's `OpenCodeSessionApi`, so core never holds a session. `move` and
   `environment` stay enforced until a second binding exists: Phase 3 adds an
   optional `bindsCheckoutAtCreate` capability and one shared
   `verifySessionDirectory` check, so `spawnSession` uses `move` when present,
   otherwise creates and verifies the bound checkout, and otherwise still
   refuses, preserving "bind role sessions to the correct checkout before
   prompting". `environment` and `interrupt` stay required.
6. **Two bridges.**
   - **Role to engine.** The engine serves a loopback HTTP MCP endpoint
     (127.0.0.1, random port). Each role process gets a per-role bearer token in
     its `--mcp-config`, and the token maps to the role session ID, standing in
     for OpenCode's `execution.sessionID`. It exposes only `makina_task` and
     `makina_verify` (and whatever the role's rules allow). `--strict-mcp-config`
     keeps the user's claude.ai connectors away from roles.
   - **Main session mod to engine.** The mod loops `$.mcp.call("makina",
     "host_poll")` with bounded long-poll slices (each under
     `HOST_REQUEST_TIMEOUT_MS`) and answers with `host_reply`. The bridge now
     carries only UI refreshes, reports and commands. An item stays queued until
     `host_reply` acks it (at-least-once). The model cannot hide host tools, so
     a `tool.describe` "internal, never call" description and a `tool.call` deny
     for engine-origin calls guard them. This reuses the core's existing request
     bounds, and no socket or file queue is needed.

7. **Reports and notices map to their exact semantics.**
   - `Notifier.report` uses `$.prompt.submit` with `REPORT_FRAME`. It starts a
     turn when the session is idle and queues otherwise, matching OpenCode's
     `steer`/`queue`.
   - `Notifier.notice` uses `$.ui.log` and a toast, which never starts a model
     turn. This is stricter than today's synthetic message and still satisfies
     "command refusals are host notices".
8. **Commands split by whether they need the model.**
   - `/makina-plan`, `/makina-implement` and `/makina-repair` are plugin
     commands (markdown) that record the request in the main chat; the model
     then calls the MCP tool, as today.
   - `/makina-init`, `/makina-approve`, `/makina-stop`, `/makina-stop-plan`,
     `/makina-config`, the model pickers, `/makina-model-reset` and `/makina`
     are mod commands (`$.command.register` with `command.run` returning
     `{ text }`), so no model turn is spent. This keeps the zero-model-spend
     guarantee of the TUI-only commands.
9. **Model refs become Claude ids with effort.** In `.makina/factory.toml`,
   `provider/model#variant` becomes `model#effort`, where `model` is an alias
   (`opus`, `sonnet`, `haiku`, `fable`) or a full id (`claude-opus-5-5`) and
   `effort` is `low`…`max`. "Use main chat model" pins `$.session.model()` and
   the turn's effort at spawn. This is never `inherit`, so the "explicitly
   pinned, never a catalog default" article holds. `parseModelRef` gains a
   per-host grammar, and invalid refs fail closed in `config.ts`.
10. **UI is rebuilt on mod surfaces, but the data layer is kept.**
    `dashboard.ts`, `dashboardLayout.ts`, `dashboardTree.ts`,
    `dashboardWaves.ts`, `dashboardTaskStatus.ts` and `progress.ts` stay core.
    The engine serves their output over the bridge. The view layer maps as
    follows:

    | OpenCode surface | Claude Code construct |
    | --- | --- |
    | `/makina` dashboard page | mod Pane (`$.ui.open`), keyboard-driven, with the same panels and keys |
    | progress footer slot | AbovePrompt band plus `$.ui.status` |
    | `ui.dialog.confirm` (kill switch, dashboard stop) | `$.ui.ask` with two options |
    | `ui.dialog.select` model and variant pickers | pane list picker; `$.ui.ask` caps at 4 options, so it is used only for the effort choice |
    | `ui.dialog.prompt` (base branch, concurrency) | `$.ui.ask` "Other" free text, validated by the existing config editor |
    | `ui.toast` | `$.ui.toast` |

11. **Stop maps onto process control.**
    - Roles stop through the engine's `control_request` interrupt, which the
      role process survives.
    - `$.turn.abort` stops the main turn but not its running Bash. After an
      abort, `TaskStop` stops the moved shell from outside the turn.
    - No single "stop all" exists, so the engine iterates its tracked roles.
    - The core's ordering does not change: abort the signal, then interrupt
      tracked sessions, gates and prompts.
12. **Concurrency respects the host cap.** Claude Code runs at most
    `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` (default 20) subagents. Config
    validation refuses a `concurrency` above it, rather than letting spawns
    queue silently.

### Packaging

The repository root becomes a Claude plugin without disturbing the OpenCode
exports:

- `.claude-plugin/plugin.json` with `name` only, so no version field is added.
- `hooks/hooks.json` with `{ "modules": ["../src/claude/register.ts"] }`, or a
  copy under `claude/` if module paths must stay inside the hooks folder
  (**spike**).
- `.mcp.json` running `bun ${CLAUDE_PLUGIN_ROOT}/src/claude/server.ts`.
- `commands/makina-{plan,implement,repair}.md`.

State keeps using `makinaStateHome()`; `${CLAUDE_PLUGIN_DATA}` is not needed.
Local development uses `claude --plugin-dir .`.

## Constitution and documentation changes

- `CONTRIBUTING.md` "Project and toolchain" names OpenCode V2 as the only host.
  It needs an explicit, reviewed constitution change to admit the Claude Code
  host (documented mod and plugin APIs only, the same never-guess-private-APIs
  rule). Safety articles are not weakened; articles that name OpenCode
  mechanisms ("host cancellation API", "invoking chat's selected model including
  variant") are restated host-neutrally with both mappings.
- `README.md` gains a Claude Code install and command section, plus the model
  ref grammar.
- `AGENTS.md` updates its project map for `src/opencode/` and `src/claude/`.

## Phases

Each phase is one verified, committed group. OpenCode stays green throughout.

0. **Spike** (throwaway, outside the repo): prove every **spike** item and each
   of the following on 2.1.312.
   - The mod can `$.mcp.call` its own plugin's stdio server with bounded slices.
   - A registered hidden agent type spawns with a `cwd` in a worktree outside
     the session root.
   - `tool.call` hooks see the subagent's `agentId`, and Bash input rewrite
     works.
   - `session.send` resumes an idle subagent, and `turn.complete` correlates.
   - `TaskStop` interrupts promptly and confirms.
   - Per-agent token usage is readable for `tokenUsage.ts`.
   - Compaction evidence (`PostCompact`, `autoCompactWindow`) suffices for the
     compaction-recovery article.
   - Mod hooks run under `claude -p`.

   Any failure is re-scoped with the user before Phase 1.
1. **Split** host modules into `src/opencode/`, run the core through a
   `MakinaHost` (`startMakina` in `src/plugin.ts`), confine `holdExecution` to
   the OpenCode adapter, and enforce the core import boundary. The
   `src/index.ts` and `src/tui.ts` entries stay in place. Besides refactoring
   the host layer, it fixes two constitution conflicts: `makina_verify`
   refuses untrusted arguments with `ok: false` instead of throwing, and
   dashboard run admissions live in the reload-safe registry, so they survive
   a TUI plugin reload. The full suite verifies it.
2. **Engine:** `src/claude/server.ts` registers the existing tools, the bridge
   (`host_poll`/`host_reply`), and load/unload through a second `MakinaHost`
   passed to `startMakina`.
3. **Sessions:** `ClaudeSessionApi`, the create-time checkout binding
   (decision 5), the role agent registry and the
   `tool.call` permission enforcement. Tests use a fake `$` and the existing
   fake `SessionApi` harness.
4. **Commands, reports and stop:** markdown and mod commands, `Notifier`
   mapping, kill switch and stop-plan.
5. **UI:** dashboard pane, progress band, pickers and config editor.
6. **Docs:** the constitution change, README, AGENTS.md map, and an end-to-end
   parity suite running `test/factory.e2e.test.ts` and
   `test/author.e2e.test.ts` scenarios against both adapters.

## Known gaps

- Core still encodes OpenCode shapes the boundary cannot detect: the
  `provider/model#variant` grammar (`ModelRef`, `parseModelRef`), the session
  `create` input and `get(...).location` shape, and the transcript message
  schema. `ClaudeSessionApi` emulates them until decision 9's per-host grammar
  lands in Phase 3.
- Core model-facing and user-facing text still names OpenCode: the
  `makina_plan` tool description and the planning prompt's Code Mode rule
  (`tools.makina.plan`, in `src/plugin.ts` and `src/planningPrompts.ts`), the
  Code Mode transport notes in `src/planning.ts` and `src/repairDriver.ts`,
  and the role-model refusal "is not an available model in this opencode"
  (`src/feasibility.ts`). Phase 2 gives each host its own tool description
  and prompt text, and Phase 3 rewords the refusal with the model grammar.
- Host-neutral logic still lives in the OpenCode adapter until its second
  consumer lands. Phase 4 lifts the kill-switch discovery, ordering and outcome
  text from `src/opencode/tuiStop.ts` (`liveFactoryPlans`, `settleStop`,
  `stopOutcome`). Phase 5 lifts the dashboard run refusal and stop re-probe
  from `src/opencode/tuiDashboard.tsx` (`runRefusal`, `canRequestStop`,
  `requestDashboardStop`), the `/makina-config` parsing and
  summaries from `src/opencode/tui.ts` (`changedSettings`, `persistSettings`),
  and the role-model picker data from `src/opencode/tuiModel.ts`
  (`ROLE_LABELS`, `INHERIT_MODEL`, `searchModels`).
- Mods do not draw in `-p` or the SDK, so the dashboard and pickers are
  interactive-only, like today's TUI-only commands. Headless use goes through
  `makina_config` and the tools, as it does today.
- No external process can interrupt an interactive Claude Code session.
  `/makina-stop` works only from inside the session that owns the run, so
  cross-session stops rely on stop markers, which the core already honors.
- Subagent model selection by alias is the documented path; a full model id in
  a registered agent type is accepted by the mod API's `AgentSpec.model`
  (**spike** for confirmation).
- **Bridge credential scope (Phase 2 decision).** The engine writes one credential
  to `<plugin root>/.makina/bridge-token`, and the mod reads it there. The model runs
  as the same user and can read that file too, so the mod's `tool.call` deny on
  bridge tools is the only gate on `host_*` calls. Two servers that share a plugin
  root overwrite the file, so a second concurrent session in that root cannot poll
  until its own server restarts. The mod API exposes no session id to key the file by,
  so per-session keying waits for a mod-observable session id.
- **Session id after `/clear` (Phase 2 decision).** The engine reads
  `CLAUDE_CODE_SESSION_ID` once at server start. The spike recorded that the id goes
  stale after `/clear` while the server keeps running, so session-bound core calls keep
  the launch id. Refreshing it needs a session id the mod observes, which the Phase 3
  session adapter must supply before role sessions depend on it.
- **Bridge producer deferred (Phase 2 decision).** The queue has no producer in
  Phase 2. Enqueue, ui.refresh coalescing, waiter timers and the request kinds
  land with the Phase 4 Notifier. The item store, the host_reply ack path and the
  mod's dedupe state stay as the at-least-once contract that producer feeds, and
  the suite seeds items directly until then.
- **Advertised bridge tools (accepted residual risk).** `tools/list` advertises
  `host_poll`, `host_reply` and `host_status`. The model can call them, a model
  `host_poll` supersedes the mod's held poll, and a model `host_reply` acks a
  queued item. The mod restarts its loop when another poll supersedes it, so the
  bridge survives, but the `tool.call` deny and the readable credential are the
  only gates. Revisit when the mod API can hide a tool.
- **Session end does not settle the held poll (measured, unresolved).** The mod
  sends a zero-wait `host_poll` at `session.end`, but Claude Code runs `session.end`
  after the plugin's MCP connection has closed, so the settle never reaches the
  server: `$.mcp.call` reports that no session is bound. Measured on 2.1.312 with
  `--plugin-dir` and `claude --debug-file`, a trivial `claude -p` prompt takes
  25.7 s, 25.7 s and 25.8 s with the plugin, against 2.8 s without it, because
  Claude Code waits for the in-flight 25 s `host_poll` before it sends SIGINT. A
  shorter hold would end the wait but raises the poll rate, so the trade-off
  needs a decision before this gap closes.
- **Credential read has no byte bound in the mod API.** `$.fs.read` takes no
  limit (`src/claude/modTypes.d.ts`), so the length check after the read is the
  only gate on the model-writable credential file.
- **Saved-run resume is off on the Claude engine (Phase 2 decision, owner Phase 3).**
  `src/claude/host.ts` sets `resumesSavedRuns: false` until role sessions exist, so
  startup neither adopts nor auto-resumes a failed run. Unload still writes the
  auto-resume marker for each run it aborts (`src/backgroundRun.ts`), and no Claude
  code reads or clears it, so a run a Claude session stopped waits for a host that can
  drive it. Phase 3 enables resume with role sessions and must settle those markers.
  Until Phase 3 this leaves the plugin-load article of `CONTRIBUTING.md` unmet: an
  open conflict, not a waiver.
