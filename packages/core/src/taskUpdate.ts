/**
 * A task's update for the people who follow its plan: kept from its implementer's report, and told
 * only once the task has passed its gates and its review and has landed.
 */
import { saveCheckpoint } from "./checkpoint.ts"
import type { TaskCheckpoint } from "./checkpointTypes.ts"
import { parseDeveloperReport } from "./developerReport.ts"
import { errorMessage } from "./errorMessage.ts"
import { printableStart } from "./excerpt.ts"
import type { TaskRunContext } from "./factoryTypes.ts"
import { MAX_UPDATE_CHARACTERS, planFollowers, taskLandedText } from "./planFollowers.ts"

/**
 * Keep the update of a report that claims completion, as one printable, bounded line. A later
 * report without one keeps the earlier update, since it describes the task as a whole.
 */
function keepTaskUpdate(tstate: TaskCheckpoint, reply: string): void {
  const update = parseDeveloperReport(reply)?.update
  if (update !== undefined) {
    tstate.update = printableStart(update.trim(), MAX_UPDATE_CHARACTERS)
  }
}

/**
 * Tell the plan's followers that the task landed, at most once: the task is recorded as told before
 * anything is posted, so an interruption can lose the update and never repeats it. It never throws,
 * and a plan without followers changes nothing.
 */
async function tellTaskLanded(context: TaskRunContext): Promise<void> {
  const { deps, task, tstate, statuses, checkpoint } = context
  if (tstate.followersTold) {
    return
  }
  const { root, config, plan, log, signal } = deps
  try {
    const followers = await planFollowers({ root, config, slug: plan.slug, log })
    if (followers === undefined) {
      return
    }
    tstate.followersTold = true
    await saveCheckpoint(root, checkpoint)
    const done = [...statuses.values()].filter((status) => status === "done").length
    const landed = { slug: plan.slug, title: task.title, done, total: statuses.size }
    await followers.tell(taskLandedText(root, { ...landed, update: tstate.update }), signal)
  } catch (error) {
    log(
      `task ${task.id}: its plan's followers were not told that it landed: ${errorMessage(error)}`,
    )
  }
}

export { keepTaskUpdate, tellTaskLanded }
