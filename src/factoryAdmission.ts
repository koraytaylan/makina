import { attemptRecordDirectory, recordNote, writeAttemptRecord } from "./attemptRecord.ts"
import { asRefusal, errorMessage } from "./errorMessage.ts"
import { resolvedRoleModel } from "./factoryContext.ts"
import type { FactoryDeps } from "./factoryTypes.ts"
import {
  type AdmissionOutcome,
  type AdmissionPrecheck,
  implementationAdmission,
  implementationPrecheck,
} from "./feasibilityAdmission.ts"
import { configuredModelIssue } from "./feasibilityModels.ts"
import { ignoreRejection } from "./noop.ts"
import { INTEGRATION_CHECKOUT_NAME } from "./planFrontmatter.ts"
import { resolveRoleModels } from "./roleModels.ts"
import { parentAbortCause } from "./runControl.ts"
import { isFatalRunFault } from "./selfRepair.ts"
import { roleMilestone } from "./sessionActivity.ts"
import type { Plan } from "./types.ts"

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
}

/** A refusal no plan repair can correct. */
function unrepairable(message: string): AdmissionRefusal {
  return { kind: "refused", message, repairable: false }
}

/** Make the resolved role models and a shared-reviewer blind spot visible before work starts. */
function announceRoleModels(deps: FactoryDeps, roleDeps: FactoryDeps): void {
  let coordinator: string
  if (deps.drivesStages) {
    coordinator = ""
  } else {
    coordinator = `orchestrator ${resolvedRoleModel(roleDeps.config, "orchestrator")}; `
  }
  const developer = resolvedRoleModel(roleDeps.config, "developer")
  const reviewer = resolvedRoleModel(roleDeps.config, "reviewer")
  const architect = resolvedRoleModel(roleDeps.config, "architect")
  const sharedReviewModel = developer === reviewer
  let choice:
    | ""
    | " Developer and reviewer share one model; configure [models].reviewer for a stronger independent review on large plans."
  if (sharedReviewModel) {
    choice =
      " Developer and reviewer share one model; configure [models].reviewer for a stronger independent review on large plans."
  } else {
    choice = ""
  }
  ignoreRejection(
    roleMilestone(
      deps.api,
      deps.invokingSessionID,
      `Models: ${coordinator}developer ${developer}; reviewer ${reviewer}; architect ${architect}.${choice}`,
      { stage: "preflight" },
    ),
  )
}

/**
 * Announce preflight work, then refuse a plan whose plan, saved-baseline or
 * witness readiness check fails. Role models were already resolved by
 * {@link resolveRoleDependencies}; the ignore-rule commit belongs to the later
 * `migrateLocalSettings`.
 */
function preflightRefusal(deps: FactoryDeps): Promise<AdmissionRefusal | undefined> {
  ignoreRejection(
    roleMilestone(
      deps.api,
      deps.invokingSessionID,
      "Makina implementation: validating the plan, saved baseline, and approved execution witnesses before admission; this can take a few minutes.",
      { stage: "preflight" },
    ),
  )
  const { root, plan, config, log, signal } = deps
  // A failed proof or plan record is the plan's defect; a fatal host fault is not.
  return admissionRefusalOf(
    () =>
      implementationAdmission(root, plan, config, {
        log,
        signal,
        modelGrammar: deps.api.modelGrammar,
      }),
    (error) => !isFatalRunFault(error),
  )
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
 * Order admission from cheapest to most expensive: the reserved task id and the
 * structural repository/plan checks, then every role model, then the witness
 * preflight under the stop monitor's signal. A structural refusal or "nothing
 * to run" therefore never reads the invoking session, and an unrunnable model
 * configuration refuses before the multi-minute preflight spends any work. The
 * preflight reruns the structural checks inside the shared admission proof. A
 * stop observed during or right after preflight refuses admission and names its
 * cause, even when an interrupted witness would otherwise report an unrelated
 * failure.
 * @throws {Error} When the main chat has no selected model or an inherited model is unavailable.
 */
async function admissionDecision(
  deps: FactoryDeps,
  signal: AbortSignal,
): Promise<RoleModelResolution> {
  const reserved = reservedTaskIdRefusal(deps.plan)
  if (reserved !== undefined) {
    return { kind: "refused", message: reserved, repairable: true }
  }
  const structural = await structuralRefusal(deps)
  if (structural !== undefined) {
    return structural
  }
  const resolution = await resolveRoleDependencies(deps)
  if (resolution.kind === "refused") {
    return resolution
  }
  const refusal = await preflightRefusal({ ...deps, signal })
  if (signal.aborted) {
    return unrepairable(`stopped safely before admission: ${parentAbortCause(signal.reason)}`)
  }
  return refusal ?? resolution
}

/** The cheap structural admission refusal or "nothing to run" outcome; a failed read refuses too. */
function structuralRefusal(deps: FactoryDeps): Promise<AdmissionRefusal | undefined> {
  return admissionRefusalOf(
    () => implementationPrecheck(deps.root, deps.plan, deps.config),
    () => false,
  )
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

/** Roles every run pins; a host that drives its own stages has no others. */
const WORKER_ROLES = ["developer", "reviewer", "architect"] as const

/** Roles whose unset model inherits the main-chat selection, in refusal-precedence order. */
const INHERITING_ROLES = ["orchestrator", ...WORKER_ROLES] as const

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
    modelExists: (model) => available(model),
    drivesStages: deps.drivesStages,
  })
  if (refusal) {
    return unrepairable(refusal)
  }
  let roles: typeof INHERITING_ROLES | typeof WORKER_ROLES
  if (deps.drivesStages) {
    roles = WORKER_ROLES
  } else {
    roles = INHERITING_ROLES
  }
  const models = await resolveRoleModels({
    api: deps.api,
    sessionId: deps.invokingSessionID,
    roles,
    overrides: configured,
    available,
  })
  return {
    kind: "admitted",
    roleDeps: {
      ...deps,
      config: {
        ...deps.config,
        models: { ...configured, ...models },
      },
    },
  }
}

export type { AdmissionRefusal }
export {
  admissionDecision,
  announceRoleModels,
  INTERRUPTED_BEFORE_START,
  recordedAdmissionRefusal,
  unrepairable,
}
