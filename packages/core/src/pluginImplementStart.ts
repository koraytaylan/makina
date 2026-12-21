/**
 * The start of one named plan's run from a typed command, with no model turn: `/makina-implement
 * <plan>`, a resumed retry and an approval's `--start` all start through {@link startPlanRun}, so a
 * person reads the same notices from each.
 */
import type { BackgroundControl } from "./backgroundControl.ts"
import { STOP_PLAN_COMMAND_TEXT } from "./commandText.ts"
import { errorMessage, refusalReason } from "./errorMessage.ts"
import { SESSION_ID_FIELD } from "./externalKeys.ts"
import { ignoreRejection } from "./noop.ts"
import { parsePlanNumber } from "./planNumbers.ts"
import { loadRunTarget, type RunTargetIdentity } from "./pluginAdmission.ts"
import type { ImplementDependencies } from "./pluginContract.ts"
import { implementTool, UNLOADING_REFUSAL } from "./pluginImplementTool.ts"
import { notifier } from "./sessionActivity.ts"
import { keepStartRefusal } from "./startRefusal.ts"

/** The conversation, checkout and plan one start serves. */
interface PlanRunStart {
  readonly sessionId: string
  readonly root: string
  /** The plan as the person named it: a directory, slug or number. */
  readonly plan: string
  readonly expected?: RunTargetIdentity
  /** Keep the approval stoppable until admission hands the run to its own stop monitor. */
  readonly control?: BackgroundControl
  /** What the person is told at once instead of {@link implementingLine}, such as a retry's resume. */
  readonly line?: string
}

/** The one line of an admitted implementation run: the plan, and the command that stops it at once. */
function implementingLine(slug: string): string {
  const stopTarget = parsePlanNumber(slug) ?? slug
  return `Implementing ${slug}; /${STOP_PLAN_COMMAND_TEXT.name} ${stopTarget} stops it.`
}

/**
 * Start the run of `start.plan`. The plan is checked read-only first (path, settings, publication and
 * the plan itself), so a refused target starts nothing and is told as a refusal. The person is then
 * told at once what is starting, and the start runs detached for the plugin's lifetime: when it ends
 * without a run (refused, cancelled, a delivered plan's request looked at, the plan handed to
 * automatic repair), its own text is told; a run it started reports as any run does. A start that
 * throws is logged and told as a refusal, never rejected to the caller. Resolves once the person has
 * been told what is starting and, for an approval, admission has settled. An unloading plugin
 * starts nothing and says so.
 */
async function startPlanRun(
  dependencies: ImplementDependencies,
  start: PlanRunStart,
): Promise<void> {
  const { api, log, lifetime } = dependencies
  const { sessionId, root, plan, control } = start
  const notify = notifier(api, sessionId)
  if (lifetime.signal.aborted) {
    await notify.notice(UNLOADING_REFUSAL)
    return
  }
  let target: Awaited<ReturnType<typeof loadRunTarget>>
  try {
    target = await loadRunTarget(root, plan, undefined, start.expected)
  } catch (error) {
    const refusal = `Makina implementation refused: ${refusalReason(errorMessage(error))}`
    await keepStartRefusal({ root, log }, plan, refusal)
    await notify.notice(refusal)
    return
  }
  const { slug } = target.plan
  const told = notify
    .progress(start.line ?? implementingLine(slug))
    .catch((error: unknown) => log(`implementation notice failed: ${errorMessage(error)}`))
  const settled = implementTool(
    dependencies,
    { plan },
    {
      [SESSION_ID_FIELD]: sessionId,
      signal: control?.signal ?? lifetime.signal,
      checkCallerStop: control?.checkStop,
    },
    { root, directory: target.plan.dir },
  ).then(
    async (result) => {
      if (result.started !== true) {
        await told
        await notify.outcome(result.content)
      }
    },
    async (error: unknown) => {
      log(`implementation start of ${slug} failed: ${errorMessage(error)}`)
      await told
      await notify.outcome(`Makina implementation refused: ${refusalReason(errorMessage(error))}`)
    },
  )
  const admission = lifetime.hold(
    settled.catch((error: unknown) =>
      log(`implementation notice of ${slug} was not delivered: ${errorMessage(error)}`),
    ),
  )
  if (control) {
    await admission
  } else {
    ignoreRejection(admission)
  }
  await told
}

export { implementingLine, startPlanRun }
