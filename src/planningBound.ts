/** Bound planning architects: their packet, retire and checkpoint actions, each committed on the planning branch under a reserved slot. */
import { rm } from "node:fs/promises"
import { join } from "node:path"
import { CorrectablePlanningRequest } from "./correctablePlanningRequest.ts"
import { EXECUTION_FIXTURE_DIRECTORY } from "./executionFields.ts"
import { gitOk } from "./git.ts"
import { packetFilenamePattern } from "./patterns.ts"
import type { PlanningAction } from "./planning.ts"
import { commitPlanningFiles, inspectPlanningFile, planDocumentPaths } from "./planningFiles.ts"
import { packetPrompt } from "./planningPrompts.ts"
import { replyExcerpt, role } from "./planningRole.ts"
import type { PlanningBinding, PlanningState } from "./planningState.ts"
import type { PlanBrief, PlanningRun } from "./planningTypes.ts"
import { PLAN_DOCUMENTS, planRecordDir, TASK_PACKETS_DIRECTORY } from "./planPaths.ts"

// Checkpointable plan record paths, as listed to an architect: "A, B, C or D".
const CHECKPOINT_PATHS = `${PLAN_DOCUMENTS.join(", ")} or ${EXECUTION_FIXTURE_DIRECTORY}`

type BoundPlanningInput =
  | { action: Extract<PlanningAction, "checkpoint"> }
  | { action: Extract<PlanningAction, "packet">; file: string; instructions: string }
  | { action: Extract<PlanningAction, "retire">; file: string }

function boundPlanningInput(input: {
  action?: string
  file?: string
  instructions?: string
}): BoundPlanningInput {
  if (input.action === ("checkpoint" satisfies PlanningAction)) {
    return { action: "checkpoint" }
  }
  if (input.action === ("retire" satisfies PlanningAction)) {
    // The same filename contract as packet authoring, so only a task packet can be removed.
    if (typeof input.file !== "string" || !packetFilenamePattern.test(input.file)) {
      throw new CorrectablePlanningRequest("retire requires an existing WWSS-slug.md packet file")
    }
    return { action: "retire", file: input.file }
  }
  if (input.action !== ("packet" satisfies PlanningAction)) {
    throw new CorrectablePlanningRequest(
      "bound plan architects may only request packet, retire or checkpoint actions",
    )
  }
  if (
    typeof input.file !== "string" ||
    !packetFilenamePattern.test(input.file) ||
    typeof input.instructions !== "string" ||
    !input.instructions.trim()
  ) {
    throw new CorrectablePlanningRequest(
      "packet requires a WWSS-slug.md file and complete task instructions",
    )
  }
  return { action: "packet", file: input.file, instructions: input.instructions }
}

async function nested(
  state: PlanningState,
  request: { parent: string; binding: PlanningBinding; plan: PlanBrief; input: BoundPlanningInput },
): Promise<unknown> {
  const { parent, binding, plan, input } = request
  const { run } = binding
  if (input.action === "checkpoint") {
    const paths = planDocumentPaths(plan.slug)
    const inspected = await Promise.all(
      paths.map((path) => inspectPlanningFile(run.record.directory, path)),
    )
    if (inspected.every((path) => path === undefined)) {
      throw new CorrectablePlanningRequest(
        `checkpoint requires an existing plan document; write ${CHECKPOINT_PATHS} first`,
      )
    }
    await commitPlanningFiles(state, run, paths, `docs(plans): checkpoint ${plan.slug}`)
    return { committed: true }
  }
  const { file } = input
  // Checked and reserved with no intervening await, so admission stays race-free.
  if (binding.packets.has(file)) {
    throw new CorrectablePlanningRequest(`packet is already being authored: ${file}`)
  }
  binding.packets.add(file)
  if (input.action === "retire") {
    try {
      return await retire(state, run, plan, file)
    } finally {
      binding.packets.delete(file)
    }
  }
  binding.nested += 1
  binding.release?.()
  binding.release = undefined
  try {
    const path = `${planRecordDir(plan.slug)}/${TASK_PACKETS_DIRECTORY}/${file}`
    const result = await role(state, parent, run, {
      title: `Reviewer packet author: ${plan.slug}/${file}`,
      prompt: packetPrompt(plan.slug, file, input.instructions, state.toolCalling),
      files: [path],
      reviewerModel: true,
    })
    // A packet author that reports a blocker instead of writing its file fails the run
    // closed (admitted work is not re-delegated unboundedly), naming the packet and its reply.
    if (!(await inspectPlanningFile(run.record.directory, path))) {
      throw new Error(`packet author produced no ${path}: ${replyExcerpt(result)}`)
    }
    await commitPlanningFiles(state, run, [path], `docs(plans): author ${plan.slug}/${file}`)
    run.packetFiles.add(path)
    return { file, result, committed: true }
  } catch (error) {
    // Abort before reacquiring, so a failed packet never queues behind other roles'
    // slots (and their model spend) before its error can cancel the batch.
    if (!(error instanceof CorrectablePlanningRequest)) {
      run.controller.abort(error)
    }
    throw error
  } finally {
    binding.packets.delete(file)
    binding.nested -= 1
    if (binding.nested === 0) {
      await reacquire(binding)
    }
  }
}

/**
 * Remove one obsolete committed task packet of the bound plan (a review asked to
 * drop, merge or rename its task) and commit the removal, so later passes and
 * validation no longer see it. The caller reserved the file against concurrent
 * authoring. Only a packet tracked on the planning branch can be retired.
 * @throws {CorrectablePlanningRequest} When no tracked packet has that name.
 */
async function retire(
  state: PlanningState,
  run: PlanningRun,
  plan: PlanBrief,
  file: string,
): Promise<unknown> {
  const path = `${planRecordDir(plan.slug)}/${TASK_PACKETS_DIRECTORY}/${file}`
  const { directory } = run.record
  // Rejects symlinked parents or a symlinked packet before anything is removed.
  await inspectPlanningFile(directory, path)
  if (!(await gitOk(directory, ["ls-files", "--", path])).trim()) {
    throw new CorrectablePlanningRequest(
      `retire requires an existing committed task packet of this plan: ${path}`,
    )
  }
  await rm(join(directory, path), { force: true })
  await commitPlanningFiles(state, run, [path], `docs(plans): retire ${plan.slug}/${file}`)
  run.packetFiles.delete(path)
  return { file, retired: true, committed: true }
}

/**
 * Return a parent's slot after its last nested packet author settles. While the
 * acquire was queued, another packet may have started (and owns the parent's
 * suspension), a racing re-acquire may already hold the slot, or the parent role
 * may have finished; in each case the granted slot is released at once instead of
 * overwriting or outliving the binding's release, so no pool slot can leak.
 */
async function reacquire(binding: PlanningBinding): Promise<void> {
  const slot = await binding.run.pool.acquire(binding.run.controller.signal)
  if (binding.nested > 0 || binding.release || binding.finished) {
    slot()
  } else {
    binding.release = slot
  }
}

async function boundAction(
  state: PlanningState,
  request: {
    parent: string
    binding: PlanningBinding
    input: { action?: string; file?: string; instructions?: string }
    signal: AbortSignal
  },
): Promise<unknown> {
  const { parent, binding, input, signal } = request
  const { plan } = binding
  if (!plan) {
    throw new Error("read-only planning roles cannot delegate or checkpoint")
  }
  const abort = (): void => binding.run.controller.abort(signal.reason)
  signal.addEventListener("abort", abort, { once: true })
  try {
    signal.throwIfAborted()
    return await nested(state, { parent, binding, plan, input: boundPlanningInput(input) })
  } catch (error) {
    // Correctable request errors must not cancel an otherwise healthy role or its batch;
    // any admitted work failure (including commit's own fail-closed guard) still does.
    if (!(error instanceof CorrectablePlanningRequest)) {
      binding.run.controller.abort(error)
    }
    throw error
  } finally {
    signal.removeEventListener("abort", abort)
  }
}

export { boundAction, reacquire }
