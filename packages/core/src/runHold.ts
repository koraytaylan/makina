/**
 * The host steps that hold a plan's run lock, or work on a delivered request, without running the
 * plan's tasks: each says what it does on the Now view for as long as it lasts, so a held lock is
 * never read as tasks under way. A repair that holds the plan already says what it does.
 */
import { repairIsLive, selfRepairIsLive } from "./checkpointLock.ts"
import { errorMessage } from "./errorMessage.ts"
import { type Operation, startOperation } from "./operation.ts"

/** One such step: the work's name, the headline it is shown under and the sentence under the rail. */
interface HeldStep {
  readonly name: string
  readonly running: string
  readonly note: string
}

/** The checkout whose plan is held, and where a failed report of it is told. */
interface HoldSite {
  readonly root: string
  readonly log?: (message: string) => void
}

/** Whether a repair holds the plan, which shows on its own; a lock that cannot be judged counts. */
async function repairHolds(root: string, slug: string): Promise<boolean> {
  try {
    return (await repairIsLive(root, slug)) || (await selfRepairIsLive(root, slug))
  } catch {
    return true
  }
}

/**
 * Put `step` of the plan `slug` on the view, or nothing when it cannot be shown: reporting never
 * fails the work it reports.
 */
async function showStep(
  site: HoldSite,
  slug: string,
  step: HeldStep,
): Promise<Operation | undefined> {
  try {
    if (await repairHolds(site.root, slug)) {
      return undefined
    }
    return await startOperation(
      site.root,
      { ...step, title: slug, plans: [slug], stoppable: false, keeps: false },
      site.log,
    )
  } catch (error) {
    site.log?.(`could not show that ${slug} is held: ${errorMessage(error)}`)
    return undefined
  }
}

/** Run `work` on the plan `slug` with `step` on the view until it ends. */
async function showingStep<Result>(
  site: HoldSite,
  slug: string,
  step: HeldStep,
  work: () => Promise<Result>,
): Promise<Result> {
  const shown = await showStep(site, slug, step)
  try {
    return await work()
  } finally {
    await shown?.settle()
  }
}

export type { HeldStep, HoldSite }
export { showingStep }
