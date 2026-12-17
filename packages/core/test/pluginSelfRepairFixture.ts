/** The fixture plan of the automatic-repair suites: its run dependencies, and a supervision whose every repair is scripted. */

import { noop } from "../src/noop.ts"
import { planRecordDir } from "../src/planPaths.ts"
import { DEFAULT_LOCK_WAIT } from "../src/pluginAutoResume.ts"
import type { ResumeInput, RunDependencies, RunSupervision } from "../src/pluginContract.ts"
import type { PluginLifetime } from "../src/pluginLifetime.ts"
import { resumeReleasedRun } from "../src/pluginResumeStart.ts"
import { MAX_JUDGED_SELF_REPAIRS } from "../src/selfRepair.ts"
import type { SessionApi } from "../src/sessions.ts"
import { architectScopeDeps } from "./planFixture.ts"
import { within } from "./timing.ts"

export const SLUG = "0001-chain"
/** The blocker every failed run of the fixture reports, so no failure shows a new one. */
export const BLOCKER = "final plan gate workspace-gate failed"

/** A budget one judged repair short of spent. */
export const lastRepairBudget = () => ({ judged: MAX_JUDGED_SELF_REPAIRS - 1, remaining: 1 })

/** The run dependencies of the fixture plan in `root`, over a host that accepts every notice. */
export function dependencies(root: string): RunDependencies {
  const api = { synthetic: () => Promise.resolve() } as unknown as SessionApi
  return architectScopeDeps({ api, root, slug: SLUG, relPath: planRecordDir(SLUG) })
}

/** A supervision under `lifetime` whose every repair is `repair`, given the repair's own signal. */
export function supervisionOf(
  lifetime: PluginLifetime,
  repair: (signal: AbortSignal) => Promise<string>,
): RunSupervision {
  return {
    lifetime,
    modelExists: () => Promise.resolve(true),
    repairs: {
      repairAutomatically: (
        _root: string,
        _parentId: string,
        _instructions: string,
        { signal }: { signal: AbortSignal },
      ) => repair(signal),
    },
  } as unknown as RunSupervision
}

/** Continue a marked repair through the startup path and wait for the final report. */
export async function resumeRepair(
  supervision: RunSupervision,
  input: Pick<ResumeInput, "root" | "api" | "slug" | "currentSessionId">,
) {
  const outcome = await resumeReleasedRun(
    {
      ...supervision,
      ...input,
      directory: input.root,
      lockWait: DEFAULT_LOCK_WAIT,
      log: noop,
      toolCalling: "code-mode",
      onTaskStage: undefined,
    },
    {},
  )
  await within(supervision.lifetime.settled(), "the resumed repair's settlement")
  return outcome
}
