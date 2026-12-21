/**
 * A start makina refused stays on the Now view with its cause: the plan it was asked for would
 * otherwise only go back to waiting for a start, with the reason said in one conversation alone.
 */
import { basename } from "node:path"
import { errorMessage } from "./errorMessage.ts"
import { startOperation } from "./operation.ts"
import type { Log } from "./pluginContract.ts"
import { resolvePlanDir } from "./resolvePlanDir.ts"

/** Where a refused start was asked for, and where a failed report of it is told. */
interface RefusedStartSite {
  readonly root: string
  readonly log: Log
}

/** The plan `requested` names, or nothing when it names none that can be found. */
function namedPlan(root: string, requested: string): Promise<string | undefined> {
  return resolvePlanDir(root, requested).then(
    (directory) => basename(directory),
    () => undefined,
  )
}

/**
 * Keep the refusal `reason` of a start of `requested`, a plan's slug, number or directory, on the
 * view until the plan is started again. Reporting never fails the start it reports.
 */
async function keepStartRefusal(
  { root, log }: RefusedStartSite,
  requested: string,
  reason: string,
): Promise<void> {
  try {
    const slug = await namedPlan(root, requested)
    const operation = await startOperation(
      root,
      {
        name: "Start",
        running: "Starting",
        title: slug ?? requested,
        note: "makina could not start it.",
        ...(slug !== undefined && { plans: [slug] }),
        stoppable: false,
      },
      log,
    )
    await operation.settle({
      state: "failed",
      cause: reason,
      retry: { kind: "start", label: "try again", target: slug ?? requested },
    })
  } catch (error) {
    log(`could not show why ${requested} did not start: ${errorMessage(error)}`)
  }
}

export { keepStartRefusal }
