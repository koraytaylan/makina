# Agent guide

This guide says how to apply the constitution in `CONTRIBUTING.md`; it never
states law itself, and citations name constitution articles by exact heading.

## Start here

1. Follow inherited workspace instructions first; this file does not replace
   them.
2. Read `CONTRIBUTING.md` in full before any change (Scope and authority).
3. Read `README.md` for command behavior, installation, and the plan authoring
   contract.
4. Run `git status --short` before editing and note unrelated changes to
   preserve (Commits).
5. Use the project map below to read the relevant modules and matching tests
   instead of scanning dependencies, runtime state, or the whole repository.

## Project map

- `src/index.ts` exports the server plugin through `src/opencode/plugin.ts`;
  `src/plugin.ts` owns host-neutral plugin lifetime (see the table below).
- `src/tui.ts` exports the separate CLI/TUI plugin through `src/opencode/tui.ts`
  (Project and toolchain).

Keep this table current per Change discipline.

| Concern | Start with |
| --- | --- |
| Entrypoints, plugin lifetime, command/tool/hook registration, admission, auto-resume, approval orchestration and unload teardown | `src/index.ts` (server entry), `src/plugin.ts` (core lifetime, tools, commands, auto-resume; `MakinaHost`), `src/opencode/plugin.ts` (OpenCode registration, catalog lookup, session move and location anchor), `src/tui.ts` (TUI entry), `src/opencode/tui.ts` (TUI setup and `/makina-config`), `src/permissions.ts` (tool permission names, the tool namespace and tool-result framing), `src/opencode/locationAnchor.ts` (keeps a background run's location loaded), `src/selfRepair.ts` (repairs and resumes a failed run), `src/commandText.ts` (the name and help text of the commands both hosts define) |
| Main-chat planning, discovery, nested authors, the shared active-worker cap and planning review | `src/planning.ts`, `src/planningPrompts.ts`, `src/planningPool.ts`, `src/planningTypes.ts` |
| Planning branches, plan approval landing and its kill switch | `src/author.ts` (plan/approve command entry and legacy draft approval), `src/authorPlanName.ts` (plan-name rewrite on approval), `src/authorPublish.ts` (publishes a validated draft's commit), `src/authorDraftCopy.ts` (draft copy, number reservation and publication proof), `src/planningBranch.ts` (branch records, exact squash landing), `src/approvalControl.ts` (approval locks and stop), `src/approvalWording.ts` (the host split and direct-host wording of the approval step); `src/drafts.ts` retains only legacy external drafts |
| Per-user state home, repository identity keys and canonical plan numbering | `src/stateHome.ts`, `src/planNumbers.ts` |
| Plan parsing, authoring vs structural validation, frontmatter, DAG, touches and path resolution | `src/plan.ts` (`loadPlan`, `validatePlan`, the plan toolchains), `src/planValidate.ts` (plan layout, document and task-list validation), `src/planDocument.ts` (`PLAN.md` parsing and proof fields), `src/planTask.ts` (task packet parsing and gated tasks), `src/planTaskMetadata.ts` (task metadata and body checks), `src/planTaskGrain.ts` (junior-task bounds), `src/planTaskGraph.ts` (task DAG and touch claims), `src/planArchitecture.ts` (`ARCHITECTURE.md` invariants and steps), `src/planFrontmatter.ts` (frontmatter read and write, `PlanError`, `INTEGRATION_CHECKOUT_NAME`), `src/planStatus.ts` (status normalization and packet filename ids), `src/planChecks.ts`, `src/planPaths.ts` (where plan records live), `src/resolvePlanDir.ts`, `src/taskGraph.ts`, `src/touchClaims.ts`, `src/patterns.ts`, `src/types.ts`; `src/planGuide.ts` is the authoring guide `/makina-init` installs |
| Execution contracts, fresh-checkout witnesses, readiness/admission and original-blocker replay | `src/executionContract.ts` (pending-task route validation and fixture ownership), `src/executionParse.ts` (approved witness parsing), `src/executionFields.ts` (execution names, the field and path grammar and undeclared-key reporting), `src/executionBaseline.ts`, `src/executionWitness.ts` (execution witness checks and original-blocker replay), `src/lifecycle.ts` (disposable checkouts and their cleanup reporting), `src/lifecycleProof.ts` (guarded fresh-checkout proof sweeps, witness fixtures and pinned constraint sources); feasibility proofs: `src/feasibility.ts` (repair and planning proofs), `src/feasibilityAdmission.ts` (implementation admission and the witness proof), `src/feasibilityPreflight.ts` (baseline preflight in fresh checkouts), `src/feasibilitySection.ts` (the `ARCHITECTURE.md` Feasibility rows), `src/feasibilityModels.ts` (configured model refusals and the readiness lookup type) |
| Factory run entry, admission, the run under its lock, checkpoint initialization, integration worktree registration, durable admission and attempt records | `src/factory.ts` (`startFactory`, `runFactory`, outcome settlement), `src/factoryAdmission.ts` (admission refusals and role model resolution), `src/factoryCheckpoint.ts` (fresh-run checkpoint initialization), `src/factoryLocked.ts` (the run under its lock, active run and adoption of committed landings), `src/factoryWorktree.ts` (integration worktree registration), `src/attemptRecord.ts` |
| Factory run context: shared types, owned-branch checks, stop/failure persistence, role rules, tracked role sessions, architect scopes and prior-finding compaction | `src/factoryContext.ts` (owned-branch checks, the repair entry, task status writes and the resolved role model), `src/factoryTypes.ts` (`FactoryDeps` and the run, task and integration shapes), `src/factoryStop.ts` (stop causes, persisted stops and failures, concurrent-failure suffixes), `src/factoryRoles.ts` (developer, reviewer and architect tool rules), `src/factoryRoleSessions.ts` (tracked role sessions and turn settlement), `src/factoryArchitect.ts` (integration-architect scopes), `src/factoryFindings.ts` (prior-finding compaction and blocking findings) |
| Final integration, completion records, base landing and stopped-run reports | `src/factoryFinalize.ts` (finalize, integration rounds and completion), `src/factoryLanding.ts` (base-branch landing checks, landing and cleanup), `src/factoryMerge.ts` (merge and squash landing commits), `src/factoryLocalSettings.ts` (the local settings migration), `src/factoryReport.ts` (the stopped-run report and follow-up wording) |
| Role token usage: per-turn tallies, persisted totals and their formatting | `src/tokenUsage.ts` (fed by `PromptOptions.onUsage` in `src/sessions.ts` through `FactoryDeps.recordTokens`; per-task and run-level totals on the checkpoint, summed in `src/dashboardRun.ts`) |
| Task scheduling, develop/gate/review/land retries, in-session gate corrections, merge budget and conflict resolution | `src/taskPool.ts`, `src/taskRun.ts`, `src/taskOrchestrator.ts` (task-scoped coordinator, also driven by repair), `src/baselineGates.ts` (plan-wide gate failures judged against the task's base) |
| Integration review rounds, convergence budget, bounded batch review, fixes and architect-recorded plan amendments (integration findings and task plan blockers) | `src/factoryIntegration.ts`, `src/integrationRound.ts` (round entry, fix passes and review rounds), `src/integrationGates.ts` (gate sweep and gate round) and `src/integrationGateRecord.ts` (restored gate mutations and gate repair records), `src/integrationReviewPin.ts` (pinned review head and reviewed ranges), `src/integrationDelta.ts` (incremental delta review and read-only verification), `src/integrationScope.ts` (scope judgement and packet instructions), `src/integrationFinalVerdict.ts` (final integration verdict and bounded review options) and `src/integrationVerdict.ts` (single verdict attempt and announcement), `src/integrationReview.ts` (finish, direct and bounded review), `src/integrationReviewTypes.ts`, `src/integrationLevel.ts` (scope judgement and review levels), `src/integrationFixes.ts` (rejected scopes and bounded fixes), `src/integrationPacket.ts` (packet partition, framing and direct packets), `src/integrationReceipts.ts` (scope packets, receipts and decisions), `src/integrationLedger.ts` (receipt ledger), `src/integrationDecision.ts` (decision parsing and receipt summaries), `src/integrationFix.ts`, `src/planAmendment.ts`, `src/factoryReporters.ts` |
| Host boundary (core vs the OpenCode and second-host adapters) | `src/plugin.ts` (`MakinaHost`, `startMakina`), `src/sessions.ts` (`SessionApi`, `CommandRequest`), `biome.json` overrides, `lint/coreRuntimeRequire.grit` (its patterns are the one deny-list of runtime loaders, loader carriers and module escapes in core), `tsconfig.core.json` (declares the split and resolves side-effect imports; the test holds `biome.json` to it), `test/hostBoundary.test.ts`, `test/hostBoundary.lint.test.ts` (lint probes) and their shared split readers in `test/hostBoundary.ts` |
| Native session adapter, role lifecycle, model pinning, prompt delivery, retry delays and structured-reply extraction | `src/sessions.ts`, `src/backoff.ts` (retry delay doubling, shared with the mod), `src/opencode/pluginSessions.ts` (adapter entry, teardown and the OpenCode session members), `src/opencode/pluginSessionTools.ts` (makina tool registration, role shell and file-tool wrappers, `addMakinaTool`), `src/opencode/pluginSessionRegistry.ts` (role environment registry and owned-environment purge), `src/opencode/pluginSessionHolds.ts` (held session steps and prompt admissions), `src/opencode/pluginSessionMembers.ts` (role environment and host-neutral session members), `src/opencode/pluginSessionTranscript.ts` (OpenCode session and transcript record mapping), `src/contextBudget.ts` (bounds a role request by clearing its oldest tool outputs and plain-text reasoning), `src/roleConfinement.ts` (confines a role's writes to its own checkout), `src/roleCheckoutOnly.ts` (confines a checkout-only role's reads and shell view to its checkout and toolchains), `src/structuredReply.ts`, `src/jsonSpans.ts` (`parseJsonText` for a whole text, `parseJsonSpan` for a span) |
| Role packets and instruction discovery | `src/prompts.ts` |
| Claude role PreToolUse hook: Bash confinement and file-tool judgement (protected state, Glob patterns, rules) | `src/claude/roleHook.ts` (hook entry, Bash), `src/claude/roleShellAccess.ts` (the static screen that refuses a Bash command naming protected state) and `src/claude/roleShellWords.ts` (the shell normalisation the screen judges), `src/claude/roleShellPaths.ts` (glob and `/proc` reach), `src/claude/roleShellBases.ts` (`cd` bases and candidate paths) and `src/claude/roleShellLimits.ts` (the screen bounds), `src/claude/roleFileUse.ts` (Read, Grep, Glob, Edit), `src/claude/roleFilePaths.ts` (path judgement and rules), `src/claude/roleFileGlob.ts` (Glob search and pattern expansion) and `src/claude/roleFileVerdict.ts` (hook verdict and refusal shapes) |
| Claude role failed-turn text: result text and bounded provider diagnostics from the errors list | `src/claude/roleFailure.ts`, `src/claude/roleStream.ts` |
| Worker reports and independent review verdicts | `src/developerReport.ts`, `src/verdict.ts` |
| Gate execution, role authority, proof caching, build/scratch directories and the login-shell `PATH` | `src/gates.ts` (gate sweep), `src/gateResult.ts` (gate result types and bounded output), `src/gateRun.ts` (one gate's run), `src/gateGuard.ts` (checkout and preparation guards), `src/verifyTool.ts` (the `makina_verify` tool, kept out of `src/verification.ts` because `src/gates.ts` imports that module), `src/verification.ts`, `src/runShell.ts` (spawns and gate runs), `src/runShellOutput.ts` (bounded gate output), `src/runShellResult.ts` (exit statuses and the reported gate result), `src/loginPath.ts`, `src/execution.ts` |
| Checkout-only role confinement: home and host tree fences a role shell binds or hides | `src/roleCheckoutOnly.ts`, `src/roleCheckoutOnlyRoots.ts` (private roots, hidden roots and the writable build directory), `src/roleHomeTrees.ts` (home containers, Claude Code home directory, host trees) |
| Git operations, disposable worktrees, review diff provenance, checkout fingerprints, checkpoints, locks and stop markers | `src/git.ts` (the Git entry points), `src/gitProcess.ts` (Git subprocess runner and environment), `src/gitRepository.ts` (repository identity and revisions), `src/gitTree.ts` (trees, blobs and commits), `src/gitStatus.ts` (status and changed paths), `src/gitMerge.ts` (branch merges and lockfile diffs), `src/gitWorktree.ts` (worktrees and disposable checkouts), `src/reviewDiff.ts`, `src/checkoutSnapshot.ts` (read-only checkout identity and restore), `src/snapshotEntries.ts` (content-free entry digests and bounded file hashing), `src/sharedGitState.ts` (shared-Git-state reads and change detection), `src/checkpoint.ts` (run paths, branch names, checkpoint load and save), `src/checkpointValidate.ts` (checkpoint shape validation), `src/checkpointLock.ts` (run and self-repair locks and stale-lock judgement), `src/checkpointStop.ts` (kill-switch stop markers and their reasons), `src/checkpointIgnore.ts` (Git ignore rules for the state directory) |
| Immediate stop control, background runs and auto-resume markers | `src/runControl.ts`, `src/backgroundRun.ts`, `src/stopControl.ts` (host-neutral kill-switch model: targets, markers, confirmation and outcome), `src/opencode/tuiStop.ts` (OpenCode session discovery, interrupts and dialog), `src/plugin.ts`; approval stops in `src/approvalControl.ts` |
| Approved plan integrity and completion roll-up | `src/planRecord.ts`, `src/status.ts` |
| In-run record repair and stopped-run baseline/edit recovery | `src/repair.ts`, `src/recover.ts`, `src/integrationEdits.ts` |
| Model-led repair workflow, including unapproved planning-batch repairs, and durable repair attempt records | `src/repairAgent.ts`, `src/repairDriver.ts`, `src/draftRepair.ts`, `src/repairRecord.ts` |
| Repository initialization (`/makina-init` scaffold, commit and session move) | `src/init.ts`, `src/opencode/initSession.ts` |
| Factory settings and narrowly scoped config edits | `src/config.ts` (settings file read, write and parse orchestration), `src/configBasic.ts` (base branch, land strategy, concurrency and the host concurrent subagent ceiling), `src/configCaps.ts` (`[caps]`), `src/configGates.ts` (`[[gates]]`), `src/configModels.ts` (`[models]` and the role list), `src/configEdit.ts` (edits), `src/configEditValues.ts` (typed editor values, `ConfigEditError` and the changed-settings diff), `src/configTomlLines.ts` (line-preserving TOML declaration edits), `src/configModelEdit.ts`, `src/modelPicker.ts` (role labels, inherit value and picker search) |
| Dashboard data, layout and TUI commands | `src/dashboard.ts` (plan loading and the poll snapshot), `src/dashboardRun.ts` (run states, timing, tokens and run refusals), `src/dashboardTypes.ts` (display shapes and run-state labels), `src/dashboardTasks.ts` (task packets), `src/dashboardFiles.ts` (plan document reads), `src/dashboardInvalid.ts` (unreadable and invalid entries), `src/dashboardPlanning.ts` (pending planning batches), `src/dashboardLayout.ts`, `src/dashboardTree.ts`, `src/dashboardWaves.ts` (wave and timeline layout), `src/dashboardWaveTypes.ts`, `src/dashboardWaveGraph.ts` (dependency graph resolution), `src/dashboardWaveLabels.ts` (label fitting and display width), `src/dashboardTaskStatus.ts`, `src/opencode/tuiDashboard.tsx` (the `MakinaDashboard` and `DashboardPanel` entries), `src/opencode/tuiDashboardModel.tsx` (props, signals, timeline and detail types, `fileMarkdown`), `src/opencode/tuiDashboardTheme.tsx` (labels, theme, `planCount`, syntax), `src/opencode/tuiDashboardState.tsx` (reloads, actions and the layout render), `src/opencode/tuiDashboardTimeline.tsx` (timeline navigation and workstream collapse), `src/opencode/tuiDashboardTimelineView.tsx` (the timeline pane), `src/opencode/tuiDashboardSelection.tsx` (sidebar selection and detail), `src/opencode/tuiDashboardLayout.tsx` (layout, tree, detail pane and footer), `src/opencode/tuiDashboardKeys.tsx` (key bindings and navigation commands), `src/opencode/tuiDashboardRun.tsx` (run and stop requests and the admission guard), `src/opencode/tuiDashboardRegister.tsx` (panel slot, dashboard command and session tab), `src/opencode/tuiCommand.ts`, `src/opencode/tuiModel.ts` (role model pickers and the selected-model reference) |
| Headless `/makina` text summary on Claude Code (D4), built from the dashboard data | `src/claude/dashboardSummary.ts` |
| Claude Code engine (second host): stdio MCP server, load/unload, engine host and command registry, tool mapping, bridge queue and wire protocol, mod hooks, packaging | `src/claude/contract.ts` (shared interface), `src/claude/server.ts` (stdio entry, bridge token, and the SIGINT, SIGTERM and SIGHUP stop), `src/claude/lifecycle.ts` (load, unload), `src/claude/toolRouter.ts` (the MCP tool router: token-checked bridge calls and core tool calls), `src/claude/host.ts` and `src/claude/commandRegistry.ts` (engine host), `src/claude/mcpMessages.ts`, `src/claude/requestIdScanner.ts` and `src/claude/jsonToken.ts` (top-level id of an over-cap line, streamed) and `src/claude/mcpProtocol.ts` (MCP dispatch and cancellation) and `src/claude/mcpServe.ts` (stdio loop that never waits on in-flight calls) and `src/claude/callAdmission.ts` (per-lane in-flight call limits; a full lane is refused at once), `src/claude/toolMapping.ts`, `src/claude/bridgeProtocol.ts` (pure wire types, caps and constants; its imports are exactly `PRODUCT_NAME` from `src/commandText.ts` and the pure text helper `printableExcerpt` from `src/excerpt.ts`; `src/commandText.ts` imports only `src/types.ts`, whose one import is type-only, so the loader stays safe), `src/claude/bridgeGuards.ts` (pure payload guards, including the record guard `isPlainJsonObject` from `src/record.ts`), `src/claude/bridgePoll.ts` (poll answer and settled-id bound helpers), `src/claude/bridgeArguments.ts` (host_poll and host_reply argument parsers, refusal-returning), `src/claude/bridgeRequests.ts` (queued host request payload kinds and their guard) and `src/claude/bridgeReplies.ts` (the mod's parsers of bridge tool results), `src/claude/bridgeQueue.ts`, `src/claude/bridgeQueueState.ts` and `src/claude/bridgeQueuePoll.ts` (queue), `src/claude/stopInput.ts` (stdio input end), `src/claude/register.ts` (the mod's hook registration), `src/claude/modSupport.ts` (engine calls, the bridge credential, transcript writer and main-chat check), `src/claude/modBridge.ts` (bridge loop start and restart, held-poll settle, loop ports and queued request delivery), `src/claude/modStatus.ts` (status line and run-view redraw), `src/claude/modFacts.ts` (model and effort posts), `src/claude/modPane.ts` (dashboard pane hooks), `src/claude/modCommands.ts` (command registration and command runs), `src/claude/modLoop.ts` (the loop and its failure reporting), `src/claude/modLoopDelivery.ts` (the applied-and-acked dedupe state, host request delivery and the Claude surface ports) and `src/claude/modTypes.d.ts` (mod and its declared API; the loop's dedupe state lives in `reloadSafeRegistry`), with `.claude-plugin/plugin.json`, `.mcp.json` and `hooks/hooks.json` |
| Claude Code dashboard pane: the pane model the engine builds from the dashboard data, its bounded wire and the mod's open, refresh and render hook | `src/claude/dashboardPane.ts` (engine model from the dashboard data), `src/claude/paneModel.ts` (pure pane model, encoding and parsing, mod-loadable), `src/claude/dashboardPaneView.tsx` (the Pane drawing over the element table), `src/claude/modPane.ts` (open, refresh and render hook), `src/claude/modStatus.ts` (the tick that refreshes it) |
| Claude Code progress band: the band model the engine builds from the run progress, its bounded wire, and the mod's refresh, render hook and drawing | `src/claude/progressBand.ts` (engine band model from the run progress), `src/claude/bandModel.ts` (pure band model, encoding and parsing, mod-loadable), `src/claude/progressBandHook.ts` (band state, status-tick refresh and AbovePrompt render hook), `src/claude/progressBandView.tsx` (the band drawing over the element table) |
| Claude Code mod commands: the command catalog the mod registers, each command's engine run, and the `host_command` bridge tool | `src/claude/commandCatalog.ts` (pure catalog and `--yes` flag, shared by the mod and the engine), `src/claude/commandConfirm.ts` (the mod's confirmation dialog for `/makina-stop` and `/makina-model-reset`), `src/claude/commands.ts` (init, stop, plan-stop and summary runs over the core primitives, and `runHostCommand`), `src/claude/settingsCommands.ts` (config and role-model runs), `src/claude/settingsPicker.ts` (the bare /makina-model and /makina-config dialogs, answered with the typed arguments), `src/claude/commandSupport.ts` (the engine command context and argument helpers), `src/claude/toolRouter.ts` (routes `host_command`), `src/claude/modCommands.ts` (registers the commands and runs each `command.run` through the engine) |
| Claude Code role processes: one headless `claude -p` per role session, its supervision, stream and turns | `src/claude/roleProcesses.ts` (supervisor entry: start, process lookup, end, forget and drain), `src/claude/roleProcessAdmission.ts` (live cap and refusal of a tracked session), `src/claude/roleProcessSupervise.ts` (restart loop and restart budget), `src/claude/roleProcessClose.ts` (close, drain and exit-state settlement), `src/claude/roleSupervisorState.ts` (shared supervisor state and launch records), `src/claude/roleProcess.ts` (factory and process handle), `src/claude/roleSession.ts` (session state and types shared by the role-process modules), `src/claude/roleSessionRecords.ts` (event record, failure and group-signal transitions, stdin and control state), `src/claude/roleSessionWrites.ts` (deadline-bounded stdin writes and control requests), `src/claude/roleProcessInit.ts` (stream init and initialize validation), `src/claude/roleProcessStart.ts` (spawn and handshake), `src/claude/roleProcessStateFiles.ts` (state files, role record and transcript check), `src/claude/roleProcessWritable.ts` (writable-tree link check and refusal), `src/claude/roleProcessArguments.ts` (claude command line and session flag of a role process), `src/claude/roleProcessStream.ts` (stream dispatch and turn settlement), `src/claude/roleProcessExit.ts` (exit settlement, pid-record removal at exit and the group-ungroupable error), `src/claude/roleProcessTurns.ts` (turns, control and close), `src/claude/roleProcessRegistry.ts` (pid records and orphan reap), `src/claude/roleProcessIdentity.ts` (process identity from Linux `/proc`), `src/claude/roleStream.ts` (stream-json reader), `src/claude/roleContract.ts` (role contract), `src/claude/roleEnv.ts` (scrubbed role environment) |
| Claude Code role enforcement: rules, command-line settings, PreToolUse hook and bridge | `src/claude/roleRules.ts` (rules to tools and the rules file), `src/claude/roleSettings.ts` (role command line and hook settings), `src/claude/roleHook.ts` (the PreToolUse hook program), `src/claude/roleSandboxStart.ts` (the start gate: bubblewrap must create the role's sandbox, probed at every start), `src/claude/roleHardLinks.ts` (the start check that refuses a name in any writable tree for a protected file's inode), `src/claude/roleBridge.ts` and `src/claude/roleRegistry.ts` (per-role bridge tokens and main-session facts) |
| Checkout-only role shell scope (readable and hidden trees) and the Git signing trees its sandbox keeps | `src/roleCheckoutOnly.ts`, `src/roleSigning.ts` |
| Existing canonical path lists for sandbox masks, binds and tree exclusions | `src/existingPaths.ts` |
| Claude Code MCP tool names (the `mcp__<server>__<tool>` spelling the mod, role rules and packaging check share) | `src/claude/mcpToolNames.ts` (`mcpToolPrefix`, the one place the separator and prefix are spelled) |
| Claude Code session API over role processes | `src/claude/sessionApi.ts` (SessionApi entry), `src/claude/sessionRoles.ts` (role operations: reserve, prompt, wait, interrupt, environment and removal), `src/claude/sessionRoleProcess.ts` (role process lifecycle: ensure, live lookup, close and state removal), `src/claude/sessionState.ts` (shared runtime and role types), `src/claude/sessionTranscript.ts`, `src/claude/sessionModel.ts` (model grammar), `src/claude/sessionErrors.ts` (refusals) |
| Run activity, progress footer and live run status sessions | `src/progress.ts`, `src/factoryProgress.ts`, `src/opencode/factoryProgressView.tsx`, `src/opencode/tuiProgress.ts`, `src/opencode/runStatus.ts` (anchor retitled live, one held session per host sweep; fed by `observeRunActivity` in `src/factoryActivity.ts`), `src/claude/statusLine.ts` (the Claude Code status line) |
| Host-neutral session and transcript shapes; Claude Code role-process contract | `src/sessionShapes.ts`, `src/opencode/modelGrammar.ts` (OpenCode `provider/model[#variant]` grammar), `src/claude/roleContract.ts` (role contract and session id shape), `src/claude/sessionApi.ts` (ClaudeSessionApi and the bound role runtime), `src/claude/roleProcess.ts` (one `claude -p` role process over stream-json), `src/claude/roleProcesses.ts` (supervisor entry, launch records), `src/claude/roleProcessAdmission.ts` (live cap), `src/claude/roleProcessSupervise.ts` (restart loop), `src/claude/roleProcessClose.ts` (close and drain), `src/claude/roleProcessRegistry.ts` (pid records and orphan reaping), `src/claude/roleStream.ts` (stream-json records), `src/claude/roleRules.ts` (rules to flags, bridge tool names), `src/claude/roleHook.ts` (PreToolUse enforcement), `src/claude/roleEnv.ts` (scrubbed role environment), `src/claude/roleBridge.ts` (loopback role endpoint), `src/claude/roleRegistry.ts` (per-role bearer tokens and the main session facts), `src/claude/credential.ts` (bearer credential generator) |
| Durable plugin diagnostics: resume scans, abandoned waits, marker write failures and location anchor events the conversation never sees | `src/diagnostics.ts` |
| External record, wire, SDK, configuration and environment key spellings, each declared once as a computed-key constant | `src/externalKeys.ts` |
| Plan toolchains declared in `PLAN.md` and their login-`PATH` check, feeding the checkout-only shell scope | `src/toolchains.ts` |
| Host process environment, read only through one accessor and passed to readers as a defaulted parameter | `src/hostEnvironment.ts` |
| Typed failure classes, one class per module (lint allows one class per file) | `src/reviewDeliveryError.ts`, `src/hostSnapshotError.ts`, `src/correctablePlanningRequest.ts`, `src/claude/malformedPollReply.ts`, `src/claude/applyFailure.ts`, `src/claude/unreadableReply.ts`, and the session delivery failures `src/transientError.ts`, `src/sessionTurnError.ts`, `src/sessionLostError.ts`, `src/sessionNoReplyError.ts`, `src/sessionTransportError.ts`, `src/sessionInterruptedError.ts` |

- Most modules have a `test/<module>.test.ts`; others are covered through other
  suites, so search `test/` for importers before assuming none exist.
- `test/factory.e2e.test.ts` and `test/author.e2e.test.ts` cover host
  lifecycles, plugin tests cover command/hook wiring, and `test/refusal.test.ts`
  and `test/validate.test.ts` cover refusal/validation contracts.

## Shared helper index

This index lists the helpers that Shared helpers and single sources of truth
requires you to search and reuse.

| Need | Use |
| --- | --- |
| Any Git process | `src/git.ts`: `git`/`gitOk`, `WITHOUT_HOOKS`, `shortOid`; `src/gitRepository.ts`: `revParse`, `resolveRevision`, `branchHead`, `isAncestor`, `repositoryRoot`; `src/gitStatus.ts`: `statusClean`, NUL-delimited `diffNameOnly`/`changedPathListing`; `src/gitTree.ts`: `mergeTree`, `commitAll`, `showIfPresent`, `treeEntries`, `REGULAR_FILE_MODES`; `src/gitProcess.ts`: `withoutGitOverrides` |
| Worktrees and fresh checkouts | `serializedWorktree`, `withDisposableWorktree`, `withDisposableScratchCheckout`, `parseWorktreeListing` (`src/gitWorktree.ts`); `acquireAll` (`src/git.ts`); `isolatedCheckout`/`logCheckoutCleanup` (`src/lifecycle.ts`) |
| Any other subprocess, scratch or build directory | `runShell`/`isGateTimeout`/`executionPathVariables` (`src/runShell.ts`); `executionEnvironment`/`removeBuildDirectory`/`shellQuote` (`src/execution.ts`) |
| Absent paths and host-state writes | `src/fsPath.ts`: `unlessMissing`, `unlessAbsent`/`lstatIfPresent`/`pathPresent`/`isAbsentPathError`; `src/fsCanonicalPath.ts`: `canonicalPath` (the real path of a possibly-missing path); `src/fsBoundedRead.ts`: `readBoundedStateFile` (a byte-capped read of untrusted host state); `writeFileAtomic`, `PRIVATE_FILE_MODE`/`PRIVATE_DIRECTORY_MODE` |
| Ordered, bounded or serialized async work | `src/sequential.ts`: `forEachSequentially`, `mapSequentially`, `foldSequentially`, `findSequentially`, `repeatSequentially`, `mapBounded`, `createSerializer`, `createKeyedSerializer`; pools via `createTaskPool`/`PlanningPool` |
| Teardown and multi-failure reporting | `disposeInOrder`, `failAfterCleanup`, `settleAll` (`src/dispose.ts`); `runCleanupSteps` (`src/gitWorktree.ts`) |
| Checkout identity and fingerprints | `src/checkoutSnapshot.ts`: `checkoutState`, `sameCheckout`, `restoreCheckout`, `SNAPSHOT_DIFF`; `src/snapshotEntries.ts`: `frameRecord`; `src/sharedGitState.ts`: `sharedGitState` |
| Run paths, branch names, stop markers, locks, checkpoints | `src/checkpoint.ts`: `factoryDir`, `slugDir`, `planBranchName`, `taskBranchName`, `PLAN_BRANCH_PREFIX`, `PLANNING_BRANCH_PREFIX`, `TASK_BRANCH_PREFIX`, `integrationWorktreePath`, `taskWorktreePath`, `integrationCheckout`, `taskCheckout`, `stopRequestPath`, `reviewEvidenceDir`, `loadCheckpoint`, `saveCheckpoint`; `src/checkpointStop.ts`: `requestStop`, `stopRequested`, `isStopRequestReason`; `src/checkpointLock.ts`: `acquireLock`, `parseLockOwner`, `runLockIsLive`, `acquireSelfRepairLock`, `selfRepairIsLive`, `runIsStoppable` |
| Plan paths, numbers, containment and regexes | `src/planPaths.ts` (`inPathTree`, `relativeInside`, `canonicalCheckoutChild`), `src/planNumbers.ts`, `src/patterns.ts` |
| Frontmatter, plan records, touches and reachability | `readFrontmatter`, `withFrontmatter`, `withFrontmatterBlock`, `frontmatterKeyPattern` (`src/planFrontmatter.ts`); `restorePlanRecord`, `planRecordIntegrityIssues` (`src/planRecord.ts`); `planRecordsDirty`, `protectedPlanRecordsDirty` (`src/integrationEdits.ts`); `src/touchClaims.ts`; `dependencyAncestors` (`src/taskGraph.ts`) |
| Model replies and JSON shapes | `structuredReply`/`jsonFences` (`src/structuredReply.ts`), `jsonSpans`/`parseJsonSpan` (`src/jsonSpans.ts`), `parseVerdictRecord` (`src/verdict.ts`), `parseDeveloperReport` (`src/developerReport.ts`); guards in `src/record.ts` (`isPlainRecord`, ...) |
| Error text and refusals | `errorMessage`, `errorCode`, `asRefusal`, `isRefusal`, `refusalReason` (`src/errorMessage.ts`) |
| Bounded text, ordering, hashing, no-ops | `excerpt`, `codePointPrefix`, `MAX_ROLE_SUMMARY_CHARACTERS` (`src/excerpt.ts`), `isUtf8Continuation` (`src/utf8.ts`), `compareCodeUnits` (`src/compare.ts`), `sha256Hex` (`src/sha256.ts`), `noop`, `ignoreRejection` (`src/noop.ts`) |
| Retry backoff ceiling and doubling delay | `doublingBackoffMs`, `RETRY_BACKOFF_CEILING_MS` (`src/backoff.ts`, pure, shared with the mod) |
| Host process environment | `hostEnvironment` (`src/hostEnvironment.ts`); never spell `process.env` |
| Process-wide state, state home, permissions, tool results | `reloadSafeRegistry` (`src/hostRegistry.ts`); `makinaStateHome`, `repoKey`, `repositoryIdentity` (`src/stateHome.ts`); `MAKINA_PERMISSIONS`, `MAKINA_TOOL_NAMESPACE`, `toolResult` (`src/permissions.ts`) |
| Host requests and role sessions | `boundedHostRequest`, `HOST_REQUEST_TIMEOUT_MS`, `sessionCheckoutRoot` (`src/sessions.ts`); `spawnTrackedSession`, `finishTrackedSession`, `finishAfterTurn` (`src/factoryRoleSessions.ts`); `runStopRequested`, `concurrentFailure` (`src/factoryStop.ts`); `readOnlyArchitectRules` (`src/verification.ts`) |
| Claude Code MCP tool names | `src/claude/mcpToolNames.ts` (`mcpToolPrefix`; the mod, `src/claude/roleRules.ts` and packaging import it, never re-spell `mcp__`) |
| Approval command availability and approval wording | `src/approvalWording.ts` (`hasApprovalCommand`, `directApprovalSentence`, `APPROVAL_LANDING`, `LEGACY_APPROVAL_PREFIX`) |
| TUI surfaces | `requireRepositoryRoot`, `makinaCommand`, `READABLE_TOAST_DURATION_MS` (`src/opencode/tuiCommand.ts`); `checkoutRoot` (`src/dashboard.ts`); `observeRunState`, `runReason`, `taskCompletionCounts` (`src/dashboardRun.ts`); `readPlanTasks` (`src/dashboardTasks.ts`); `RUN_STATE_LABELS` (`src/dashboardTypes.ts`); `displayWidth`, `truncateLabel`, `truncateReason` (`src/dashboardWaveLabels.ts`); geometry from `src/dashboardLayout.ts`; `writeFactoryConfigText` (`src/config.ts`) with the narrow config editors |
| Test fixtures (Tests) | `test/execution.ts` (`initTestRepository`, `scratchDirectories`, `removeFixtures`, `removeFixtureBuildDirectories`, `sh`), `test/env.ts` (`captureEnv`, `withEnv`, `withStateHome`), `test/init.ts` (`pinHermeticGitIdentity`), `test/timing.ts` (`within`, `pollUntil`), `test/sessionApi.ts`, `test/pluginHooks.ts` (`pluginRegistry`, `withPluginHooks`, `makinaHost`), `test/planFixture.ts`, `test/repairHarness.ts`, `test/developerReport.ts`, `test/taskModel.ts` (`runTaskModel`), `test/moveEvents.ts` (`moveEvents`), the engine harnesses `test/claudeBridgeHarness.ts`, `test/claudeLifecycleFixtures.ts`, `test/claudeMcpHarness.ts` and `test/claudeModLoopHarness.ts`, and `commitAll` from `src/gitTree.ts`, the role-process harnesses `test/claudeRoleHarness.ts`, `test/claudeRoleBridgeHarness.ts`, `test/claudeRoleLifecycleFixtures.ts`, `test/claudeRoleProcessHarness.ts`, `test/claudeFakeRoleProcess.ts` (`FakeRoleProcess`), `test/claudeSessionApiHarness.ts`, the stub fixtures `test/fixtures/claudeStub.ts`, `test/fixtures/claudeStubExit.ts`, `test/fixtures/claudeStubNames.ts`, `test/fixtures/claudeStubRecords.ts` and `test/fixtures/claudeStubTurns.ts`, the host-neutral `test/neutralSession.ts`, `test/claudeLocatingHost.ts` (`locatingRecordingHost`, a recording host whose session API locates a session in a directory), `test/stateIsolation.ts` (the `bunfig.toml` preload that gives each test process a private state home), and the dashboard fixtures `test/dashboardFixtures.ts` (`withDashboardState`, `linkedCheckoutFixture`, `useDashboardFixtures`, `editRunCheckpoint`, `seedPermissionPlan`, `withoutAccess`) and `test/dashboardWavesFixtures.ts` (the wave test helpers) |

## Workflows

### Bug fix

1. Locate the owning module in the project map and its tests.
2. Write a failing test that reproduces the defect (Tests).
3. Apply the fix per Change discipline and Robust code.
4. Update JSDoc and test titles that describe the behavior (Documentation
   comments), and apply User-facing behavior if the fix changes anything
   user-visible.
5. Follow Verification.
6. Commit and report per Commit and report.

### Refactor or consolidation

1. Confirm the duplication and consolidation thresholds first (Change
   discipline).
2. Reuse or extend the indexed helpers (Shared helpers and single sources of
   truth).
3. When parallel workers split a change by file, assign helper ownership per
   Shared helpers and single sources of truth.
4. Update the project map for added, split or renamed modules (Change
   discipline).
5. Move or delete JSDoc with every relocated or removed declaration
   (Documentation comments).
6. Follow Verification.
7. Commit and report per Commit and report.

### New or changed behavior

1. Add tests for the behavior and every fail-closed branch (Tests).
2. Implement the behavior per Change discipline, Robust code and Shared helpers
   and single sources of truth.
3. Apply the wording and `README.md` rules for anything user-visible
   (User-facing behavior).
4. Document only non-obvious contracts (Documentation comments).
5. Check the diff against Change discipline before verifying.
6. Follow Verification.
7. Commit and report per Commit and report.

### Factory and role behavior changes

1. Apply Project and toolchain before changing integrations.
2. Check the change against every Safety article: Safety: planning, readiness
   and repair; Safety: host authority and plan records; Safety: reviews and
   model replies; Safety: roles, sessions and budgets; Safety: runs, stops and
   resume; Safety: proofs and caching.
3. Then follow New or changed behavior above.

### Test work

1. Find the owning suite from the project map; search `test/` for importers when
   there is no `test/<module>.test.ts`.
2. Build fixtures from the Test fixtures row of the shared helper index (Tests).
3. Run the file as a focused proof, then follow Verification.
4. Commit and report per Commit and report.

### Documentation-only change

1. Make the edit, resolving any documentation conflict against the
   implementation and tests as Scope and authority directs.
2. Verify as the documentation-only bullet in Required checks directs.
3. Commit and report per Commit and report.

## Verification

1. Complete a related edit group, run focused proofs as useful, then run the
   commands in Required checks once for that group.
2. Install dependencies per Dependencies and repository hygiene.
3. A focused proof is `bun test test/plan.test.ts` (substitute the relevant
   file); plain `bun test` skips the `scripts/test.ts` coverage wrapper behind
   `bun run test`, so it never replaces the full suite.
4. Before memory-intensive tests, check RAM/swap per workspace instructions and
   run expensive jobs sequentially.
5. Use bounded commands and task-private `TMPDIR` scratch under `~/.cache`, then
   clean up your scratch.
6. Format per Required checks, then inspect the diff for rewritten unrelated
   work (Commits).

## Commit and report

1. Review `git status --short` against the changes you noted at start, then
   stage and commit per Commits.
2. When the user's OpenCode loads a commit snapshot (`README.md`, "Install"),
   run `bun run deploy` once after the verified group is committed, so the
   change goes live in one deliberate reload instead of on every saved edit.
3. Report per Required checks.
