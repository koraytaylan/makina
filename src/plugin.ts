import { mkdir, readdir, writeFile } from "node:fs/promises"
import { basename, isAbsolute, join, relative, resolve } from "node:path"
import process from "node:process"
import type { CommandEditor, CommandInvocation } from "@opencode/plugin/promise/command"
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin"
import type { ToolContext, ToolEditor } from "@opencode/plugin/promise/tool"
import { approvePlan, startPlanAuthor } from "./author.ts"
import {
  abortBackgroundRuns,
  backgroundRunActive,
  backgroundRunKey,
  clearAutoResumeMarker,
  drainBackgroundRuns,
  readAutoResumeMarker,
  trackBackgroundRun,
} from "./backgroundRun.ts"
import { LockHeldError, loadCheckpoint, requestStop } from "./checkpoint.ts"
import { parseFactoryConfig, readFactoryConfigText } from "./config.ts"
import { editedConfig } from "./configEdit.ts"
import { errorMessage } from "./errorMessage.ts"
import { executionBaselineIssues } from "./executionBaseline.ts"
import { type FactoryDeps, type runFactory, startFactory } from "./factory.ts"
import { isGitRepo, repositoryRoot } from "./git.ts"
import { initializeMakina } from "./init.ts"
import { moveInitializedSession } from "./initSession.ts"
import { ignoreMessage, ignoreRejection } from "./noop.ts"
import {
  approveCommandPrefixPattern,
  authorCommandPrefixPattern,
  commandPrefixPattern,
  stopPlanCommandPrefixPattern,
} from "./patterns.ts"
import { loadPlan, validatePlan } from "./plan.ts"
import { Planning } from "./planning.ts"
import { approvePlanningBranch } from "./planningBranch.ts"
import { pluginSessions } from "./pluginSessions.ts"
import { recoverFactoryRun } from "./recover.ts"
import { RepairAgents } from "./repairAgent.ts"
import { resolvePlanDir } from "./resolvePlanDir.ts"
import {
  admitSessionPrompt,
  boundedTurn,
  notifier,
  parseModelRef,
  type SessionApi,
  startActivityHeartbeat,
} from "./sessions.ts"
import { executeTaskAction, TASK_INSTRUCTIONS_LIMIT } from "./taskOrchestrator.ts"
import type { Checkpoint, FactoryConfig, Plan } from "./types.ts"

type CommandMode = "steer" | "queue"
type ModelRef = ReturnType<typeof parseModelRef>
type Log = (message: string) => void
const initCommandPrefixPattern = /^\/?makina-init(?:\s+|$)/u
const MAX_AUTO_RESUME_ATTEMPTS = 3
/** Bound for one host model-catalog request; it never bounds role work. */
const MODEL_LOOKUP_TIMEOUT_MS = 30_000
const AUTO_RESUME_REGISTRY_KEY = Symbol.for("opencode-makina.auto-resumes")

/** One in-process guard shared by every reloaded plugin instance. */
function autoResumeGuard(): Set<string> {
  const host = globalThis as typeof globalThis & Record<symbol, Set<string> | undefined>
  const guard = host[AUTO_RESUME_REGISTRY_KEY] ?? new Set<string>()
  host[AUTO_RESUME_REGISTRY_KEY] = guard
  return guard
}

/** Install the server-side tools and commands exposed by the Makina plugin. */
export async function setupMakina(context: PluginContext): Promise<() => Promise<void>> {
  const sessions = await pluginSessions(context)
  const api = sessions.api
  const log = ignoreMessage as Log
  const lookup = modelLookup(context)
  const repairs = new RepairAgents(api, (model, root) => lookup(parseModelRef(model), root))
  const planning = new Planning(api, (model, root, signal) =>
    lookup(parseModelRef(model), root, signal),
  )
  await registerServerTools(context, log, repairs, { api, planning })
  await registerCommands(context, api, log, { repairs, planning })
  ignoreRejection(
    autoResumeInterruptedRuns(context, api, log).catch((error) =>
      log(`makina auto-resume failed: ${errorMessage(error)}`),
    ),
  )
  return async () => {
    abortBackgroundRuns()
    await planning.dispose()
    await repairs.dispose()
    await sessions.dispose()
    await drainBackgroundRuns()
  }
}

/**
 * Resume runs that a previous plugin instance aborted for a host unload. The
 * checkpoint already owns the plan, base and accepted work; only admission and
 * the final report need to be re-established in this plugin instance.
 */
async function autoResumeInterruptedRuns(
  context: PluginContext,
  api: SessionApi,
  log: Log,
): Promise<void> {
  const root = (context as unknown as { location?: { directory?: string } }).location?.directory
  if (!root) return
  const entries = await readdir(join(root, ".makina", "factory"), {
    withFileTypes: true,
  }).catch(() => [])
  await Promise.allSettled(
    entries
      .filter((entry) => entry.isDirectory())
      .map(async (entry) => {
        const key = backgroundRunKey(root, entry.name)
        const guard = autoResumeGuard()
        if (guard.has(key)) return
        guard.add(key)
        try {
          await resumeInterruptedRun({ context, api, log, root, slug: entry.name })
        } finally {
          guard.delete(key)
        }
      }),
  )
}

async function resumeInterruptedRun(input: {
  context: PluginContext
  api: SessionApi
  log: Log
  root: string
  slug: string
}): Promise<void> {
  const { api, log, root, slug } = input
  const marker = readAutoResumeMarker(root, slug)
  if (!marker) return
  const key = backgroundRunKey(root, slug)
  if (backgroundRunActive(key)) return
  let checkpoint: ResumableCheckpoint | undefined
  try {
    checkpoint = await resumableCheckpoint(root, slug)
    if (!checkpoint) {
      clearAutoResumeMarker(root, slug)
      return
    }
    if (marker.attempts >= MAX_AUTO_RESUME_ATTEMPTS) {
      clearAutoResumeMarker(root, slug)
      await noticeResumeNotStarted(
        { api, log, checkpoint, slug },
        `skipped after ${marker.attempts} host reload attempts`,
      )
      return
    }
    if (!(await startResumedRun(input, checkpoint))) return
    log(`makina auto-resumed ${slug} after a host plugin reload`)
  } catch (error) {
    // A lock still releasing from the unloaded instance keeps the marker for
    // the next setup or manual run without a notice that it will not resume;
    // every other failure, including an unreadable checkpoint, is not retryable.
    if (error instanceof LockHeldError) {
      log(`makina auto-resume deferred for ${slug}: ${errorMessage(error)}`)
      return
    }
    clearAutoResumeMarker(root, slug)
    log(`makina auto-resume failed for ${slug}: ${errorMessage(error)}`)
    if (checkpoint) {
      await noticeResumeNotStarted({ api, log, checkpoint, slug }, `failed: ${errorMessage(error)}`)
    }
  }
}

type ResumableCheckpoint = Checkpoint & { invokingSessionID: string }

/**
 * Admit a resumed factory run and deliver its final report to the invoking
 * conversation; returns false after clearing the marker when the run is refused.
 */
async function startResumedRun(
  input: { context: PluginContext; api: SessionApi; log: Log; root: string; slug: string },
  checkpoint: ResumableCheckpoint,
): Promise<boolean> {
  const { api, log, root, slug } = input
  const target = await loadResumeTarget(root, checkpoint.planDir)
  const controller = new AbortController()
  const start = await startFactory({
    api,
    root,
    plan: target.plan,
    config: target.config,
    invokingSessionID: checkpoint.invokingSessionID,
    delivery: "steer",
    signal: controller.signal,
    log,
    modelExists: modelLookup(input.context),
  })
  if (start.kind === "refused") {
    clearAutoResumeMarker(root, slug)
    await noticeResumeNotStarted({ api, log, checkpoint, slug }, `refused: ${start.message}`)
    return false
  }
  trackBackgroundRun(backgroundRunKey(root, slug), controller, start.outcome)
  const report = notifier(api, checkpoint.invokingSessionID, log)
  ignoreRejection(
    start.outcome
      .then(
        (outcome) =>
          report.report(`Makina factory report for ${target.plan.relPath}:\n\n${outcome}`),
        (error) => report.report(`Makina factory failed: ${errorMessage(error)}`),
      )
      .catch((error) => log(`makina auto-resume report failed: ${errorMessage(error)}`)),
  )
  return true
}

/**
 * Tell the interrupted run's invoking conversation that the host did not
 * resume it, naming the actual cause; delivery failure never escapes auto-resume.
 */
async function noticeResumeNotStarted(
  target: { api: SessionApi; log: Log; checkpoint: ResumableCheckpoint; slug: string },
  cause: string,
): Promise<void> {
  const { api, log, checkpoint, slug } = target
  log(`makina auto-resume for ${slug} ${cause}`)
  await notifier(api, checkpoint.invokingSessionID, log)
    .report(
      `Makina did not auto-resume ${checkpoint.planDir} after a host plugin reload; auto-resume ${cause}. The saved run is preserved; resume it manually with /makina-implement ${checkpoint.planDir}.`,
    )
    .catch((error) => log(`makina auto-resume notice failed: ${errorMessage(error)}`))
}

/** A saved run is resumable only when a host unload, not a user stop, interrupted it. */
async function resumableCheckpoint(
  root: string,
  slug: string,
): Promise<ResumableCheckpoint | undefined> {
  const checkpoint = await loadCheckpoint(root, slug)
  if (
    !checkpoint?.invokingSessionID ||
    checkpoint.phase === "landed" ||
    !checkpoint.stopReason?.includes("plugin unloaded")
  )
    return undefined
  return checkpoint as ResumableCheckpoint
}

/** Rehydrate the approved plan and local factory settings for a saved run. */
async function loadResumeTarget(
  root: string,
  planDir: string,
): Promise<{ plan: Plan; config: FactoryConfig }> {
  const directory = await resolvePlanDir(root, planDir)
  const plan = await loadPlan(directory)
  plan.relPath = planDir
  return { plan, config: parseFactoryConfig(await readFactoryConfigText(root)) }
}

/**
 * One bounded host catalog lookup shared by planning, repair and factory runs:
 * a model is available only when enabled with the exact provider, id and
 * variant. A failed or timed-out catalog request rethrows naming the outage, so
 * callers fail closed without misreporting it as an unavailable model.
 */
function modelLookup(
  context: PluginContext,
): (ref: ModelRef, directory: string, signal?: AbortSignal) => Promise<boolean> {
  return async (ref, directory, signal) => {
    let output: Awaited<ReturnType<PluginContext["model"]["list"]>>
    try {
      output = await boundedTurn(
        (requestSignal) =>
          context.model.list({ location: { directory } }, { signal: requestSignal }),
        MODEL_LOOKUP_TIMEOUT_MS,
        "host model catalog request timed out",
        signal,
      )
    } catch (error) {
      // Caller cancellation keeps its own error; only host outages are relabelled.
      if (signal?.aborted) throw error
      throw new Error(`model catalog lookup failed: ${errorMessage(error)}`, { cause: error })
    }
    return output.data.some(
      (entry) =>
        entry.enabled &&
        entry.providerID === ref.providerID &&
        entry.id === ref.id &&
        (!ref.variant || entry.variants.some((variant) => variant.id === ref.variant)),
    )
  }
}

async function registerServerTools(
  context: PluginContext,
  log: Log,
  repairs: RepairAgents,
  workflows: { api: SessionApi; planning: Planning },
): Promise<void> {
  const { api, planning } = workflows
  await context.tool.transform((editor) => {
    editor.namespace({ name: "makina", description: "Makina plan factory tooling" })
    addValidatePlanTool(editor)
    addPlanningTool(editor, api, planning)
    addConfigTool(editor, context, log)
    addImplementTool(editor, { context, log, api })
    addTaskTool(editor, api)
    addRepairTool(editor, api)
    addRepairFeedbackTool(editor, api, repairs)
  })
}

/** Keep a long tool call observable without changing its result or host authority. */
function withActivity<T>(options: {
  api: SessionApi
  execution: ToolContext
  text: string
  notify: boolean
  work: () => Promise<T>
}): Promise<T> {
  const { api, execution, text, notify, work } = options
  const stop = startActivityHeartbeat(api, execution.sessionID, text, {
    progress: execution.progress,
    notify,
  })
  return work().finally(stop)
}

function addPlanningTool(editor: ToolEditor, api: SessionApi, planning: Planning): void {
  editor.add({
    name: "plan",
    description:
      "Main-chat planning control: discover high-level decomposition, then author the agreed plans on one committed branch through nested, concurrency-limited packet authors and scoped independent architect reviews; bound plan architects alone may request packet authors or checkpoints; never approves or implements. Call it as `return await tools.makina.plan(...)` in Code Mode; an unreturned call yields null, which is not a planning failure.",
    input: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["discover", "author", "packet", "checkpoint"] },
        objective: { type: "string" },
        slug: { type: "string" },
        plans: {
          type: "array",
          items: {
            type: "object",
            properties: {
              slug: { type: "string" },
              objective: { type: "string" },
              dependsOn: { type: "array", items: { type: "string" } },
            },
            required: ["slug", "objective", "dependsOn"],
            additionalProperties: false,
          },
        },
        file: { type: "string" },
        instructions: { type: "string" },
      },
      required: ["action"],
      additionalProperties: false,
    },
    options: { namespace: "makina", permission: "makina_plan" },
    execute: async (input, execution) => {
      const action = (input as { action?: unknown }).action
      const text =
        action === "author"
          ? "Planning authoring is still active; the host is authoring and reviewing the plan batch."
          : "Planning discovery is still active; the host is investigating the repository."
      try {
        return toolResult({
          ok: true,
          result: await withActivity({
            api,
            execution,
            text,
            notify: action === "discover" || action === "author",
            work: () => planning.execute(execution.sessionID, input, execution.signal),
          }),
        })
      } catch (error) {
        return toolResult({ ok: false, error: errorMessage(error) })
      }
    },
  })
}

function addRepairFeedbackTool(editor: ToolEditor, api: SessionApi, repairs: RepairAgents): void {
  editor.add({
    name: "repair_feedback",
    description:
      "Drive this conversation's repair orchestrator and its nested repair architect and independent review architect loop, returning success only after independent targeted-plan validation; cancels all roles on interruption and retains transcripts, without starting implementation.",
    input: { type: "object", properties: {}, additionalProperties: false },
    options: { namespace: "makina", permission: "makina_repair_feedback" },
    execute: async (_input, execution) => {
      try {
        return toolResult({
          ok: true,
          feedback: await withActivity({
            api,
            execution,
            text: "Repair feedback is still active; the host is awaiting independent review.",
            notify: true,
            work: () => repairs.feedback(execution.sessionID, execution.signal),
          }),
        })
      } catch (error) {
        return toolResult({ ok: false, error: errorMessage(error) })
      }
    },
  })
}

function addRepairTool(editor: ToolEditor, api: SessionApi): void {
  editor.add({
    name: "repair",
    description:
      "Recover a failed or stopped plan's stale factory baseline from the current published plan without starting implementation; locks the run, verifies reachable completion and clean owned checkouts, preserves history and a checkpoint backup, and refuses to discard unlanded implementation.",
    input: {
      type: "object",
      properties: { plan: { type: "string", minLength: 1 } },
      required: ["plan"],
      additionalProperties: false,
    },
    options: { namespace: "makina", permission: "makina_repair" },
    execute: async (rawInput, execution) => {
      const input = (rawInput ?? {}) as { plan?: unknown }
      if (typeof input.plan !== "string" || !input.plan.trim()) {
        return toolResult({ ok: false, error: "plan is required" })
      }
      try {
        const plan = input.plan.trim()
        const root = await sessionDirectory(api, execution.sessionID)
        return toolResult({
          ok: true,
          report: await withActivity({
            api,
            execution,
            text: "Plan recovery is still active; the host is checking the saved run.",
            notify: true,
            work: () => recoverFactoryRun(root, plan),
          }),
        })
      } catch (error) {
        return toolResult({ ok: false, error: errorMessage(error) })
      }
    },
  })
}

function addValidatePlanTool(editor: ToolEditor): void {
  editor.add({
    name: "validate_plan",
    description:
      "Validate plan structure (layout, parsed frontmatter, DAGs, architecture, invariants and grain), including older records needing repair, and report static baseline-source gaps in execution witnesses. This does not execute proofs or certify execution readiness or publication: planning/approval and repair independently validate permissions, saved progress and executable feasibility evidence.",
    input: {
      type: "object",
      properties: {
        path: { type: "string", description: "Plan directory, absolute or relative to root" },
        root: { type: "string", description: "Repository root used to resolve a relative path" },
      },
      required: ["path"],
      additionalProperties: false,
    },
    options: { namespace: "makina" },
    execute: validatePlanTool,
  })
}

/** Resolve a draft path and encode validation issues, including filesystem errors, as tool content. */
async function validatePlanTool(rawInput: unknown): Promise<{ content: string }> {
  const input = (rawInput ?? {}) as { path?: unknown; root?: unknown }
  if (typeof input.path !== "string") {
    return toolResult({ ok: false, issues: ["path is required"] })
  }
  const path = resolve(typeof input.root === "string" ? input.root : process.cwd(), input.path)
  try {
    const { plan, issues } = await validatePlan(path)
    if (!plan) return toolResult({ ok: false, issues })
    return toolResult({
      ok: true,
      slug: plan.slug,
      tasks: plan.tasks.length,
      readiness: await staticExecutionReadiness(plan),
    })
  } catch (error) {
    return toolResult({ ok: false, issues: [errorMessage(error)] })
  }
}

/** Cheap pre-pass check: every witness source and fixture must exist at its baseline revision. */
async function staticExecutionReadiness(
  plan: Plan,
): Promise<{ ok: boolean; issues: string[]; scope: "baseline_sources" }> {
  try {
    const checkout = await repositoryRoot(plan.dir)
    const issues = await executionBaselineIssues(checkout, plan, { allowPlanWorkingTree: true })
    return { ok: issues.length === 0, issues, scope: "baseline_sources" }
  } catch (error) {
    return {
      ok: false,
      issues: [`baseline source check unavailable: ${errorMessage(error)}`],
      scope: "baseline_sources",
    }
  }
}

function addConfigTool(editor: ToolEditor, context: PluginContext, log: Log): void {
  editor.add({
    name: "config",
    description:
      "Read or change this repository's makina factory settings (.makina/factory.toml). action=get returns the parsed config (or its validation error); action=set applies only the provided values — base_branch, land_strategy, and concurrency — validates the result fail-closed, and writes the file only when it parses.",
    input: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["get", "set"] },
        root: { type: "string", description: "Repository root (absolute path)" },
        values: {
          type: "object",
          properties: {
            base_branch: { type: "string" },
            land_strategy: { type: "string", enum: ["squash", "merge"] },
            concurrency: { type: "integer", minimum: 1 },
          },
          additionalProperties: false,
        },
      },
      required: ["action", "root"],
      additionalProperties: false,
    },
    options: { namespace: "makina" },
    execute: (input) => configTool(context, log, input),
  })
}

/** Read validated defaults or edit repository settings; writes require an absolute Git checkout path. */
async function configTool(
  context: PluginContext,
  log: Log,
  rawInput: unknown,
): Promise<{ content: string }> {
  const input = (rawInput ?? {}) as {
    action?: unknown
    root?: unknown
    values?: Record<string, unknown>
  }
  const invalid = validateConfigInput(input)
  if (invalid) {
    return toolResult({ ok: false, error: invalid })
  }
  const root = input.root as string
  const action = input.action as "get" | "set"
  const path = join(root, ".makina", "factory.toml")
  const text = await readFactoryConfigText(root)
  if (action === "get") {
    return readConfigTool(text)
  }
  if (!(await isGitRepo(root))) {
    return toolResult({
      ok: false,
      error: `refused: ${root} is not a git repository — the makina factory works inside git repositories only`,
    })
  }
  return writeConfigTool({ log, root, path, text, values: input.values ?? {} })
}

function validateConfigInput(input: {
  action?: unknown
  root?: unknown
  values?: Record<string, unknown>
}): string | undefined {
  if (input.action !== "get" && input.action !== "set") {
    return "action must be 'get' or 'set'"
  }
  if (typeof input.root !== "string") {
    return "root (repository root) is required"
  }
  if (!isAbsolute(input.root)) return "root must be an absolute repository path"
  if (
    input.values !== undefined &&
    (typeof input.values !== "object" || input.values === null || Array.isArray(input.values))
  ) {
    return "values must be an object"
  }
}

function readConfigTool(text: string): { content: string } {
  try {
    return toolResult({ ok: true, exists: text !== "", config: parseFactoryConfig(text) })
  } catch (error) {
    return toolResult({ ok: false, exists: text !== "", error: errorMessage(error) })
  }
}

/** Reject unknown editor keys and untyped or invalid settings before writing TOML; never create a commit. */
async function writeConfigTool(options: {
  log: Log
  root: string
  path: string
  text: string
  values: unknown
}): Promise<{ content: string }> {
  const { log, root, path, text, values } = options
  try {
    const edited = editedConfig(text, values)
    await mkdir(join(root, ".makina"), { recursive: true })
    const output = edited.text.endsWith("\n") ? edited.text : `${edited.text}\n`
    await writeFile(path, output)
    log(`config updated in ${root}`)
    return toolResult({ ok: true, config: edited.config })
  } catch (error) {
    return toolResult({ ok: false, error: errorMessage(error) })
  }
}

function toolResult(value: unknown): { content: string } {
  return { content: JSON.stringify(value) }
}

function addImplementTool(
  editor: ToolEditor,
  dependencies: { context: PluginContext; log: Log; api: SessionApi },
): void {
  editor.add({
    name: "implement",
    description:
      "Execute or resume the requested Makina plan through the host-owned factory: isolated task orchestrators, nested role agents, gates, reviews, and safe landing. Returns after the background run is admitted; the verified final report is delivered to this conversation when the run settles, so a tool or session interruption does not discard landed work or require restarting the run.",
    input: {
      type: "object",
      properties: {
        plan: {
          type: "string",
          minLength: 1,
          description: "Plan directory, slug, or number in this session's repository",
        },
      },
      required: ["plan"],
      additionalProperties: false,
    },
    options: { namespace: "makina", permission: "makina_implement" },
    execute: (input, execution) => implementTool(dependencies, input, execution),
  })
}

function addTaskTool(editor: ToolEditor, api: SessionApi): void {
  editor.add({
    name: "task",
    description:
      "Task/repair-orchestrator control: advance this caller's bound workflow through its next host-authorized developer, architect, gate, reviewer, or landing stage, spawning and awaiting nested role children; failures guide retries and exhausted developer retries transfer actual work to the architect with full history; action=architect requests a task consultation or deadlocked repair takeover; done=true requires a verified terminal outcome; other sessions cannot use it.",
    input: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["advance", "architect"] },
        instructions: {
          type: "string",
          maxLength: TASK_INSTRUCTIONS_LIMIT,
          description: "Focused worker instructions, or a question for the architect",
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
    options: { namespace: "makina", permission: "makina_task" },
    execute: async (input, execution) => ({
      content: JSON.stringify(
        await withActivity({
          api,
          execution,
          text: "Task workflow is still active; the host is running a role stage.",
          notify: false,
          work: () => executeTaskAction(execution.sessionID, input, execution.signal),
        }),
      ),
    }),
  })
}

/** Execute inside the host's model/tool lifecycle, not inside the command's HTTP request. */
async function implementTool(
  dependencies: { context: PluginContext; log: Log; api: SessionApi },
  rawInput: unknown,
  execution: ToolContext,
): Promise<{ content: string }> {
  const { context, log, api } = dependencies
  const input = (rawInput ?? {}) as { plan?: unknown }
  if (typeof input.plan !== "string" || input.plan.trim() === "") {
    return { content: "refused: plan is required" }
  }
  if (execution.signal?.aborted) {
    return {
      content:
        "Makina factory report:\n\nstopped safely before starting: implementation was interrupted",
    }
  }
  try {
    const run = await prepareFactoryRun({
      context,
      api,
      log,
      sessionId: execution.sessionID,
      raw: input.plan.trim(),
      mode: "steer",
    })
    await execution.progress({ status: "running", plan: run.planPath })
    const controller = new AbortController()
    const start = await startFactory({ ...run.dependencies, signal: controller.signal })
    if (start.kind === "refused") {
      return { content: `Makina factory report for ${run.planPath}:\n\n${start.message}` }
    }
    trackBackgroundRun(
      backgroundRunKey(run.dependencies.root, run.dependencies.plan.slug),
      controller,
      start.outcome,
    )
    const deliver = (text: string) => notifier(api, execution.sessionID, log).report(text)
    ignoreRejection(
      start.outcome
        .then(
          (outcome) => deliver(`Makina factory report for ${run.planPath}:\n\n${outcome}`),
          (error) => deliver(`Makina factory failed: ${errorMessage(error)}`),
        )
        .catch((error) => log(`makina background report delivery failed: ${errorMessage(error)}`)),
    )
    return {
      content: `Makina implementation started in the background for ${run.planPath}; progress stays visible in the Makina dashboard, where a safe stop can be requested. The verified final report will arrive in this conversation when the run settles.`,
    }
  } catch (error) {
    const status = error instanceof LockHeldError ? "refused to start" : "failed"
    return { content: `Makina factory ${status}: ${errorMessage(error)}` }
  }
}

async function registerCommands(
  context: PluginContext,
  api: SessionApi,
  log: Log,
  workflows: { repairs: RepairAgents; planning: Planning },
): Promise<void> {
  await context.command.transform((editor) => {
    addInitCommand(editor, context, api, log)
    addImplementCommand(editor, api, log)
    addPlanCommand(editor, { api, log, planning: workflows.planning })
    addApprovalCommand(editor, context, api, log)
    addRepairCommand(editor, api, log, workflows.repairs)
    addStopCommand(editor, api, log)
  })
}

function addInitCommand(
  editor: CommandEditor,
  context: PluginContext,
  api: SessionApi,
  log: Log,
): void {
  editor.add({
    name: "makina-init",
    description:
      "Initialize this folder or a relative/absolute path, commit the scaffold on develop, and move this session there.",
    execute: async (input) => {
      const folder = (input.prompt.text ?? "").trim().replace(initCommandPrefixPattern, "").trim()
      const notify = notifier(api, input.sessionID, log)
      try {
        if (!api.move)
          throw new Error("refused: host cannot move this session to the initialized directory")
        const directory = await sessionLocation(api, input.sessionID)
        const initialized = await initializeMakina(directory, folder)
        await moveInitializedSession(api, context.event, {
          sessionId: input.sessionID,
          directory: initialized.directory,
        })
        await notify.report(
          `${initialized.report} Current session moved to ${initialized.directory}.`,
          input.delivery ?? "steer",
        )
      } catch (error) {
        await notify.report(
          `Makina initialization failed: ${errorMessage(error)}`,
          input.delivery ?? "steer",
        )
      }
    },
  })
}

function addRepairCommand(
  editor: CommandEditor,
  api: SessionApi,
  log: Log,
  repairs: RepairAgents,
): void {
  editor.add({
    name: "makina-repair",
    description:
      "Spawn a repair orchestrator that delegates repairs to an architect and independent read-only validation to another architect, then reports the verified outcome here without starting implementation.",
    execute: (input) => repairCommand(api, log, repairs, input),
  })
}

/** Spawn repair work and hand the invoking conversation feedback coordination without waiting for completion. */
async function repairCommand(
  api: SessionApi,
  log: Log,
  repairs: RepairAgents,
  input: CommandInvocation,
): Promise<void> {
  const mode = input.delivery ?? "steer"
  try {
    const root = await sessionDirectory(api, input.sessionID)
    await repairs.start(root, input)
  } catch (error) {
    await notifier(api, input.sessionID, log).report(
      `Makina repair handoff failed: ${errorMessage(error)}`,
      mode,
    )
  }
}

function addStopCommand(editor: CommandEditor, api: SessionApi, log: Log): void {
  editor.add({
    name: "makina-stop-plan",
    description:
      "Request an immediate stop for a specific Makina implementation run: the host interrupts active role turns and gates and preserves landed work. Pass the plan explicitly; interactive /makina-stop without a plan is the TUI kill switch.",
    execute: (input) => stopCommand(api, log, input),
  })
}

/** Resolve the active plan and write the stop marker observed by the run's kill switch. */
async function stopCommand(api: SessionApi, log: Log, input: CommandInvocation): Promise<void> {
  const mode = input.delivery ?? "steer"
  const notify = notifier(api, input.sessionID, log)
  try {
    const root = await sessionDirectory(api, input.sessionID)
    const raw = (input.prompt.text ?? "").trim().replace(stopPlanCommandPrefixPattern, "").trim()
    if (raw === "") throw new Error("pass a plan: /makina-stop-plan <plan>")
    const slug = basename(await resolvePlanDir(root, raw))
    await requestStop(root, slug)
    await notify.report(
      `Stop requested for ${slug}: the host interrupts active role turns and gates; landed work is preserved.`,
      mode,
    )
  } catch (error) {
    await notify.report(`Makina stop failed: ${errorMessage(error)}`, mode)
  }
}

function addImplementCommand(editor: CommandEditor, api: SessionApi, log: Log): void {
  editor.add({
    name: "makina-implement",
    description:
      "Coordinate a Makina plan in this chat: parallel task orchestrators delegate to nested developer, reviewer, and architect subagents, with role-and-task-ID titles, and report upwards.",
    execute: (input) => implementCommand(api, log, input),
  })
}

/** Record the command in the main conversation and return as soon as its prompt is admitted. */
async function implementCommand(
  api: SessionApi,
  log: Log,
  input: CommandInvocation,
): Promise<void> {
  const mode = input.delivery ?? "steer"
  const raw = (input.prompt.text ?? "").trim().replace(commandPrefixPattern, "").trim()
  const notify = notifier(api, input.sessionID, log)
  if (raw === "") {
    await notify.report(
      "Usage: /makina-implement <plan-dir> — e.g. /makina-implement docs/plans/0001-add-math-module, or /makina-implement 1",
      mode,
    )
    return
  }
  await admitSessionPrompt(api, {
    ...input.prompt,
    sessionID: input.sessionID,
    delivery: mode,
    text: `/makina-implement ${raw}\n\nYou are the main coordinator for this Makina implementation; briefly acknowledge the run, then call makina_implement exactly once with ${JSON.stringify({ plan: raw })}. The host owns scheduling, task orchestrators, nested developer/reviewer/architect roles, gates, commits, and landing; do not perform their work yourself or spawn alternative workers. The tool starts the run in the background and returns after admission; do not wait on it, re-call it, or start alternative work, and keep this conversation available for steering. Progress milestones are informational: do not acknowledge them individually. When the framed final report arrives, relay it without starting further work; a refused or failed outcome is not success, and do not retry automatically.`,
  })
}

/** Bind validated plan/config inputs to the invoking repository and a fail-closed model lookup. */
async function prepareFactoryRun(options: {
  context: PluginContext
  api: SessionApi
  log: Log
  sessionId: string
  raw: string
  mode: CommandMode
}): Promise<{
  planPath: string
  dependencies: Parameters<typeof runFactory>[0]
}> {
  const { context, api, log, sessionId, raw, mode } = options
  const root = await sessionDirectory(api, sessionId)
  const planDir = await resolvePlanDir(root, raw)
  const configText = await readFactoryConfigText(root)
  const config = parseFactoryConfig(configText)
  const plan = await loadPlan(planDir)
  plan.relPath = relative(root, planDir)
  log(
    `run: plan ${plan.relPath} in ${root} (base ${config.baseBranch}, concurrency ${config.concurrency}, ${config.gates.length} gate(s))`,
  )
  return {
    planPath: plan.relPath,
    dependencies: {
      api,
      root,
      plan,
      config,
      invokingSessionID: sessionId,
      delivery: mode,
      log,
      modelExists: modelLookup(context),
    },
  }
}

function addPlanCommand(
  editor: CommandEditor,
  dependencies: { api: SessionApi; log: Log; planning: Planning },
): void {
  editor.add({
    name: "makina-plan",
    description:
      "Make this chat the planning orchestrator: preflight, discover plan boundaries, and delegate branch-based authoring with scoped independent reviews.",
    execute: (input) => authorCommand(dependencies, input),
  })
}

/** Hand authoring to the invoking conversation without publishing or implementing its draft. */
async function authorCommand(
  dependencies: { api: SessionApi; log: Log; planning: Planning },
  input: CommandInvocation,
): Promise<void> {
  const { api, log, planning } = dependencies
  const mode = input.delivery ?? "steer"
  const objective = (input.prompt.text ?? "").trim().replace(authorCommandPrefixPattern, "").trim()
  if (objective === "") {
    await notifier(api, input.sessionID, log).report(
      "Usage: /makina-plan <objective> — e.g. /makina-plan add a retry budget to the HTTP client",
      mode,
    )
    return
  }
  try {
    planning.begin(input.sessionID, input.prompt)
    await startPlanAuthor({
      api,
      root: await sessionDirectory(api, input.sessionID),
      invokingSessionID: input.sessionID,
      objective,
      delivery: mode,
      attachments: input.prompt,
      log,
    })
  } catch (error) {
    log(`plan command failed: ${errorMessage(error)}`)
    await notifier(api, input.sessionID, log).report(
      `Makina plan authoring failed: ${errorMessage(error)}`,
      mode,
    )
  }
}

function addApprovalCommand(
  editor: CommandEditor,
  context: PluginContext,
  api: SessionApi,
  log: Log,
): void {
  editor.add({
    name: "makina-plan-approve",
    description:
      "Approve a reviewed planning branch by squash-merging its entire plan batch into the configured base branch, retaining the planning branch; never starts implementation.",
    execute: (input) => approvalCommand(context, api, log, input),
  })
}

/** Land an explicitly selected reviewed batch; legacy publication requires an explicit prefix. */
async function approvalCommand(
  _context: PluginContext,
  api: SessionApi,
  log: Log,
  input: CommandInvocation,
): Promise<void> {
  const mode = input.delivery ?? "steer"
  const arg = (input.prompt.text ?? "").trim().replace(approveCommandPrefixPattern, "").trim()
  try {
    const root = await sessionDirectory(api, input.sessionID)
    const report = arg.startsWith("legacy/")
      ? await approvePlan({ root, arg: arg.slice("legacy/".length), log })
      : await approvePlanningBranch(root, arg)
    log(`plan approval finished: ${report.split("\n")[0]}`)
    await notifier(api, input.sessionID, log).report(report, mode)
  } catch (error) {
    log(`plan approval failed: ${errorMessage(error)}`)
    await notifier(api, input.sessionID, log).report(
      `Makina plan approval failed: ${errorMessage(error)}`,
      mode,
    )
  }
}

/** Resolve supported host location shapes to a checkout root; missing metadata refuses the command. */
async function sessionDirectory(api: SessionApi, sessionId: string): Promise<string> {
  return repositoryRoot(await sessionLocation(api, sessionId))
}

/** Read the raw session location, including folders that have not been initialized with Git. */
async function sessionLocation(
  api: SessionApi,
  sessionId: string,
  signal?: AbortSignal,
): Promise<string> {
  const info = (await api.get({ sessionID: sessionId }, { signal })) as {
    location?: { directory?: string } | string
    directory?: { directory?: string }
  }
  const directory =
    typeof info.location === "string"
      ? info.location
      : (info.location?.directory ?? info.directory?.directory)
  if (!directory) throw new Error("cannot determine the session's repository directory")
  return directory
}
