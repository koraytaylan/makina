import { spyOn } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { requestStop } from "@makina/core/checkpointStop.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import type { FactoryDeps } from "@makina/core/factoryTypes.ts"
import { gitOk } from "@makina/core/git.ts"
import { PLAN_ROLLUP_RECORD } from "@makina/core/planPaths.ts"
import { sh } from "@makina/core/test/execution.ts"
import type { ScriptHandler } from "./factoryE2eFakeSession.ts"
import {
  CANCELLATION_POLL_INTERVAL_MS,
  mergeModule,
  WHITESPACE_CHECK,
} from "./factoryE2eFixtures.ts"
import { type Harness, harness } from "./factoryE2eHarness.ts"
import { ACCEPT, checkoutOf, devWork } from "./factoryE2eScripts.ts"

/** A shell test that the hook runs in the plan checkout. */
const IN_PLAN_CHECKOUT = `case "$(git rev-parse --show-toplevel)" in */wt/plan) true ;; *) false ;; esac`

export const PLAN_SLUG = "0001-add-math-module"

/** Change the first task after review as its landing is announced, before it joins the merge queue. */
export async function runWithLandingChange(
  h: Harness,
  change: (worktree: string) => Promise<void>,
): Promise<string> {
  const runState = await import("@makina/core/taskRunState.ts")
  const original = runState.taskStage
  const spy = spyOn(runState, "taskStage").mockImplementation(async (deps, stage, detail) => {
    await original(deps, stage, detail)
    if (stage === "land") {
      const task = (await loadCheckpoint(h.root, PLAN_SLUG))?.tasks["add-math-functions"]
      if (!task) {
        throw new Error("missing fixture task")
      }
      await change(task.worktree)
    }
  })
  try {
    return await h.run()
  } finally {
    spy.mockRestore()
  }
}

/** Two independent tasks whose lockfile edits conflict when the second one lands. */
export async function conflictingReadmeHarness(
  name: string,
  resolve: ScriptHandler,
  readme: (prompt: string) => Promise<void> = (prompt) =>
    writeFile(
      join(checkoutOf(prompt), "bun.lock"),
      `# ${(prompt.includes("0101-") && "mathmod") || "mathops"}\n`,
    ),
  host: { onTaskStage?: FactoryDeps["onTaskStage"] } = {},
): Promise<Harness> {
  const h = await harness(
    name,
    "true",
    {
      develop: async ({ prompt }) => {
        const reply = await devWork(prompt)
        await readme(prompt)
        return reply
      },
      review: ACCEPT,
      resolve,
    },
    { independent: true, configText: 'base_branch = "main"\nconcurrency = 2\n', ...host },
  )
  h.config.gates.push(WHITESPACE_CHECK)
  return h
}

export const INTEGRATION_WORKTREE_PATH = `.makina/factory/${PLAN_SLUG}/wt/plan`

/** Plan-side landings spent before the simulated interruption. */
export const MERGES_BEFORE_INTERRUPTION = 3

export const INTERRUPT_WAIT_MS = 10_000

/** Polls a host-observed interruption for about {@link INTERRUPT_WAIT_MS} without a busy loop. */
export const INTERRUPT_WAIT = {
  attempts: Math.ceil(INTERRUPT_WAIT_MS / CANCELLATION_POLL_INTERVAL_MS),
  intervalMs: CANCELLATION_POLL_INTERVAL_MS,
}

export type MergeBranch = typeof import("@makina/core/gitMerge.ts")["mergeBranch"]

/** A task landing merges its verified commit, not the branch name, so it is recognized by its message. */
export const isTaskLandingMerge = (message: string | undefined): boolean =>
  message?.startsWith("chore: land task ") === true

/** A conflict replay merges the pinned plan tip commit, not the branch name, so it is recognized by its message. */
export const isPlanHeadReplayMerge = (message: string | undefined): boolean =>
  message?.startsWith("chore: merge plan head into ") === true

/**
 * Make every plan-side landing of a task branch report a conflict, so each
 * landing attempt spends merge budget; `onPlanMerge` observes each attempt and
 * `replay` answers the replay into the task checkout (clean by default).
 */
export async function simulateLandingConflicts(
  root: string,
  hooks: {
    onPlanMerge?: (count: number) => Promise<void>
    replay?: (real: MergeBranch, ...args: Parameters<MergeBranch>) => ReturnType<MergeBranch>
  } = {},
): Promise<{ merges: () => number; restore: () => void }> {
  const gitModule = await import("@makina/core/git.ts")
  const integration = join(root, INTEGRATION_WORKTREE_PATH)
  const originalMerge = mergeModule.mergeBranch
  const originalGitOk = gitModule.gitOk
  let merges = 0
  const merge = spyOn(mergeModule, "mergeBranch").mockImplementation(
    async (cwd, branch, message) => {
      if (cwd === integration && isTaskLandingMerge(message)) {
        merges += 1
        await hooks.onPlanMerge?.(merges)
        return { code: 1, stdout: "", stderr: "CONFLICT (simulated)", conflicts: ["bun.lock"] }
      }
      if (branch.startsWith("plan/") || isPlanHeadReplayMerge(message)) {
        if (hooks.replay) {
          return hooks.replay(originalMerge, cwd, branch, message)
        }
        return { code: 0, stdout: "", stderr: "", conflicts: [] }
      }
      return originalMerge(cwd, branch, message)
    },
  )
  // The simulated conflict leaves no merge in progress, so its abort is a no-op.
  const abort = spyOn(gitModule, "gitOk").mockImplementation((cwd, args, options) => {
    if (cwd === integration && args[0] === "merge" && args[1] === "--abort") {
      return Promise.resolve("")
    }
    return originalGitOk(cwd, args, options)
  })
  return {
    merges: () => merges,
    restore: () => {
      merge.mockRestore()
      abort.mockRestore()
    },
  }
}

/** A shell test that the commit being made stages `path`. */
export const stagesPath = (path: string): string =>
  `git diff --cached --name-only | grep -qx '${path}'`

/**
 * Shell conditions selecting the one host commit a rewriting test hook targets:
 * the base landing (made in the host's own landing checkout), a task's gated review snapshot, the plan's completion
 * records (the only commit that stages the cross-plan roll-up), a task's landing
 * (the only merge commit made in the plan checkout), or the record of a landing
 * (a commit in the plan checkout that leaves the roll-up alone).
 */
export const HOOK_TARGETS = {
  base: () =>
    `case "$(git rev-parse --show-toplevel)" in */landing) true ;; *) false ;; esac && ${stagesPath("src/mathmod.ts")}`,
  task: () =>
    `case "$(git rev-parse --show-toplevel)" in */wt/plan) false ;; */wt/*) true ;; *) false ;; esac && ${stagesPath("src/mathmod.ts")}`,
  completion: () => stagesPath(PLAN_ROLLUP_RECORD),
  "task landing": () =>
    `case "$0" in */pre-merge-commit) true ;; *) false ;; esac && ${IN_PLAN_CHECKOUT}`,
  "landing record": () =>
    `case "$0" in */pre-commit) true ;; *) false ;; esac && ${IN_PLAN_CHECKOUT} && ! ${stagesPath(PLAN_ROLLUP_RECORD)}`,
}

export const tamper: ScriptHandler = async ({ prompt }) => {
  const reply = await devWork(prompt)
  const worktree = checkoutOf(prompt)
  let packet: string
  if (prompt.includes("# Task 0101-add-math-functions")) {
    packet = join(
      worktree,
      "docs",
      "plans",
      "0001-add-math-module",
      "tasks",
      "0101-add-math-functions.md",
    )
  } else {
    packet = join(
      worktree,
      "docs",
      "plans",
      "0001-add-math-module",
      "tasks",
      "0102-add-negate-function.md",
    )
  }
  await sh(worktree, `printf 'TAMPERED\\n' >> '${packet}'`)
  await sh(worktree, `perl -pi -e 's/verify-mathmod.ts/true/' '${packet}'`)
  return reply
}

/**
 * Request a dashboard stop when, after the first task landed, the second
 * task's developer session is finished, then fail that interruption, so the
 * task's drive rejects its pool worker after a landing and the pool raises
 * that rejection in an AggregateError.
 */
export function failRoleInterruptAfterLanding(h: Harness, failure: () => Error): () => boolean {
  const interrupt = h.api.interrupt.bind(h.api)
  let failed = false
  h.api.interrupt = async (input: { [SESSION_ID_FIELD]: string }): Promise<unknown> => {
    const developer = h.api.created.findIndex((entry) =>
      String(entry.title).startsWith("Developer: 0102-add-negate-function"),
    )
    const landed =
      (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks["add-math-functions"]?.stage ===
      "done"
    if (!failed && landed && input.sessionID === `child-${developer + 1}`) {
      failed = true
      await requestStop(h.root, "0001-add-math-module", "dashboard")
      throw failure()
    }
    return interrupt(input)
  }
  return () => failed
}

/** `git rev-list --parents` fields for a merge commit: the commit and its two parents. */
export const MERGE_COMMIT_PARENTS_LINE_FIELDS = 3

/** The base checkout's last commit subject, which names a landing only when the plan landed. */
export const lastBaseSubject = (root: string): Promise<string> =>
  gitOk(root, ["log", "-1", "--format=%s", "main"])
