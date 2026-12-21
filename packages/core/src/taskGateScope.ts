/** The scope a task's gates enforce on its implementer and on each approved fix. */

import { workingTree } from "./checkoutSnapshot.ts"
import { errorMessage } from "./errorMessage.ts"
import type { TaskRunContext } from "./factoryTypes.ts"
import { failureFingerprint } from "./gateFingerprint.ts"
import type { AppliedFix } from "./gateFix.ts"
import type { GateResult } from "./gateResult.ts"
import { gitOk, LITERAL_PATHSPECS } from "./git.ts"
import { isLockfile } from "./gitMerge.ts"
import { diffNameOnly, MAKINA_DIR, uncommittedPaths } from "./gitStatus.ts"
import {
  hostConfigurationAmong,
  hostConfigurationChanged,
  taskScopeRefusal,
} from "./hostConfigurationChanges.ts"
import { inPathTree } from "./planPaths.ts"
import { reviewBaseline } from "./reviewDiff.ts"
import { markCheckoutLeft } from "./taskCheckoutLeft.ts"
import { unclaimedChanges } from "./touchClaims.ts"

/**
 * Changes a role made outside its task's scope, against the review baseline plus the uncommitted
 * checkout: host configuration, whoever made it and whatever the touches claim, and a developer's
 * changes outside its task's exact touches. The plan record, Makina's own state and lockfiles are
 * host-protected and never count. Architect takeover is exempt from the touches only: an architect
 * owns the implementation it takes over, but never host configuration. A fix has no such exemption.
 */
async function outOfScopeChanges(context: TaskRunContext): Promise<string[]> {
  const { deps, checkpoint, worktree, tstate } = context
  const { base } = await reviewBaseline(worktree, {
    planBranch: checkpoint.planBranch,
    planPath: deps.plan.relPath,
  })
  const configuration = await hostConfigurationChanged(worktree, base)
  if (tstate.architectTakenOver) {
    return configuration
  }
  const changed = [
    ...(await diffNameOnly(worktree, ["--no-renames", base, "HEAD", "--"])),
    ...(await uncommittedPaths(worktree)),
  ]
  return outsideTouches(context, changed, configuration)
}

function outsideTouches(
  { task, deps }: TaskRunContext,
  changed: string[],
  configuration: string[],
): string[] {
  const unclaimed = unclaimedChanges(
    changed,
    task.touches,
    (path) =>
      inPathTree(path, deps.plan.relPath) || inPathTree(path, MAKINA_DIR) || isLockfile(path),
  )
  return [...new Set([...configuration, ...unclaimed])]
}

/** Keep the index and working versions separate so a fix cannot erase an architect's partial staging. */
async function fixTrees(worktree: string) {
  const index = (await gitOk(worktree, ["write-tree"])).trim()
  return { index, files: await workingTree(worktree, index) }
}

type FixTrees = Awaited<ReturnType<typeof fixTrees>>

/** Compare both trees against the start of this pass, including paths already changed before the first fix. */
async function outsideFixChanges(context: TaskRunContext, before: FixTrees): Promise<string[]> {
  const { worktree } = context
  const after = await fixTrees(worktree)
  const changed = [
    ...(await diffNameOnly(worktree, ["--no-renames", before.index, after.index, "--"])),
    ...(await diffNameOnly(worktree, ["--no-renames", before.files, after.files, "--"])),
  ]
  return outsideTouches(context, changed, hostConfigurationAmong(worktree, changed))
}

/** Restore just the affected paths from the working tree, then put back their original staging. */
async function restoreFixPaths(worktree: string, outside: string[], before: FixTrees) {
  const paths = ["--", ...outside]
  await gitOk(worktree, [LITERAL_PATHSPECS, "reset", "-q", before.files, ...paths])
  const tracked = await gitOk(worktree, [LITERAL_PATHSPECS, "ls-files", "-z", ...paths])
  if (tracked !== "") {
    await gitOk(worktree, [
      LITERAL_PATHSPECS,
      "restore",
      "--worktree",
      "--",
      ...tracked.split("\0").filter(Boolean),
    ])
  }
  await gitOk(worktree, [LITERAL_PATHSPECS, "clean", "-f", "-q", ...paths])
  await gitOk(worktree, [LITERAL_PATHSPECS, "reset", "-q", before.index, ...paths])
}

/** Refuse an out-of-scope fix even on interruption. An unverified cleanup must never enter a stop or failure commit. */
async function undoFixOutsideTouches(
  context: TaskRunContext,
  fix: AppliedFix,
  before: FixTrees,
  head: string,
): Promise<string | undefined> {
  const { worktree, checkpoint, tstate, deps } = context
  let outside: string[]
  try {
    outside = await outsideFixChanges(context, before)
    if (outside.length === 0) {
      return undefined
    }
    await restoreFixPaths(worktree, outside, before)
    const remaining = await outsideFixChanges(context, before)
    if (remaining.length > 0) {
      throw new Error(`changes remain at ${remaining.join(", ")}`)
    }
  } catch (cause) {
    const left = await markCheckoutLeft(
      { root: deps.root, checkpoint, tstate },
      {
        head,
        reason: `the host could not verify cleanup of the fix for gate '${fix.gate}': ${errorMessage(cause)}`,
      },
    )
    throw new Error(left.reason, { cause })
  }
  const names = `'${fix.gate}' (${fix.command})`
  return `The approved fix of gate ${names} changed files outside this task's touches (${outside.join(", ")}), and the host undid those changes. A fix must rewrite only what its gate checks.`
}

/** Build a failed gate result for out-of-scope edits, with a stable fingerprint for repeat detection. */
async function taskScopeFailure(context: TaskRunContext): Promise<GateResult | undefined> {
  const outside = await outOfScopeChanges(context)
  if (outside.length === 0) {
    return undefined
  }
  const output = taskScopeRefusal(context.worktree, outside, context.task.touches)
  return { passed: false, output, fingerprint: failureFingerprint(output) }
}

/** A pass can apply several fixes. Every one must leave the same out-of-scope state as the first one found. */
function taskFixScope(context: TaskRunContext, head: string) {
  let before: FixTrees
  return {
    beforeFixes: async () => {
      before = await fixTrees(context.worktree)
    },
    checkFix: (fix: AppliedFix) => undoFixOutsideTouches(context, fix, before, head),
  }
}

export { taskFixScope, taskScopeFailure }
