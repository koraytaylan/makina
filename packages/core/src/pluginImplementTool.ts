/** The `implement` tool: admitting a background run and framing its start for the invoking conversation. */
import { autoModeField } from "./backgroundRun.ts"
import { LockHeldError, selfRepairIsLive } from "./checkpointLock.ts"
import { PRODUCT_NAME, STOP_PLAN_COMMAND_TEXT, SUMMARY_COMMAND_NAME } from "./commandText.ts"
import { answerDeliveredPlan } from "./deliveryStart.ts"
import { asRefusal, errorMessage, isRefusal, refusalReason, shownCause } from "./errorMessage.ts"
import { INVOKING_SESSION_ID_KEY } from "./externalKeys.ts"
import { INTERRUPTED_BEFORE_START } from "./factoryAdmission.ts"
import type { RunLocks } from "./lockOwner.ts"
import { MAKINA_PERMISSIONS } from "./permissions.ts"
import {
  admitBackgroundRun,
  type RunTargetIdentity,
  runDependencies,
  SETTLED_WITHOUT_RUN,
  selectionChangeStart,
} from "./pluginAdmission.ts"
import { repairRefusedAdmission } from "./pluginAdmissionRepair.ts"
import type {
  CancelCause,
  ImplementDependencies,
  MakinaTool,
  MakinaToolResult,
  RunDependencies,
  RunEnding,
  RunSupervision,
  StartMode,
  ToolExecution,
} from "./pluginContract.ts"
import { deliverRunReport } from "./pluginRunReport.ts"
import { sessionCheckoutRoot } from "./sessions.ts"
import { keepStartRefusal } from "./startRefusal.ts"
import type { ToolCalling } from "./types.ts"

/** Implementation tool answer when this plugin instance is unloading and admits no run. */
const UNLOADING_REFUSAL = "Makina factory refused to start: plugin is unloading"

function implementToolDefinition(dependencies: ImplementDependencies): MakinaTool {
  return {
    name: "implement",
    description:
      "Execute or resume the requested Makina plan through the host-owned factory: host-driven task stages, isolated role agents, gates, reviews, and safe landing. Returns after the background run is admitted; the verified final report is delivered to this conversation when the run settles, so a tool or session interruption does not discard landed work or require restarting the run.",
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
    permission: MAKINA_PERMISSIONS.implement,
    execute: (input, execution) => implementTool(dependencies, input, execution),
  }
}

/**
 * Report for an interruption before the plan path is resolved, so it cannot
 * name the plan.
 */
const UNFRAMED_INTERRUPTION = `Makina factory report:\n\n${INTERRUPTED_BEFORE_START}`

/**
 * Execute inside the host's model/tool lifecycle, not inside the command's HTTP
 * request. A tool-call interruption before admission refuses and cancels the
 * pending preflight; after admission the run continues in the background and
 * reports to this conversation, and only the plan's kill-switch marker
 * (dashboard, /makina-stop, /makina-stop-plan) or a plugin unload aborts it.
 */
async function implementTool(
  dependencies: ImplementDependencies,
  rawInput: unknown,
  execution: ToolExecution,
  expected?: RunTargetIdentity,
): Promise<MakinaToolResult> {
  const { log, api, lifetime } = dependencies
  const input = (rawInput ?? {}) as { plan?: unknown }
  if (typeof input.plan !== "string" || input.plan.trim() === "") {
    return { content: "Makina factory refused to start: plan is required", failed: true }
  }
  // The plan path is not resolved yet, so this early interruption cannot name it.
  if (execution.signal.aborted) {
    return { content: UNFRAMED_INTERRUPTION }
  }
  if (lifetime.signal.aborted) {
    return { content: UNLOADING_REFUSAL, failed: true }
  }
  let checkout: string | undefined
  try {
    // The tool signal abandons the bounded host session lookup at once.
    const root = await sessionCheckoutRoot(api, execution.sessionID, execution.signal)
    checkout = root
    const deps = await runDependencies(
      {
        api,
        log,
        root,
        [INVOKING_SESSION_ID_KEY]: execution.sessionID,
        toolCalling: dependencies.toolCalling,
        onTaskStage: dependencies.onTaskStage,
      },
      input.plan.trim(),
      undefined,
      expected,
    )
    const { result } = await startImplementationRun(dependencies, deps, execution)
    return result
  } catch (error) {
    // A cancelled session lookup throws; it is an interruption, not a failed start.
    if (execution.signal.aborted) {
      return { content: UNFRAMED_INTERRUPTION }
    }
    const failed = failedStart(error)
    // A held lock is another owner's work, which the view already shows.
    if (checkout !== undefined && !(error instanceof LockHeldError)) {
      await keepStartRefusal({ root: checkout, log }, input.plan.trim(), failed.content)
    }
    return failed
  }
}

/**
 * One run's start: the answer the caller reads at once, and the settlement that follows
 * the run. The settlement resolves with how the run ended, once its report was
 * delivered to the invoking conversation.
 */
interface ImplementationStart {
  readonly runLocks?: RunLocks
  /** A title edit removed the chosen plan from the mode's selection before admission. */
  readonly selectionChanged?: true
  /** A competing owner prevented admission, so neither mode spends its attempt. */
  readonly waitReason?: string
  /** Cancellation before admission leaves the plan eligible for another start. */
  readonly cancelled?: CancelCause
  /** The unframed reason a delivery lookup failed before admission, for the watch's retry. */
  readonly lookFailed?: string
  readonly retryAt?: number
  readonly result: MakinaToolResult
  readonly settled: Promise<RunEnding>
}

/**
 * Start one run for a plan already loaded and checked, and report its settlement. A start
 * that is refused or cancelled admits no run of its own, so its settlement is the one that
 * never landed; a refusal an automatic repair takes over settles with that repair's ending,
 * which waits through the repaired run. `mode.auto` marks a run auto mode starts,
 * so that a plugin reload's resume marker carries auto mode on; `mode.withoutRound` asks a
 * delivered plan's start for the look at its request alone, which starts no feedback round, and
 * `mode.byMode` leaves a delivered plan whose request's close was seen for a person.
 * A start makina refused, other than for another owner's work, stays on the view with its cause.
 */
async function startImplementationRun(
  dependencies: ImplementDependencies,
  loaded: RunDependencies,
  execution: ToolExecution,
  mode: StartMode = {},
): Promise<ImplementationStart> {
  const start = await admitImplementationRun(dependencies, loaded, execution, mode)
  const { result, waitReason, cancelled } = start
  if (result.failed && waitReason === undefined && cancelled === undefined) {
    const site = { root: loaded.root, log: dependencies.log }
    await keepStartRefusal(site, loaded.plan.slug, result.content)
  }
  return start
}

/** {@link startImplementationRun} before a refusal of it is kept on the view. */
async function admitImplementationRun(
  dependencies: ImplementDependencies,
  loaded: RunDependencies,
  execution: ToolExecution,
  mode: StartMode = {},
): Promise<ImplementationStart> {
  const { auto } = mode
  const deps = { ...loaded, unattended: mode.byMode ?? loaded.unattended }
  const { lifetime, modelExists } = dependencies
  const planPath = deps.plan.relPath
  const framed = (text: string) => frameReport(planPath, text)
  if (execution.signal.aborted) {
    return cancelledStart({ cause: "interrupted" }, framed)
  }
  // A delivered plan is not implemented again: its request is looked at, with no admission or role,
  // and only changes a trusted reviewer asked for go on to a run: the feedback round.
  const answered = await answerDeliveredPlan({ ...deps, signal: execution.signal }, mode)
  if (answered !== undefined) {
    return {
      result: framed(answered.report),
      settled: SETTLED_WITHOUT_RUN,
      lookFailed: answered.lookFailed,
      retryAt: answered.retryAt,
    }
  }
  // An automatic repair resumes the run itself; a second start would race it.
  let message: string | undefined
  try {
    if (await selfRepairIsLive(deps.root, deps.plan.slug, { requireOwner: true })) {
      message = `${PRODUCT_NAME} is repairing ${planPath} automatically and starts it itself; stop the repair with /${STOP_PLAN_COMMAND_TEXT.name} ${planPath} to take over`
    }
  } catch (error) {
    message = `cannot verify the automatic repair lock for ${planPath}: ${shownCause(error)}`
  }
  if (message !== undefined) {
    return {
      waitReason: message,
      result: failedStart(new Error(asRefusal(message))),
      settled: SETTLED_WITHOUT_RUN,
    }
  }
  await execution.progress?.({ status: "running", plan: planPath })
  if (mode.byMode) {
    const changed = await selectionChangeStart(deps.root, deps.plan.slug, deps.config.planFilter)
    if (changed !== undefined) {
      return changed
    }
  }
  const admission = await admitBackgroundRun({
    lifetime,
    modelExists,
    dependencies: deps,
    caller: execution.signal,
    checkCallerStop: execution.checkCallerStop,
    auto,
  })
  return startAdmittedRun(admission, deps, { ...dependencies, ...autoModeField(auto) }, framed)
}

/**
 * The implement tool's result for a settled admission: a refusal, cancellation or failure is
 * its own result, and an admitted run is delivered to this conversation in the background.
 */
function startAdmittedRun(
  admission: Awaited<ReturnType<typeof admitBackgroundRun>>,
  deps: RunDependencies,
  dependencies: ImplementDependencies & Pick<RunSupervision, "auto">,
  framed: (text: string) => MakinaToolResult,
): ImplementationStart | Promise<ImplementationStart> {
  const planPath = deps.plan.relPath
  switch (admission.kind) {
    case "failed":
      if (admission.error instanceof LockHeldError) {
        return {
          result: failedStart(admission.error),
          waitReason: refusalReason(admission.error.message),
          settled: SETTLED_WITHOUT_RUN,
        }
      }
      return { result: failedStart(admission.error), settled: SETTLED_WITHOUT_RUN }
    case "refused":
      if (admission.repairable) {
        return {
          result: repairingStart(planPath, admission.message),
          settled: repairRefusedAdmission(deps, admission.message, dependencies, undefined),
        }
      }
      return {
        result: refusedStart(admission.message, framed),
        ...(admission.busy && { waitReason: refusalReason(admission.message) }),
        settled: SETTLED_WITHOUT_RUN,
      }
    case "cancelled":
      return cancelledStart(admission, framed)
    default:
      break
  }
  return {
    result: { content: startedRunText(planPath, dependencies.toolCalling), started: true },
    settled: deliverRunReport(deps, admission.outcome, dependencies, 0),
  }
}

/** Frames a result under the plan's report heading. */
function frameReport(planPath: string, text: string): MakinaToolResult {
  return { content: `Makina factory report for ${planPath}:\n\n${text}` }
}

/** Reports to the conversation that a repairable admission refusal is handed to the automatic repair. */
function repairingStart(planPath: string, message: string): MakinaToolResult {
  return {
    content: `Makina could not start ${planPath} yet: ${refusalReason(message)}. Makina is repairing the plan automatically and starts the run once an independent review accepts the repair; repair progress and the verified final report will arrive in this conversation, and /${STOP_PLAN_COMMAND_TEXT.name} ${planPath} stops the repair.`,
  }
}

/**
 * A pre-admission outcome the factory returned rather than threw. A structural
 * refusal reads exactly like a thrown one, so the same kind of refusal never
 * reaches the invoking chat in two shapes; any other outcome (a safe stop before
 * admission) keeps the plan's report frame.
 */
function refusedStart(
  message: string,
  framed: (text: string) => MakinaToolResult,
): MakinaToolResult {
  if (isRefusal(message)) {
    return failedStart(new Error(message))
  }
  return framed(message)
}

/**
 * Report a cancelled admission. A cancellation before admission never started
 * the run: an unload refuses it and a caller interruption names the stop. A
 * run the factory admitted just as either cancellation landed already observes
 * its aborted signal and stops before any task work, so its own report (lock
 * released, actual stop cause named) is awaited and returned rather than
 * claiming it never started; after an unload the reloaded plugin resumes it
 * only when that stop left a resumable checkpoint.
 */
async function cancelledStart(
  admission: { cause: CancelCause; outcome?: Promise<string> },
  framed: (text: string) => MakinaToolResult,
): Promise<ImplementationStart> {
  if (!admission.outcome) {
    let result = framed(INTERRUPTED_BEFORE_START)
    if (admission.cause === "unload") {
      result = { content: UNLOADING_REFUSAL, failed: true }
    }
    return { cancelled: admission.cause, result, settled: SETTLED_WITHOUT_RUN }
  }
  try {
    return { result: framed(await admission.outcome), settled: SETTLED_WITHOUT_RUN }
  } catch (error) {
    return { result: failedStart(error), settled: SETTLED_WITHOUT_RUN }
  }
}

/**
 * Label a start that threw: a held lock or a host `refused:` error (such as an
 * unavailable role model) never started, so it reads "refused to start" without
 * a duplicated prefix; anything else is a failure.
 */
function failedStart(error: unknown): MakinaToolResult {
  const message = errorMessage(error)
  if (error instanceof LockHeldError || isRefusal(message)) {
    return {
      content: `Makina factory refused to start: ${refusalReason(message)}`,
      failed: true,
    }
  }
  return { content: `Makina factory failed: ${message}`, failed: true }
}

/**
 * The notice of a run admitted to the background. It names where progress shows and how the run
 * stops at once there: the dashboard pane, or on the direct host the pane of an interactive session
 * and the /makina text summary, with /makina-stop-plan.
 */
function startedRunText(planPath: string, toolCalling: ToolCalling): string {
  let progress =
    "progress stays visible in the Makina dashboard, where the run can be stopped immediately"
  if (toolCalling === "direct") {
    progress = `progress stays visible in the Makina dashboard pane of an interactive session and in the /${SUMMARY_COMMAND_NAME} text summary, where /${STOP_PLAN_COMMAND_TEXT.name} ${planPath} stops the run immediately`
  }
  return `Makina implementation started in the background for ${planPath}; ${progress}. The verified final report will arrive in this conversation when the run settles.`
}

export type { ImplementationStart }
export {
  implementTool,
  implementToolDefinition,
  startedRunText,
  startImplementationRun,
  UNLOADING_REFUSAL,
}
