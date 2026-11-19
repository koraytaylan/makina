/**
 * The runs auto mode waits for rather than starts: a failed run the startup auto-resume pass
 * adopted for automatic repair, or a run another command started, in this process.
 */
import { backgroundRunKey } from "./backgroundRun.ts"
import { compareCodeUnits } from "./compare.ts"
import { loadDashboardPlans } from "./dashboard.ts"
import { errorMessage } from "./errorMessage.ts"
import type { Log, RunEnding } from "./pluginContract.ts"
import type { Notifier } from "./sessionActivity.ts"
import { autoResumePassesSettled, autoResumePassPending, runEnding } from "./supervisedRuns.ts"

/** One plan whose run or automatic repair is under way, and how it ends. */
interface UnderwayPlan {
  readonly slug: string
  readonly ending: Promise<RunEnding>
}

/**
 * The unfinished plans whose run or automatic repair is already under way in this process,
 * in plan-number order. Auto mode waits for each instead of passing over a plan it cannot start.
 */
async function underwayPlans(root: string): Promise<UnderwayPlan[]> {
  const plans = await loadDashboardPlans(root)
  const underway: UnderwayPlan[] = []
  for (const plan of plans) {
    const ending = runEnding(backgroundRunKey(root, plan.slug))
    if (!plan.staged && plan.execution !== "complete" && ending !== undefined) {
      underway.push({ slug: plan.slug, ending })
    }
  }
  return underway.sort((left, right) => compareCodeUnits(left.slug, right.slug))
}

/**
 * Wait for this process's startup auto-resume pass, then for one unvisited plan whose run or
 * automatic repair is under way, so a failed run the pass adopted is awaited through its
 * repair instead of being started a second time, refused, and reported unfinished while the
 * repair runs. Answers the plan and how its run ended, or undefined when nothing is under way.
 */
async function awaitUnderwayRun(
  log: Log,
  root: string,
  notify: Notifier,
  visited: Set<string>,
): Promise<{ readonly slug: string; readonly ending: RunEnding } | undefined> {
  const say = (text: string): Promise<void> =>
    notify
      .notice(text)
      .catch((error: unknown) =>
        log(`makina auto mode could not say "${text}": ${errorMessage(error)}`),
      )
  if (autoResumePassPending()) {
    await say("Auto mode: waiting for the check of interrupted runs to finish.")
    await autoResumePassesSettled()
  }
  const run = (await underwayPlans(root)).find((plan) => !visited.has(plan.slug))
  if (run === undefined) {
    return undefined
  }
  visited.add(run.slug)
  await say(`Makina auto mode: ${run.slug} is already under way; waiting for it to settle.`)
  return { slug: run.slug, ending: await run.ending }
}

export { awaitUnderwayRun, underwayPlans }
