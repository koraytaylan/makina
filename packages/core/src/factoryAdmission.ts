import { attemptRecordDirectory, recordNote, writeAttemptRecord } from "./attemptRecord.ts"
import { countOf } from "./countText.ts"
import { indexNodes, resolveNodes } from "./dashboardWaveGraph.ts"
import { inFlightRefusal } from "./deliveryInFlight.ts"
import { asRefusal, errorMessage } from "./errorMessage.ts"
import { clearRunActivity, publishProgress } from "./factoryActivity.ts"
import { resolvedRoleModel } from "./factoryContext.ts"
import { gateMilestones, preflightGateReporter } from "./factoryReporters.ts"
import { settled } from "./factoryRoleSessions.ts"
import type { FactoryDeps } from "./factoryTypes.ts"
import {
  type AdmissionOutcome,
  type AdmissionPrecheck,
  implementationAdmission,
  implementationPrecheck,
} from "./feasibilityAdmission.ts"
import { configuredModelIssue } from "./feasibilityModels.ts"
import {
  finalSweepChecks,
  landingChecks,
  pendingTasks,
  sweepChecks,
  taskChecks,
} from "./planChecks.ts"
import { INTEGRATION_CHECKOUT_NAME } from "./planFrontmatter.ts"
import { resolveRoleModels } from "./roleModels.ts"
import { parentAbortCause } from "./runControl.ts"
import { isFatalRunFault } from "./selfRepair.ts"
import { roleMilestone } from "./sessionActivity.ts"
import type { Plan } from "./types.ts"
import { verificationScope } from "./verificationScope.ts"

/** Refusal for a run whose caller was interrupted before the run was admitted. */
const INTERRUPTED_BEFORE_START = "stopped safely before starting: implementation was interrupted"

/**
 * A run refused before admission; `repairable` when the refusal names a defect
 * of the plan that the repair workflow may correct (see {@link AdmissionOutcome}).
 */
interface AdmissionRefusal {
  kind: "refused"
  message: string
  repairable: boolean
  /** The watch can retry when the competing start, run or review clears. */
  busy?: true
}

/** A refusal no plan repair can correct. */
function unrepairable(message: string): AdmissionRefusal {
  return { kind: "refused", message, repairable: false }
}

function busyRefusal(message: string): AdmissionRefusal {
  return { ...unrepairable(message), busy: true }
}

/** Count approved checks for one pass, before retries, skips and proof reuse. */
function planTotals({ plan, config }: FactoryDeps): string {
  const tasks = plan.tasks.filter((task) => !task.gated)
  const waves = resolveNodes(indexNodes(plan.tasks))
  const sweeps = tasks.map((task) => sweepChecks(taskChecks(task, config)))
  const checks = sweeps.flatMap((sweep) => sweep.gates)
  const { gates, repeats } = finalSweepChecks(plan, config)
  const shared = repeats.length + sweeps.flatMap((sweep) => sweep.repeats).length
  const all = [...checks, ...gates]
  const whole = all.filter((gate) => gate.inputs === undefined).length
  const fixes = all.filter((gate) => gate.fix).length
  let early = 0
  let extra = 0
  if (config.planGateSeconds > 0) {
    early = landingChecks(plan, config).gates.length
    if (early > 0) {
      extra = Math.max(0, pendingTasks(plan).length - 1)
    }
  }
  const commands = new Map<string, number>()
  for (const sweep of sweeps) {
    for (const command of new Set(sweep.gates.map((gate) => gate.command))) {
      commands.set(command, (commands.get(command) ?? 0) + 1)
    }
  }
  const repeated = Math.max(0, ...commands.values())
  let note = ""
  if (repeated > 1) {
    note = ` One check appears in ${repeated} tasks.`
  }
  const { label: scope } = verificationScope(gates)
  return `Verification scope: ${scope}. Plan totals (tasks ${tasks.length}, dependency waves ${waves}, task checks ${checks.length}, integration checks ${gates.length}, whole-checkout inputs ${whole}, duplicate checks grouped ${shared}, automatic fixes ${fixes}).${note} Limits (task concurrency ${config.concurrency}, gate slots ${config.gateSlots}, intermediate sweeps up to ${extra} with ${countOf(early, "check")} each, in-place corrections ${config.gateCorrections} per implementation session and ${config.gateCorrections} across plan gates).`
}

/** Make the resolved role models and a shared-reviewer blind spot visible before work starts. */
async function announceRoleModels(deps: FactoryDeps): Promise<void> {
  const developer = resolvedRoleModel(deps.config, "developer")
  const reviewer = resolvedRoleModel(deps.config, "reviewer")
  const architect = resolvedRoleModel(deps.config, "architect")
  let choice = ""
  if (developer === reviewer) {
    choice =
      " Developer and reviewer share one model; configure [models].reviewer for a stronger independent review on large plans."
  }
  await roleMilestone(
    deps.api,
    { id: deps.invokingSessionID, signal: deps.signal },
    `Models: developer ${developer}; reviewer ${reviewer}; architect ${architect}.${choice} ${planTotals(deps)}`,
    { stage: "preflight" },
  )
}

/**
 * Announce preflight work, then refuse a plan whose plan, saved-baseline or
 * witness readiness check fails. Role models were already resolved by
 * {@link resolveRoleDependencies}; the ignore-rule commit belongs to the later
 * `migrateLocalSettings`.
 */
async function preflightRefusal(deps: FactoryDeps): Promise<AdmissionRefusal | undefined> {
  await using notices = gateMilestones(deps.api, deps.invokingSessionID, deps.signal)
  notices.post(
    "Makina implementation: validating the plan, saved baseline, and approved execution witnesses before admission; this can take a few minutes.",
    { stage: "preflight" },
  )
  const { root, plan, config, log, signal } = deps
  const started = Date.now()
  await publishProgress(deps, {
    stage: "preflight",
    label: "validating the plan and witnesses",
    completed: 0,
    total: 0,
    startedAt: started,
  })
  try {
    // A failed proof or plan record is the plan's defect; a fatal host fault is not.
    return await admissionRefusalOf(
      () =>
        implementationAdmission(root, plan, config, {
          log,
          signal,
          modelGrammar: deps.api.modelGrammar,
          onProgress: preflightGateReporter(deps, started, notices.post),
        }),
      (error) => !isFatalRunFault(error),
    )
  } finally {
    await clearRunActivity(deps)
  }
}

/**
 * The refusal or "nothing to run" outcome `work` returns, or a refusal naming
 * the error it throws, repairable as `thrownRepairable` judges that error.
 */
async function admissionRefusalOf(
  work: () => Promise<AdmissionOutcome | AdmissionPrecheck>,
  thrownRepairable: (error: unknown) => boolean,
): Promise<AdmissionRefusal | undefined> {
  try {
    const outcome = await work()
    if (outcome.kind === "refused") {
      return { kind: "refused", message: outcome.reason, repairable: outcome.repairable }
    }
    if (outcome.kind === "nothing") {
      return unrepairable(outcome.reason)
    }
    return undefined
  } catch (error) {
    return {
      kind: "refused",
      message: asRefusal(errorMessage(error)),
      repairable: thrownRepairable(error),
    }
  }
}

/**
 * Check the reserved task id, the repository and competing deliveries before reading any model.
 * Check models before the more expensive witness preflight, which repeats the structural checks.
 * The stop monitor bounds host requests and preflight throughout admission.
 * @throws {Error} When the main chat has no selected model or an inherited model is unavailable.
 */
async function admissionDecision(deps: FactoryDeps): Promise<RoleModelResolution> {
  const reserved = reservedTaskIdRefusal(deps.plan)
  if (reserved !== undefined) {
    return { kind: "refused", message: reserved, repairable: true }
  }
  await roleMilestone(
    deps.api,
    { id: deps.invokingSessionID, signal: deps.signal },
    `Makina implementation: checking plan ${deps.plan.slug} and the repository state before admission.`,
    { stage: "admission" },
  )
  deps.signal?.throwIfAborted()
  const structural = await admissionRefusalOf(
    () => implementationPrecheck(deps.root, deps.plan, deps.config),
    () => false,
  )
  if (structural !== undefined) {
    return structural
  }
  const inFlight = await inFlightRefusal(deps.root, deps.plan.slug, deps.config)
  if (inFlight !== undefined) {
    return busyRefusal(inFlight)
  }
  await roleMilestone(
    deps.api,
    { id: deps.invokingSessionID, signal: deps.signal },
    "Makina implementation: resolving the role models the run uses.",
    { stage: "admission" },
  )
  const resolution = await resolveRoleDependencies(deps)
  if (resolution.kind === "refused") {
    return resolution
  }
  deps.signal?.throwIfAborted()
  return (await preflightRefusal(deps)) ?? resolution
}

/**
 * Refuse a plan whose task id names the integration checkout: task checkouts
 * live at `wt/<task id>` beside `wt/plan`, so such a task would resume in the
 * integration checkout and commit straight onto the plan branch.
 */
function reservedTaskIdRefusal(plan: Plan): string | undefined {
  const task = plan.tasks.find((candidate) => candidate.id === INTEGRATION_CHECKOUT_NAME)
  if (!task) {
    return
  }
  return `refused: task ${task.file} uses the reserved id "${INTEGRATION_CHECKOUT_NAME}", which names the run's integration checkout; rename the task id before implementation`
}

/**
 * An admission refusal, recorded under the plan so its reason outlives the chat
 * session that reported it; a failed record write is appended to the refusal.
 */
async function recordedAdmissionRefusal(deps: FactoryDeps, message: string): Promise<string> {
  const note = await recordNote(() =>
    writeAttemptRecord(attemptRecordDirectory(deps.root, deps.plan.slug, "admissions"), {
      phase: "refused",
      reason: message,
    }),
  )
  return `${message}${note}`
}

/** Pinned role dependencies, or the refusal of a configured model the catalog lacks. */
type RoleModelResolution = AdmissionRefusal | { kind: "admitted"; roleDeps: FactoryDeps }

/** Roles every run pins; an unset one inherits the main-chat selection, in refusal-precedence order. */
const WORKER_ROLES = ["developer", "reviewer", "architect"] as const

/**
 * Catalog availability for model references, looking each distinct reference
 * up at most once; without a host lookup every reference counts as available.
 */
function catalogLookup(deps: FactoryDeps): (model: string) => Promise<boolean> {
  const lookup = deps.modelExists
  const results = new Map<string, Promise<boolean>>()
  return (model) => {
    if (!lookup) {
      return Promise.resolve(true)
    }
    let result = results.get(model)
    if (!result) {
      result = lookup(model, deps.root, deps.signal)
      results.set(model, result)
    }
    return result
  }
}

/**
 * Resolve all role models once, before any preflight work; unset roles inherit
 * a deliberate parent selection, never its work. A configured override missing
 * from the catalog is a returned refusal naming the factory.toml entry, checked
 * by {@link configuredModelIssue} in role order; every distinct reference is
 * looked up once.
 * @throws {Error} When an unset role must inherit but the main chat has no
 *   selected model, or that inherited model is unavailable.
 */
async function resolveRoleDependencies(deps: FactoryDeps): Promise<RoleModelResolution> {
  const configured = deps.config.models
  const available = catalogLookup(deps)
  const refusal = await configuredModelIssue(deps.root, deps.config, {
    grammar: deps.api.modelGrammar,
    modelExists: available,
    signal: deps.signal,
  })
  if (refusal) {
    return unrepairable(refusal)
  }
  const models = await resolveRoleModels({
    api: deps.api,
    sessionId: deps.invokingSessionID,
    signal: deps.signal,
    roles: WORKER_ROLES,
    overrides: configured,
    available,
  })
  return {
    kind: "admitted",
    roleDeps: {
      ...deps,
      config: { ...deps.config, models: { ...configured, ...models } },
    },
  }
}

/** Prefer the observed stop cause over an interrupted host request or preflight refusal. */
async function monitoredAdmission(
  work: Promise<RoleModelResolution>,
  signal: AbortSignal,
): Promise<RoleModelResolution> {
  const decision = await settled(work)
  if (signal.aborted) {
    return unrepairable(`stopped safely before admission: ${parentAbortCause(signal.reason)}`)
  }
  if ("error" in decision) {
    throw decision.error
  }
  // The admitted run owns a stop during the announcement and saves its resume marker on unload.
  if (decision.value.kind === "admitted") {
    await announceRoleModels(decision.value.roleDeps)
  }
  return decision.value
}

export type { AdmissionRefusal, RoleModelResolution }
export {
  admissionDecision,
  busyRefusal,
  INTERRUPTED_BEFORE_START,
  monitoredAdmission,
  recordedAdmissionRefusal,
  resolveRoleDependencies,
  unrepairable,
}
