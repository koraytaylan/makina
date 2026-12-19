# Claude Code port design

Status: implemented across Phases 1–5 (retained as architecture reference; see `README.md` for current shipped behavior).

Repository paths below are those of the workspace: the Claude Code engine and mod
are in `packages/claude/src/`, the guard plugin in `packages/claude-guard/`, the
OpenCode adapter in `packages/opencode/src/` (its entries `packages/opencode/index.ts`
and `packages/opencode/tui.ts`), the host-neutral modules in `packages/core/src/`, and
tests in the `test/` of the package that holds them or in the root `test/`.

## Goal and invariants

Ship Makina as a Claude Code plugin alongside the OpenCode plugin, from one
repository and one core. The plan authoring, approval, execution, repair and
safety contracts in `README.md` and every Safety article of `CONTRIBUTING.md`
stay exactly as they are; only the host layer changes. Where a Claude Code
construct fits better than a literal translation, the port uses it and says so
below.

Verified against Claude Code 2.1.312 (mod API types shipped with that build) and
the code.claude.com docs on 2026-10-28. Items marked **spike** are unconfirmed
and must pass Phase 0 before anything depends on them. The engine server's
transport (the mod's `$.http.fetch` over a Unix socket and `$.process.spawn`) was
verified on Claude Code 2.1.335.

## What is host-coupled today

Phase 1 split the host layer out. Of roughly 100 `src` modules, only the two
entries and the `packages/opencode/src/` adapter touch OpenCode:

| Module | OpenCode dependency |
| --- | --- |
| `packages/opencode/index.ts`, `packages/opencode/tui.ts` | server and TUI plugin entries (`Plugin.define`) |
| `packages/opencode/src/plugin.ts` | binds `MakinaHost`: `command.transform`, `tool.transform`, `event`, `model.list`, `location` |
| `packages/opencode/src/pluginSessions.ts`, `packages/opencode/src/locationAnchor.ts`, `packages/opencode/src/initSession.ts` | native session domain, `shell` and `session` hooks (env injection, admission evidence, foreground shell), execution holds and location anchors, session move |
| `packages/opencode/src/tui.ts`, `packages/opencode/src/tuiCommand.ts`, `packages/opencode/src/tuiDashboard.tsx`, `packages/opencode/src/tuiModel.ts`, `packages/opencode/src/tuiStop.ts`, `packages/opencode/src/tuiProgress.ts`, `packages/opencode/src/factoryProgressView.tsx` | OpenTUI/Solid rendering, `ui.dialog`, `ui.toast`, `ui.slot`, panels, tabs, keymaps |

Everything else, including the plugin lifetime (`packages/core/src/plugin.ts`, `MakinaHost`
and `startMakina`), the `SessionApi` contract (`packages/core/src/sessions.ts`) and repair
sessions (`packages/core/src/repairAgent.ts`), imports no host package or adapter and calls
the host only through `MakinaHost`, `SessionApi`, `Notifier` and plain files,
so it is the shared core. Some of its text and shapes are still
OpenCode-specific (see Known gaps).

## Architecture

```text
Claude Code process
├─ mod (packages/claude/src/register.ts)  thin host adapter, no Node APIs
│   ├─ commands, panes, band, toasts, dialogs
│   ├─ role control: spawn, send, stop and list of the engine's role agents
│   ├─ engine calls ── $.http.fetch on the server's socket ────────────┐
│   └─ attach process (bun attach.ts) ◄── requests the server pushes ──┤
├─ MCP server command: a relay (bun relay.ts) ── MCP traffic ──────────┤
│                                                                      ▼
└─ engine server (bun server.ts), detached, one per Claude Code process
    ├─ the unchanged core (factory, planning, repair)
    ├─ model-facing tools: plan, implement, repair, watch, config,
    │   validate_plan, verify
    └─ ClaudeSessionApi: SessionApi over the role wire
```

The core cannot run in the mod: a mod runs in Claude's loader with no Node,
filesystem-process or Git access beyond `$.fs`/`$.process`, while the core needs
`node:fs`, `runShell` and Git. It runs in the engine server, a process of its
own that the first relay of a Claude Code process starts detached. Claude Code
owns the relay's lifetime, as it owns any MCP server's; the engine server owns
its own, and ends with its Claude Code process.

### Decisions

1. **One core with two host adapters (no fork).** Move the host-coupled modules
   to `packages/opencode/src/` and add `packages/claude/src/`. All other modules stay where they
   are. Biome `noRestrictedImports` overrides (`biome.json`, which also refuse
   relative paths into `node_modules` and, in core, parent or absolute paths,
   the package's own name and the entrypoints), the Biome plugin
   `lint/coreRuntimeRequire.grit` and a type-check of core with every host
   package unresolvable (`tsconfig.core.json`, run by
   `test/hostBoundary.test.ts`, which also holds core to plain `.ts` modules
   and judges every resolution a core module makes, so `@ts-nocheck` cannot
   hide a host, adapter or unloadable import)
   fail if any core module imports from `@opencode/*`, `@opentui/*`,
   `solid-js`, `packages/opencode/src/` or `packages/claude/src/`; the adapters never import each
   other. The plugin's patterns are the one deny-list of runtime loaders,
   loader carriers and module escapes core may not use, so a loader name
   assembled at runtime stays with review.
2. **The engine is a server of its own, as long-lived as its Claude Code
   process.** The first relay of a Claude Code process starts the server
   detached (`packages/claude/src/server.ts`), in a directory named for that
   process's id, the server's own and a digest of the plugin's code root
   (`packages/claude/src/engineEndpoint.ts`). Every later relay finds it by
   connecting, which is the only proof that a server lives. A plugin reload, a
   reconnect of the MCP server and `/clear` therefore unload nothing. The
   server's end is the existing *unload*: it aborts runs, saves checkpoints
   and leaves resume markers. It comes when the Claude Code process is gone,
   when no relay has been connected for 30 seconds after it began to listen, or
   on a stop signal (`packages/claude/src/engineLifetime.ts`). The server's start is the
   existing *load*: it adopts and auto-resumes runs. So the "runs, stops and
   resume" articles hold unchanged. An earlier design ran the engine inside
   the stdio MCP server and had the mod long-poll it from a hook. A reload, a
   call held at session end and a lost tick each broke that delivery, so the
   loop was removed and nothing in the mod runs on a timer.
3. **Role sessions are background subagents of the session.** The engine decides
   and the mod executes: it registers a content-addressed agent type, spawns, sends,
   stops and lists (`packages/claude/src/roleAgents.ts`, `packages/claude/src/modRoles.ts`). The
   companion `makina-guard` plugin places each agent in its checkout, since
   `$.agent.spawn` takes no `cwd` and a spawner's own hooks are skipped for an agent it
   spawned outside a live frame, and it drops the hand-backs and notifications that
   would wake the main model. A role's later turns are sends in a window where its
   type is offered; replies come back byte-exact from `$.session.messages`, in parts.

   Until the process layer is deleted, `MAKINA_ROLE_RUNTIME=process` keeps the route
   this decision first took: each role session is a `claude -p` process that the
   engine starts through `packages/claude/src/roleProcess.ts`:

   ```text
   claude -p --input-format stream-json --output-format stream-json --verbose
     --model <id> --effort <level> --permission-mode dontAsk
     --allowedTools=... --disallowedTools=...
     --settings '<PreToolUse hook>' --strict-mcp-config --mcp-config <role config>
     --session-id <uuid>   (a restart after an answered turn passes --resume <uuid>)
   ```

   - The working directory is the role's checkout. The environment drops
     `CLAUDECODE`, `ANTHROPIC_API_KEY` and every `CLAUDE_*` variable, then carries
     the role environment (`TMPDIR`, build directories) and the rules seal.
   - Start validates the `initialize` reply (permission mode and pid) and every
     stream `init` (session, cwd, permission mode, pinned model, no denied tool,
     every configured MCP server connected). Any mismatch kills the process group.
   - The live cap (`MAX_CONCURRENT_ROLE_PROCESSES`, 20, the host's concurrent
     subagent ceiling by default) lives in `packages/core/src/roleRuntimeSetting.ts`, the restart
     budget (`MAX_ROLE_RESTARTS`, 3) in `packages/claude/src/roleProcessSupervise.ts`, and
     `packages/claude/src/roleProcesses.ts` owns the drain. A drain refuses every later
     start before it takes its snapshot.
   - Each pid record names the engine that started the role. A later engine reaps
     a record only when that owner is dead, so a second session never signals
     another session's live roles.
   - Each role's state directory records its owning engine (`owner.json`,
     `packages/claude/src/roleStateOwner.ts`). An engine removes its roles' directories
     when it unloads, and a later engine removes a directory only after reaping
     its process and only when that owner is dead; a directory whose owner is
     live, unknown or unreadable is kept.
   - Mapping to `SessionApi`:

     | Operation | Mechanism |
     | --- | --- |
     | Turn | stdin user message |
     | Wait | `result` event |
     | Context | the recorded events, read as the transcript |
     | Usage and model | `result.usage` and `assistant.message.model` |
     | Interrupt | `control_request` interrupt; the process stays usable, and a success that arrives after its waiter gave up is accepted, while a refusal that arrives then fails the process closed (at most 64 unanswered ones per process) |
     | Shutdown | stdin close, then SIGTERM, then SIGKILL |
     | Resume | `--resume <session_id>` on a supervisor restart of the same role |
     | Compaction | `system/compact_boundary`, automatic and manual |

   - Resume across an engine restart: the core never reattaches a role session
     after its engine restarts. Checkpoints record the reviewer session id
     but nothing reads it back, and developer sessions live in
     memory, so a resumed run starts fresh role sessions. This follows the core's
     contract and is a decision to confirm, not a waiver.
   - Roles still appear in other sessions' peer listings, which is unavoidable
     without `--bare` (that requires an API key). Roles show in the Makina
     dashboard pane and progress band, not in Claude Code's agent list.

4. **Enforcement lives on each role's agent type.** The type carries the PreToolUse
   command hook (`packages/claude/src/roleHook.ts`), so it holds with no mod loaded and past
   an unload; `onFailure: "block"` and `|| exit 2` make every failure of the hook a
   refusal. The hook finds its role by `agent_id` through a binding file holding the
   rules' digest, and it refuses an agent with no binding, a stopped role and a role
   whose engine is gone. Under `MAKINA_ROLE_RUNTIME=process` the engine instead
   seals the rules file (`rules.json`) with its SHA-256 in the role's
   environment (`MAKINA_ROLE_RULES_SHA256`). The PreToolUse command hook
   (`packages/claude/src/roleHook.ts`, passed through `--settings`) reads the file only when
   its digest matches, refuses any other content, and judges each call:
   - the rules and the role's confinement decide file reads, searches and edits;
     an edit is refused outside the role's checkout, and inside the shared Git
     directory (`--git-common-dir`) wherever it lies, so a main working tree's
     own `.git` is never writable by an edit;
   - bubblewrap is required for every Claude Code role, and the namespaces and masks
     below are the boundary: a Bash call runs only inside the sandbox they build. A
     role does not start unless bubblewrap, the real binary, creates the sandbox its
     shell runs in: `packages/claude/src/roleSandboxStart.ts` probes it at every start,
     before any role state is read or written, and refuses the start with a plain
     message otherwise. A checkout-only role is probed for its checkout-only view.
     The hook refuses a Bash call whose sandbox it cannot create, so no
     unsandboxed command runs and there is no fallback shell.
     A role shell cannot start a nested bubblewrap: inside a role sandbox, `bwrap`
     refuses with `No permissions to create a new namespace` (checked on this host
     with `bwrap ... -- bwrap ... -- /bin/true`). Repository tests therefore run
     host-side through `makina_verify`, whose gates run through the host's
     `runShell` (`packages/core/src/gateRun.ts`), and never inside a role shell.
   - what the sandbox enforces, and by which mechanism:
     - read-only root with declared writable trees (`packages/core/src/roleConfinement.ts`,
       `packages/core/src/roleCheckoutOnly.ts`): the shell's root is read-only (`--ro-bind / /`,
       with a fresh `/dev`), so a Bash call writes only the declared writable trees:
       the role's checkout, its own Git directory when linked (but not the three files
       that decide its Git configuration), its build directory,
       the writable trees of the plan's declared toolchains, the GnuPG home when Git
       signs, and a private tmpfs over its `TMPDIR`. For a main working tree, its
       shared Git directory is writable through the checkout, as before. A pinned
       host program, and a toolchain's bin directory, stay read-only wherever they
       lie inside a writable tree, so the rest of that tree stays writable
       (`held` in `roleWritableScope`). Caches and `/tmp` outside those trees are read-only.
     - mount masks (`packages/core/src/roleConfinement.ts`): every protected asset is masked: the
       shared role state root (every bridge token and rules file), the state home,
       the engine server's directory and the plugin's code root. A mask is an
       empty tmpfs over a directory or `/dev/null` over a file, applied after the
       role's own binds unless it holds the checkout, so the masked path is not
       reachable.
     - pid namespace (`packages/core/src/roleConfinement.ts`): every role shell runs with
       `--unshare-pid --proc /proc`, so no other process's memory, environment,
       descriptors or file tree is reachable through `/proc`, and a process outside
       the namespace cannot be signalled from it.
     - writable-tree check (`writableTreeRefusal` in `packages/claude/src/roleProcessStart.ts`): a writable tree
       that is the filesystem root, holds the home directory or holds protected state or the plugin's code
       refuses the start, plainly and before the hard-link walk, since the shell would write that tree itself.
     - start check over the declared writable trees (`packages/claude/src/roleHardLinks.ts`,
       run from `packages/claude/src/roleProcessStart.ts`): at role start a device and
       inode walk covers every tree the role's shell can write: its checkout, its
       Git directories, the build directory, the writable trees of its declared
       toolchains and the signing home (`roleWritableScope`), and the shared Git
       directory when a main working tree's role writes it. It refuses the start in
       two cases. An entry of a writable tree that shares an inode with a protected
       file (role state or the plugin's code) under another name is refused, whatever
       the link count, since that name is a writable second name for protected state.
       The refusal names that writable path, and nothing else. A file of role state
       whose link count is higher than the names the check can see has a name
       elsewhere, which could reach it, so it is refused. The count is exact: a state
       file linked to another name inside the protected trees starts. The mask model
       is the shell's: a directory mask hides its whole tree, except one holding the
       checkout or its Git directory, which re-exposes only what a bind shows; a file
       mask hides its own path. A walk stats only regular files, is bounded by
       `MAX_LINK_CHECK_ENTRIES` (10,000,000 entries over all trees), and streams the
       writable trees, which it walks only when a protected file has a name the
       protected walk did not see; a larger or unreadable tree refuses the start as
       unchecked, never as clear. A role with no declared toolchains (planning, a
       plan approved before toolchains) writes every home toolchain: on the
       development host that is about 1.7 million entries, walked in 9.5 s.
     - the file tools (`packages/claude/src/roleFileUse.ts`) run in the hook process, not in
       the sandbox, and judge their own paths: a path outside the checkout is
       refused, and protected state is refused by its canonical path. An allowed
       call is answered with the judged absolute paths, so the tool opens what
       was judged, and a path that cannot be held to one reading (a leading `~`,
       white space around it, a NUL byte) is refused.
   - the static Bash screen (`packages/claude/src/roleShellAccess.ts`) is an early, plain
     refusal only, and never a boundary. No protection depends on it: a command it
     misses still runs only inside the sandbox, which masks the same paths, and a
     hard link it cannot resolve is caught by the start check. The screen's misses
     are therefore closed by the enforced mechanisms, not by more matching. Its
     limits are described in that module and are not claims of the design.
   - the Bun install cache (`~/.bun/install`, or `BUN_INSTALL`'s, and the directory `BUN_INSTALL_CACHE_DIR`
     names) is read-only in every role shell (`readOnlyToolchainCaches` in `packages/core/src/toolchains.ts`): roles do not install dependencies, and a
     write there would change every file hard-linked to it. The start check excludes it, as it does
     every held path.
   - install requirement for role checkouts: Bun's default `hardlink` backend links a checkout's
     dependency files to its cache. When such a file shares an inode with the plugin's own code, which
     happens when the plugin itself was installed with that backend, its names are second names for
     protected code in a writable tree, so the start refuses it plainly and writes no state. The refusal
     reads `install the checkout's dependencies with bun install --backend copyfile`. A role checkout
     must therefore be installed with `bun install --backend copyfile`; this repository's own
     `node_modules` already is, and starts. Checked on 2026-11-04: a hard-linked checkout starts beside
     a copyfile plugin and is refused beside a hard-linked plugin copy.
   - over-refusal by design, not a protection gap: a name that begins with a
     protected path's name (for example a sibling `<state>-notes` directory) is
     refused with it, because the screen rejoins split words without a tail check.
     It refuses harmless calls and closes nothing, so it is kept as a known
     usability cost.
   - a call no rule covers is denied, and an unreadable or unsealed rules file
     fails closed.
   - the main working tree of a repository whose Git directory is separate is the
     one its `core.worktree` records; a linked role refuses to start when none is
     recorded, since its repository then has no known main working tree. A role
     working in the main working tree itself needs no record, because its checkout
     is that tree. Confinement is never guessed from the layout.

   The static `--allowedTools` and `--disallowedTools` lists are a second fence.
   The original design put this in a `--plugin-dir` mod; the documented command
   hook enforces the same rules. The mod is loaded into a role process too, but
   its engine work (the attach stream, the posted facts and the session end settle)
   runs only in the main chat, which a role process is not (the engine seals each
   role with `MAKINA_ROLE_RULES`; `packages/claude/src/register.ts` fails closed).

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
   - **Role to engine.** A role agent calls `verify` over the main session's own
     MCP server, which the relay carries to the engine server, and its hook stamps
     the role's credential on each call, which
     the router binds to the role's session and a role lane admits. Only under
     `MAKINA_ROLE_RUNTIME=process` the engine serves a loopback HTTP MCP endpoint
     (`127.0.0.1`, ephemeral port). Each role has its own bearer token and session
     id. A request needs the token and an `x-makina-session` header that names the
     token's role, so a token alone reaches nothing. The role's MCP config carries
     both, and `--strict-mcp-config` keeps the user's connectors away from roles.
     A role is offered only the bridge tools its rules allow.
   - **Main session to engine.** The mod learns where the server listens from the
     one MCP tool `host_hello`, which answers a socket path and a credential
     file's path. It reads the credential with `$.fs.read` for each call and
     makes the calls `host_reply`, `host_facts`, `host_command` and
     `host_role_event` as HTTP requests on the socket, with the credential as a
     bearer token (`packages/claude/src/engineListener.ts`,
     `packages/claude/src/modSupport.ts`). The server's requests travel the other
     way on one stream: the mod starts an attach process
     (`packages/claude/src/attach.ts`) whose output is one request a line,
     applies each in order and answers it with `host_reply`
     (`packages/claude/src/modAttach.ts`, `packages/claude/src/modAnswers.ts`).
     The queue keeps a request until it is answered and pushes every unanswered
     one again to the next attach, so a reload or a lost attach process loses
     nothing; a newer attach supersedes the older one. The engine sorts
     main-session messages by their frame: a final report is a `summary` payload
     (lines on the transcript plus a toast, no turn), a notice is a `notice`
     payload (a toast), a role milestone goes to the pane's recent events and a
     `ui.refresh`, and planning decisions are a `question` payload the mod asks in
     dialogs. Any other main-session prompt stays a `report` payload, which the
     mod submits as a turn. A queue refusal returns to the core as that refusal.
     `host_facts` reports the main session's model and effort.

7. **Reports and notices never start a model turn.**
   - `Notifier.report` (`REPORT_FRAME`) becomes a summary: the mod writes its
     lines on the transcript with `$.ui.log`, with a toast of its first line; a
     system row from `$.session.append` is stored but never drawn live. A summary
     that arrives while a makina command runs is written after that command's
     reply.
   - `Notifier.notice` is a toast, and a role milestone only goes to the pane's
     recent events; both are kept among the recent events. This still satisfies
     "command refusals are host notices".
8. **Commands split by whether they need the model.**
   - `/makina-plan`, `/makina-implement` and `/makina-repair` are mod commands
     that start the work directly through the core's direct workflows
     (`MakinaHost.bindDirectWorkflows`), with no model turn. Each prints one
     start line and, in an interactive session, opens the dashboard pane.
     Planning decisions are asked in dialogs. The main model can still call the
     same work through the MCP tools.
   - `/makina-init`, `/makina-stop`, `/makina-stop-plan`, `/makina-config`,
     the model pickers, `/makina-model-reset` and `/makina` are mod commands
     (`$.command.register` with `command.run` returning `{ text }`), so no
     model turn is spent. This keeps the zero-model-spend guarantee of the
     TUI-only commands. `/makina-approve` is a mod command too: the engine selects
     the batch read-only, asks in a dialog or takes `--yes`, and runs the core's
     own approval command for the main session, so its background proofs, kill
     switch and report are OpenCode's.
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
    | progress footer slot | AbovePrompt band, drawn only while a run is live; no `$.ui.status` line, since Claude Code draws a plugin status as a pinned notice |
    | `ui.dialog.confirm` (kill switch, dashboard stop) | `$.ui.ask` with two options |
    | `ui.dialog.select` model and variant pickers | a picker per role on the `Makina settings` panel that bare `/makina-config` and bare `/makina-model` open |
    | `ui.dialog.prompt` (base branch, concurrency) | a text field on the same panel, saved through the existing config editor |
    | `ui.toast` | `$.ui.toast` |

11. **Stop maps onto the host's task stop.**
    - A role agent stops through `TaskStop`, and the engine confirms the stopped
      status before it judges the checkout; the agent can be sent a later turn.
      A role process (`MAKINA_ROLE_RUNTIME=process`) stops through the engine's
      `control_request` interrupt; its process stays usable.
    - The supervisor's drain refuses every later start, then closes each role
      and resolves only once every close has settled. A role whose close fails
      stays tracked with its process, so the drain rejects and a later end or
      drain closes it again. A role whose exit could not signal its group cannot
      start again and stays tracked the same way.
    - `$.turn.abort` stops the main turn but not its running Bash. After an abort,
      `TaskStop` stops the moved shell from outside the turn (Phase 4).
    - Chat-started and self-repair repairs and planning record each session they
      spawn through `spawnTrackedSession`. A stop interrupts the sessions a
      self-repair recorded, and unload interrupts any chat session a finish left
      live.
    - Unload order: the role agents' stop markers, then sessions dispose, the role
      runtime unbinds, role processes drain while the bridge still serves them,
      then the bridge and the queue close. A `/reload-plugins` takes the mod first
      and gives the engine about half a second, so only the markers reach a role
      for certain; the next load stops and confirms what is left before it adopts
      a run.

12. **Concurrency respects the host cap.** Claude Code runs at most
    `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` (default 20) subagents. Config
    validation refuses a `concurrency` above it, and a spawn at the ceiling, which
    the host refuses at once, waits in order in the engine, for at most 30 minutes.

### Packaging

The repository root becomes a Claude plugin without disturbing the OpenCode
exports:

- `.claude-plugin/plugin.json` with `name` and `mcpServers` (running the relay,
  `bun ${CLAUDE_PLUGIN_ROOT}/packages/claude/src/relay.ts`) only, so no version field is
  added; a root `.mcp.json` would also load as a project server in a session
  inside the checkout, so none exists.
- `hooks/hooks.json` with `{ "modules": ["../packages/claude/src/register.ts"] }`, or a
  copy under `claude/` if module paths must stay inside the hooks folder
  (**spike**).
- No markdown commands: every command, `/makina-plan`, `/makina-implement` and
  `/makina-repair` included, is a mod command.

State keeps using `makinaStateHome()`; `${CLAUDE_PLUGIN_DATA}` is not needed.
`bun run install` names the committed snapshot and its `claude-guard` folder in `env.CLAUDE_CODE_PLUGIN_DIRS` of
the Claude Code user settings (`packages/cli/src/claudeSettings.ts`), and the prune keeps
every snapshot deployed or named within two weeks (`packages/cli/src/snapshotStore.ts`), so a running
session's snapshot outlives later deploys; role processes are given an empty list. Local development uses
`claude --plugin-dir .` with that list emptied for the session (`README.md`).

## Constitution and documentation changes

- `CONTRIBUTING.md` "Project and toolchain" names OpenCode V2 as the only host.
  It needs an explicit, reviewed constitution change to admit the Claude Code
  host (documented mod and plugin APIs only, the same never-guess-private-APIs
  rule). Safety articles are not weakened; articles that name OpenCode
  mechanisms ("host cancellation API", "invoking chat's selected model including
  variant") are restated host-neutrally with both mappings.
- `README.md` gains a Claude Code install and command section, plus the model
  ref grammar.
- `AGENTS.md` updates its project map for `packages/opencode/src/` and `packages/claude/src/`.

## Phases

Each phase is one verified, committed group. OpenCode stays green throughout.
Phases 0 to 3 are committed and Phase 3 is closed: its remaining items are the platform
limits listed under Known gaps, accepted as documented. Phases 4 and 5 are closed (see docs/phase4-design.md and
docs/phase5-design.md). Phase 6 is in place: the parity suite, README and AGENTS.md, and the approved constitution change. A Claude Code role requires bubblewrap: without it the role does not start, and its Bash never runs. The confinement section lists what the sandbox and the start checks enforce, and the install requirement for role checkouts (`bun install --backend copyfile`).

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
1. **Split** host modules into `packages/opencode/src/`, run the core through a
   `MakinaHost` (`startMakina` in `packages/core/src/plugin.ts`), confine `holdExecution` to
   the OpenCode adapter, and enforce the core import boundary. The
   `packages/opencode/index.ts` and `packages/opencode/tui.ts` entries stay in place. Besides refactoring
   the host layer, it fixes two constitution conflicts: `makina_verify`
   refuses untrusted arguments with `ok: false` instead of throwing, and
   dashboard run admissions live in the reload-safe registry, so they survive
   a TUI plugin reload. The full suite verifies it.
2. **Engine:** `packages/claude/src/server.ts` registers the existing tools, the bridge
   (then a long-poll, since replaced by the engine server's pushed stream, decision
   6), and load/unload through a second `MakinaHost` passed to `startMakina`.
3. **Sessions:** `ClaudeSessionApi`, the create-time checkout binding
   (decision 5), the role agent registry and the
   `tool.call` permission enforcement. Tests use a fake `$` and the existing
   fake `SessionApi` harness.
4. **Commands, reports and stop:** markdown and mod commands, `Notifier`
   mapping, kill switch and stop-plan.
5. **UI:** dashboard pane, progress band, pickers and config editor.
6. **Docs:** the constitution change, README, AGENTS.md map, and an end-to-end
   parity suite running the `packages/opencode/test/factory.e2e.*.test.ts` and
   `packages/opencode/test/author.e2e.test.ts` scenarios against both adapters.

## Known gaps

Phase 3 closed the items below, which are removed from this list: core shapes
are host-neutral (`packages/core/src/sessionShapes.ts`); core text is host-aware; `[models]`
accepts both hosts' shapes and each host's grammar refuses a reference where it
is used; saved-run adoption is enabled when the engine supervises roles; the role
runtime is bound at load and unbound before the roles drain; `host_facts` is
stored on the main bridge; each role is offered only its bridge tools; the role
session id is one lower-case RFC 4122 v4 check; the main-session prompt and
notice producer feeds the bridge queue; the kill-switch model, the dashboard run
refusal, the config diff and the picker data are host-neutral in core
(`packages/core/src/stopControl.ts`, `packages/core/src/dashboard.ts`, `packages/core/src/configEdit.ts`,
`packages/core/src/modelPicker.ts`); `concurrency` above the host's subagent ceiling is refused
at config parse; a role's shell and reads cannot reach another role's state or the
bridge credential, because bubblewrap is required: a role without it does not start; a role's rules are sealed by digest; a dead engine's roles are
reaped and a live engine's are not; a start after drain is refused; a late
interrupt success no longer kills a role, and a late refusal fails it closed; an end or drain that meets a role
already closing waits for that close, which still counts against the role cap, and a
start of that session is refused until the close settles; an end or drain that meets a
role's initial start cancels that start; one unverifiable pid record is logged and kept
while the other records are still reaped; a saved run whose invoking session can no
longer be read reports to the loaded conversation. The completion review of Phase 3
closed these as well: a role process never runs the mod's bridge work; the
PreToolUse hook is registered with `onFailure: "block"`, so a crashed or
timed-out hook blocks the call; a role's `--settings` refuse cross-session
messages; a restart after an unattended start is not bound to the prompt's
signal; a role resumes exactly when Claude persisted its session's transcript, a check made
after the previous process is reaped, so a turn Claude persisted but never answered also resumes
(the record names only the session); the in-flight bound is reserved before the body is read; a start beside
another live engine's process is refused; a prompt queued behind a remove or an
aborted prompt starts nothing; an interrupted turn is billed from its assistant
usage, a lower bound since those records carry stream-start usage snapshots; the close escalation is bounded and reports a failed group signal; each
role process's event record is bounded; skills and auto memory are disabled in
role processes; project and local settings in a role's writable checkout never
load (`--setting-sources user`); and the per-role stream log, which nothing read back, is
gone, so every role state write is atomic; a failed API turn with null thinking details reads as no reasoning, so its error text settles the turn. The Phase 3 review follow-up keeps the plugin code root and the state home out of every role's reach (a role whose checkout lies inside the plugin's code is refused its start), adopts a saved run from any subdirectory of the checkout root when its invoking session is unreadable, counts a failed launch against the role cap until its close settles, and keeps a pid record whenever a group signal could not be delivered. A role whose close fails stays live, so a drain closes it again and reports the failure.

The live saved-run resume proof is closed. Plan `0007-add-mathmod-module` ran on a
scratch repository and was interrupted in the `develop` stage (checkpoint phase
`running`). Its engine received SIGTERM, which wrote an auto-resume marker (reason
`plugin unloaded`, one attempt) and left the checkpoint `stopped` in `develop`. A
restarted session adopted the run from that checkpoint and settled it `landed` with
one merge attempt, landing OID `116341c2404238508a36219732d3079f109cb4b3`. The
driver logged the run as done. Evidence: the driver log, the checkpoints before and
after SIGTERM and at landing, and the auto-resume marker, held in the proof's
private evidence directory outside this repository.

Open items, each with the blocker that keeps it open. None waives a Safety article.

1. **Interactive-only surfaces.** Mods do not draw in `-p` or the SDK, so the
   dashboard pane and the pickers exist only interactively. Blocker: Claude Code
   platform. Headless use goes through `makina_config` and the tools.
2. **External interrupt.** No external process can interrupt an interactive session,
   so `/makina-stop` works only inside the session that owns the run. Blocker:
   Claude Code platform.
3. **Engine code under a live checkout.** A server keeps the code it started
   with until it ends. Where the plugin folder is a checkout edited in place
   (`bun scripts/plugin-snapshot.ts live`, or `--plugin-dir`), a `/reload-plugins`
   reloads the mod and reconnects the relay, but an engine change takes effect
   only in the next server: end the session, or stop the server with a signal. A
   deployed snapshot never changes in place, so this touches development alone.
4. **Engine credential scope and the session id after `/clear`.** The engine server
   reads `CLAUDE_CODE_SESSION_ID` once, when it starts, which can differ from the
   mod's `$.session.id()` (a pre-started process is claimed under a new id), so
   neither id keys the credential. Each server writes its credential in a
   directory of its own under the state home
   (`engine/<Claude Code pid>-<server pid>-<digest>/key`) and names it, with its
   socket, through the token-less `host_hello`, so concurrent sessions never
   share a credential. The main model can read these files; roles cannot. Blocker:
   Claude Code mod API.
5. **Advertised bridge tool.** `tools/list` advertises `host_hello`. The mod API
   cannot hide a tool, so the `tool.call` deny is its only gate; it answers two
   paths and no secret, and every call that acts travels on the socket behind the
   credential. Blocker: Claude Code mod API.
6. **Credential read bound.** `$.fs.read` takes no limit and the mod API has no
   `stat`, so the length check after the read is the only gate. Blocker: Claude
   Code mod API.
7. **Built-in plugins in role processes.** The CLI loads its built-in plugins (and
   their hooks) into every role process; `--setting-sources`, `--settings` and
   `enabledPlugins` do not remove them, and `--bare` requires an API key. `--safe-mode`
   also disables the `--settings` PreToolUse hook: a Haiku probe on 2.1.312 ran
   `echo hello-probe` through `--safe-mode --settings '{PreToolUse Bash hook: exit 2}'`
   and the hook's marker never fired, so it would remove role enforcement. Blocker:
   Claude Code platform.

8. **Reload residue.** `/reload-plugins` takes the mod first and gives a restarted
   engine about half a second, so it cannot stop a role agent. The unload writes
   each role's stop marker, which refuses all its tools, and the next load stops and
   confirms the agents before it adopts a run. A command already running ends at that
   stop or at its 600 s bound, inside its sandbox. Blocker: Claude Code platform.
9. **Other plugins on role agents.** A role agent runs in the session, so the
   `--strict-mcp-config` isolation of a role process is gone: other plugins' hooks run
   on its tool calls, and a `tool.check` that answers allow overrides a role's
   PreToolUse deny. Blocker: Claude Code platform.
10. **Silent provider connection.** A connection that stays silent keeps an agent
    `running` until a person stops the run: a role turn has no time bound, and the
    host's deadlock look sees only the role's processes. Blocker: Claude Code
    platform.
11. **Provider status of a failed turn.** `turn.complete` carries no status and
    transcript rows carry it in prose, so the engine reads `apiErrorStatus` from the
    agent's transcript, a record no contract promises, at a path derived from the
    session transcript `classic.SubagentStart` names, since `classic.SubagentStop` does
    not fire on a failed turn. What it cannot prove fails the turn as permanent.
    Blocker: Claude Code mod API.
12. **Lines typed into a viewed role.** A line typed into a running agent raises no
    plugin event and lands in its turn, so the engine cannot record it; only a turn
    with no admission is recorded as a foreign admission. Blocker: Claude Code mod API.

The mod's commands, reports and stop surfaces, the dashboard pane, the progress
band and the settings panel are built on this engine; the README's Claude Code
sections describe how they behave.
