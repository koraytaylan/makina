/** Repair admission: settle a run's settings, pinned model and host-owned scope. */
import { loadFactoryConfig } from "./config.ts"
import { draftRepairScope } from "./draftRepair.ts"
import { asRefusal } from "./errorMessage.ts"
import type { ReadinessModelLookup } from "./feasibilityModels.ts"
import { commandArgument, repairCommandPrefixPattern } from "./patterns.ts"
import { refusedRepairWithRecord } from "./repairRecord.ts"
import { checkoutOf, type RepairRun } from "./repairRun.ts"
import { namedRepairPlans, publishedRepairTargets, repairRequiredTargets } from "./repairTargets.ts"
import { repairToolchains } from "./repairToolchains.ts"
import { resolveRoleModels } from "./roleModels.ts"
import type { SessionApi } from "./sessions.ts"

/** The one role a repair pins a model for; review passes run on the architect model too. */
const ROLES = ["architect"] as const

/**
 * Settle `run`'s settings, model and scope; the host then drives the repair's stages itself.
 * @throws {Error} When the scope is refused (recorded durably), or the run was cancelled.
 */
async function admitRepairRun(
  deps: {
    readonly api: SessionApi
    readonly modelExists: ReadinessModelLookup
  },
  parentId: string,
  run: RepairRun,
): Promise<void> {
  const config = await loadFactoryConfig(run.root)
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
  run.cancellation.signal.throwIfAborted()
}

export { admitRepairRun }
