/** Repair admission: settle a run's settings, pinned model and host-owned scope. */
import { runIsStoppable } from "./checkpointLock.ts"
import { STOP_PLAN_COMMAND_TEXT } from "./commandText.ts"
import { loadFactoryConfig } from "./config.ts"
import { draftRepairScope } from "./draftRepair.ts"
import { asRefusal } from "./errorMessage.ts"
import { excerpt, MAX_ROLE_SUMMARY_CHARACTERS } from "./excerpt.ts"
import { INVOKING_SESSION_ID_KEY } from "./externalKeys.ts"
import type { TaskCardEvent } from "./factoryTypes.ts"
import type { ReadinessModelLookup } from "./feasibilityModels.ts"
import { refuseUnsettledCheckouts } from "./leftCheckouts.ts"
import { noop } from "./noop.ts"
import { commandArgument, repairCommandPrefixPattern } from "./patterns.ts"
import { holdPlanningBatch } from "./planningHold.ts"
import { repairAdmissionReport } from "./repairCard.ts"
import { nameRepairSubjects } from "./repairOperation.ts"
import { refusedRepairWithRecord } from "./repairRecord.ts"
import { checkoutOf, type RepairRun } from "./repairRun.ts"
import { holdRepairPlans } from "./repairStopHold.ts"
import {
  publishedRepairTargets,
  refuseTargetsInReview,
  repairRequiredTargets,
  repairSelector,
} from "./repairTargets.ts"
import { repairToolchains } from "./repairToolchains.ts"
import { resolveRoleModels } from "./roleModels.ts"
import { forEachSequentially } from "./sequential.ts"
import type { SessionApi } from "./sessions.ts"

/** The one role a repair pins a model for; review passes run on the architect model too. */
const ROLES = ["architect"] as const

/**
 * Settle `run`'s settings, model and scope; the host then drives the repair's stages itself. A
 * repair a person started first settles what each target plan's saved run left in its checkouts
 * ({@link refuseUnsettledCheckouts}) and holds the targets (`run.hold`, {@link holdRepairPlans}) so a
 * stop can reach it; one the host scopes (`run.scope`, the automatic repair of a failed run) was
 * settled and is held by its supervisor before it started. The owner releases the hold when it ends.
 * @returns The resolved scope named in the command acknowledgement.
 * @throws {Error} When the scope is refused (recorded durably), or the run was cancelled.
 */
async function admitRepairRun(
  deps: {
    readonly api: SessionApi
    readonly modelExists: ReadinessModelLookup
    readonly onTaskStage?: (event: TaskCardEvent) => void
  },
  parentId: string,
  run: RepairRun,
): Promise<string> {
  const report = repairAdmissionReport(deps, parentId, run)
  await report("is loading the factory settings")
  const config = await loadFactoryConfig(run.root)
  await report("is checking the architect model")
  // Review passes run on the architect model; the factory reviewer override does not apply.
  const models = await resolveRoleModels({
    api: deps.api,
    sessionId: parentId,
    roles: ROLES,
    overrides: config.models,
    available: (model) => deps.modelExists(model, run.root, run.cancellation.signal),
  })
  run.config = config
  run.models = models
  const instructions = commandArgument(run.prompt.text, repairCommandPrefixPattern)
  let scope: string
  try {
    if (run.scope) {
      await report("is reading the plans it repairs")
      run.targets = await publishedRepairTargets(run.root, run.scope)
      nameRepairSubjects(run)
    } else {
      await report("is resolving the repair's scope from its request")
      const selector = repairSelector(instructions)
      const draft = await draftRepairScope(run.root, selector)
      run.draft = draft?.record
      run.targets = draft?.targets ?? (await repairRequiredTargets(run.root, instructions))
    }
    if (run.draft === undefined) {
      await refuseTargetsInReview(run.root, run.targets)
      if (run.scope === undefined) {
        await refuseLiveRuns(run.root, run.targets)
        run.hold = await holdRepairPlans(run.root, run.targets, (reason) =>
          run.whenStopped?.(reason),
        )
        nameRepairSubjects(run)
        await report("is settling what the plans' saved runs left")
        await refuseUnsettledCheckouts(
          { api: deps.api, [INVOKING_SESSION_ID_KEY]: parentId, log: noop, root: run.root },
          run.targets,
        )
      }
    } else {
      await holdDraft(run, instructions)
      nameRepairSubjects(run)
    }
    scope = run.targets.join(", ") || "published plans (no unfinished run)"
    if (run.draft) {
      scope = `${run.draft.branch} (${scope})`
    }
    if (scope.length > MAX_ROLE_SUMMARY_CHARACTERS) {
      scope = `${run.targets.length} plans: ${excerpt(scope, MAX_ROLE_SUMMARY_CHARACTERS)}`
    }
    await report(`is reading the toolchains for ${scope}`)
    run.toolchains = await repairToolchains(checkoutOf(run), run.targets)
  } catch (error) {
    throw await refusedRepairWithRecord(run.root, { request: run.prompt.text }, error)
  }
  run.cancellation.signal.throwIfAborted()
  return scope
}

/**
 * Hold the planning batch `run` repairs, so no other repair or approval works on it, and read it
 * again under the hold: it may have been approved since its scope was resolved.
 * @throws {Error} When other work holds the batch, or it is no longer open to repair.
 */
async function holdDraft(run: RepairRun, instructions: string): Promise<void> {
  const branch = run.draft?.branch as string
  run.hold = await holdPlanningBatch(run.root, branch, "repair")
  const draft = await draftRepairScope(run.root, repairSelector(instructions))
  run.draft = draft?.record
  run.targets = draft?.targets
}

/**
 * Refuse a repair whose published target plans have a live run or repair; a lock whose
 * liveness is indeterminate counts as live. A planning-batch repair has no run to race.
 * @throws {Error} A refusal naming the live plan, or a lock lookup failure.
 */
async function refuseLiveRuns(root: string, targets: readonly string[]): Promise<void> {
  await forEachSequentially(targets, async (slug) => {
    if (await runIsStoppable(root, slug)) {
      throw new Error(
        asRefusal(
          `${slug} has a live run or repair; stop it with /${STOP_PLAN_COMMAND_TEXT.name} ${slug} before repairing it`,
        ),
      )
    }
  })
}

export { admitRepairRun }
