/** Repair admission: settle a run's settings, pinned models and host-owned scope, then spawn any coordinator. */
import { loadFactoryConfig } from "./config.ts"
import { draftRepairScope } from "./draftRepair.ts"
import { asRefusal } from "./errorMessage.ts"
import { PARENT_ID_KEY } from "./externalKeys.ts"
import { finishTrackedSession, spawnTrackedSession } from "./factoryRoleSessions.ts"
import type { ReadinessModelLookup } from "./feasibilityModels.ts"
import { commandArgument, repairCommandPrefixPattern } from "./patterns.ts"
import { refusedRepairWithRecord } from "./repairRecord.ts"
import { type RepairModelRole, repairPermissions } from "./repairRoles.ts"
import { checkoutOf, type RepairRun, repairRunDeps } from "./repairRun.ts"
import { namedRepairPlans, publishedRepairTargets, repairRequiredTargets } from "./repairTargets.ts"
import { repairToolchains } from "./repairToolchains.ts"
import { resolveRoleModels } from "./roleModels.ts"
import type { SessionApi } from "./sessions.ts"

const ROLES = ["orchestrator", "architect"] as const satisfies readonly RepairModelRole[]

/** A host that drives its own stages runs no coordinator, so it pins no orchestrator model. */
const HOST_DRIVEN_ROLES = ["architect"] as const satisfies readonly RepairModelRole[]

/**
 * Settle `run`'s settings, models and scope. Unless the host drives its stages, then settle the
 * coordinator's spawn options and spawn it under `parentId`; a run cancelled meanwhile finishes
 * the coordinator again before rethrowing.
 * @throws {Error} When the scope is refused (recorded durably), or the run was cancelled.
 */
async function admitRepairRun(
  deps: {
    readonly api: SessionApi
    readonly modelExists: ReadinessModelLookup
    readonly drivesStages?: true
  },
  parentId: string,
  run: RepairRun,
): Promise<void> {
  const config = await loadFactoryConfig(run.root)
  let roles: readonly RepairModelRole[]
  if (deps.drivesStages) {
    roles = HOST_DRIVEN_ROLES
  } else {
    roles = ROLES
  }
  // Review passes run on the architect model; the factory reviewer override does not apply.
  const models = await resolveRoleModels({
    api: deps.api,
    sessionId: parentId,
    roles,
    overrides: config.models,
    available: (model) => deps.modelExists(model, run.root, run.cancellation.signal),
  })
  run.config = config
  run.models = models
  const instructions = commandArgument(run.prompt.text, repairCommandPrefixPattern)
  try {
    if (run.scope) {
      run.targets = await publishedRepairTargets(run.root, run.scope)
    } else {
      const draft = await draftRepairScope(run.root, instructions)
      if (draft && namedRepairPlans(instructions).length > 0) {
        throw new Error(
          asRefusal(
            "repair names both a planning batch and published plans; name one scope per repair",
          ),
        )
      }
      run.draft = draft?.record
      run.targets = draft?.targets ?? (await repairRequiredTargets(run.root, instructions))
    }
    run.toolchains = await repairToolchains(checkoutOf(run), run.targets)
  } catch (error) {
    throw await refusedRepairWithRecord(run.root, { request: run.prompt.text }, error)
  }
  if (deps.drivesStages) {
    run.cancellation.signal.throwIfAborted()
    return
  }
  run.spawn = {
    [PARENT_ID_KEY]: parentId,
    title: "Repair orchestrator: Makina repair",
    directory: checkoutOf(run),
    model: models.orchestrator,
    permissions: repairPermissions("orchestrator"),
    toolchains: run.toolchains,
    startedMessage:
      "A repair orchestrator has been spawned; an architect will repair the targeted plans and another architect will independently review them; this conversation will update you based on verified feedback.",
  }
  run.cancellation.signal.throwIfAborted()
  run.child = await spawnTrackedSession(repairRunDeps(deps.api, run), run.spawn)
  if (run.cancellation.signal.aborted) {
    await finishTrackedSession(repairRunDeps(deps.api, run), parentId, run.child)
    run.child = undefined
    run.cancellation.signal.throwIfAborted()
  }
}

export { admitRepairRun }
