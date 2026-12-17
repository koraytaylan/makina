import { expect, spyOn, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { requestStop } from "@makina/core/checkpointStop.ts"
import { errorMessage } from "@makina/core/errorMessage.ts"
import { pathPresent } from "@makina/core/fsPath.ts"
import { gitOk } from "@makina/core/git.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import { MAX_MERGE_ATTEMPTS } from "@makina/core/taskLanding.ts"
import { sh } from "@makina/core/test/execution.ts"
import {
  HOOK_TARGETS,
  INTEGRATION_WORKTREE_PATH,
  isTaskLandingMerge,
  MERGES_BEFORE_INTERRUPTION,
  PLAN_SLUG,
  simulateLandingConflicts,
} from "./factoryE2eConflictHelpers.ts"
import {
  FACTORY_TEST_TIMEOUT_MS,
  mergeModule,
  registerFactoryE2eHooks,
} from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, DEVELOP } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

test(
  "repeated landing conflicts exhaust the persisted merge budget and fail closed, a landing a stop ended spends none of it, and a resumed landing spends only the budget left before its interruption",
  async () => {
    const h = await harness("merge-budget-resume", "true", {
      develop: DEVELOP,
      review: ACCEPT,
    })
    let replays = 0
    const landing = await simulateLandingConflicts(h.root, {
      onPlanMerge: async (count) => {
        if (count !== MERGES_BEFORE_INTERRUPTION + 1) {
          return
        }
        // The plan merge must be aborted, but no new merge may start in the task checkout.
        await requestStop(h.root, PLAN_SLUG, "dashboard")
      },
      replay: () => {
        replays += 1
        return Promise.resolve({ code: 0, stdout: "", stderr: "", conflicts: [] })
      },
    })
    try {
      expect(await h.run()).toStartWith("stopped safely:")
      expect(replays).toBe(MERGES_BEFORE_INTERRUPTION)
      const stopped = (await loadCheckpoint(h.root, PLAN_SLUG))?.tasks["add-math-functions"]
      expect(stopped?.stage).toBe("land")
      // The landings that conflicted are spent; the one the stop ended was not judged.
      expect(stopped?.mergeAttempts).toBe(MERGES_BEFORE_INTERRUPTION)
      expect(await h.run()).toContain("landing exhausted its merge budget")
    } finally {
      landing.restore()
    }
    // Every judged landing, and the one the stop ended.
    expect(landing.merges()).toBe(MAX_MERGE_ATTEMPTS + 1)
    const task = (await loadCheckpoint(h.root, PLAN_SLUG))?.tasks["add-math-functions"]
    expect(task?.stage).toBe("failed")
    expect(task?.mergeAttempts).toBe(MAX_MERGE_ATTEMPTS)
    expect(task?.failureReason).toBe("landing exhausted its merge budget")
    expect(h.logs.some((line) => line.includes("refilled"))).toBe(false)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test("a replay merge Git refuses without conflicts fails closed instead of spawning a resolver", async () => {
  const h = await harness("replay-refused", "true", {
    develop: DEVELOP,
    review: ACCEPT,
  })
  const integration = join(h.root, INTEGRATION_WORKTREE_PATH)
  const landing = await simulateLandingConflicts(h.root, {
    // A plan-side file committed before planTip capture that the task checkout also holds untracked makes the real replay refuse to start.
    onPlanMerge: async () => {
      await writeFile(join(integration, "blocker.txt"), "plan\n")
      await sh(integration, "git add blocker.txt && git commit -qm 'chore: plan-side blocker'")
    },
    replay: async (real, cwd, branch, message) => {
      await writeFile(join(cwd, "blocker.txt"), "task\n")
      return real(cwd, branch, message)
    },
  })
  let report: string
  try {
    report = await h.run()
  } finally {
    landing.restore()
  }
  expect(landing.merges()).toBe(1)
  expect(report).toContain("task replay failed")
  expect(report).toContain("untracked working tree files would be overwritten")
  expect(h.api.prompts.some((prompt) => prompt.includes("Resolve the conflict markers"))).toBe(
    false,
  )
  const task = (await loadCheckpoint(h.root, PLAN_SLUG))?.tasks["add-math-functions"]
  expect(task?.stage).toBe("failed")
  expect(task?.failureReason).toStartWith("task replay failed")
})

test("a landing merge Git cannot commit leaves no merge state in the plan checkout", async () => {
  const h = await harness("landing-commit-refused", "true", {
    develop: DEVELOP,
    review: ACCEPT,
  })
  // A signing program that fails, for the task's landing alone: Git stages the merge and records
  // MERGE_HEAD, then cannot write the merge commit.
  const real = mergeModule.mergeBranch
  const merge = spyOn(mergeModule, "mergeBranch").mockImplementation(
    async (cwd, branch, message) => {
      if (!isTaskLandingMerge(message)) {
        return real(cwd, branch, message)
      }
      await gitOk(h.root, ["config", "gpg.program", "false"])
      await gitOk(h.root, ["config", "commit.gpgsign", "true"])
      try {
        return await real(cwd, branch, message)
      } finally {
        await gitOk(h.root, ["config", "commit.gpgsign", "false"])
      }
    },
  )
  let report: string
  try {
    report = await h.run()
  } finally {
    merge.mockRestore()
  }
  expect(report).toContain("task landing failed")
  const integration = join(h.root, INTEGRATION_WORKTREE_PATH)
  expect((await sh(integration, "git rev-parse -q --verify MERGE_HEAD")).code).not.toBe(0)
  expect(await gitOk(integration, ["status", "--porcelain", "--untracked-files=all"])).toBe("")
  const task = (await loadCheckpoint(h.root, PLAN_SLUG))?.tasks["add-math-functions"]
  expect(task?.stage).toBe("failed")
  expect(task?.failureReason).toStartWith("task landing failed")
})

test.each([
  { strategy: "squash" as const, checkout: "base" as const },
  { strategy: "merge" as const, checkout: "base" as const },
  { strategy: "squash" as const, checkout: "task" as const },
  { strategy: "squash" as const, checkout: "completion" as const },
  { strategy: "squash" as const, checkout: "task landing" as const },
  { strategy: "squash" as const, checkout: "landing record" as const },
])(
  "a rewriting hook never runs on the $checkout commit, so a $strategy landing seals the verified tree",
  async ({ strategy, checkout }) => {
    const h = await harness(`rewriting-${checkout.replace(" ", "-")}-hook-${strategy}`, "true", {
      develop: DEVELOP,
      review: ACCEPT,
    })
    h.config.landStrategy = strategy
    // A formatter-style hook that records its run, and rewrites an implementation file and stages
    // it into the one host commit it targets, after the host proved that commit's tree.
    const hooks = join(h.root, ".git", "makina-test-hooks")
    const ran = join(hooks, "ran")
    await mkdir(hooks, { recursive: true })
    const rewrite = `#!/bin/sh\necho "$0" >> '${ran}'\nif ${HOOK_TARGETS[checkout]()}; then\n  echo hooked >> src/mathmod.ts\n  git add src/mathmod.ts\nfi\n`
    await Promise.all(
      ["pre-commit", "pre-merge-commit"].map((hook) =>
        writeFile(join(hooks, hook), rewrite, { mode: 0o755 }),
      ),
    )
    await gitOk(h.root, ["config", "core.hooksPath", hooks])
    const report = await h.run()
    expect(report).toStartWith("completed:")
    expect(await readFile(join(h.root, "src/mathmod.ts"), "utf8")).not.toContain("hooked")
    expect(await pathPresent(ran)).toBe(false)
    expect(await gitOk(h.root, ["status", "--porcelain", "--untracked-files=all"])).toBe("")
    expect(await loadCheckpoint(h.root, PLAN_SLUG)).toMatchObject({ phase: "landed" })
  },
)

test.each([
  {
    strategy: "squash" as const,
    // Git refuses the squash commit after the squash is already staged.
    refuse: (args: string[]) =>
      args.includes("commit") && args.some((arg) => arg.startsWith("chore: land plan ")),
  },
  {
    strategy: "merge" as const,
    // Git stages the merge and records MERGE_HEAD, then refuses the merge commit.
    refuse: (args: string[]) => args.includes("merge") && args.includes("--no-ff"),
  },
])(
  "a refused $strategy base landing is made in the host's own checkout and leaves the base checkout clean at its base",
  async ({ strategy, refuse }) => {
    const h = await harness(`refused-base-landing-${strategy}`, "true", {
      develop: DEVELOP,
      review: ACCEPT,
    })
    h.config.landStrategy = strategy
    const gitModule = await import("@makina/core/git.ts")
    const original = gitModule.gitOk
    const refusedIn: string[] = []
    const stub = spyOn(gitModule, "gitOk").mockImplementation(async (cwd, args, options) => {
      if (!(cwd.endsWith("/landing") && refuse(args))) {
        return original(cwd, args, options)
      }
      refusedIn.push(cwd)
      if (strategy === "merge") {
        const at = args.indexOf("--no-ff") + 1
        await original(cwd, [...args.slice(0, at), "--no-commit", ...args.slice(at)], options)
      }
      throw new Error("simulated base landing refusal")
    })
    let outcome: string
    try {
      // A landing refusal fails the run, whether it settles as a report or a rejection.
      outcome = await h.run().catch((error: unknown) => errorMessage(error))
    } finally {
      stub.mockRestore()
    }
    expect(refusedIn).toHaveLength(1)
    expect(refusedIn).not.toContain(h.root)
    expect(outcome).toContain("simulated base landing refusal")
    const checkpoint = await loadCheckpoint(h.root, PLAN_SLUG)
    expect(checkpoint?.phase).not.toBe("landed")
    expect((await sh(h.root, "git rev-parse -q --verify MERGE_HEAD")).code).not.toBe(0)
    expect(await gitOk(h.root, ["status", "--porcelain", "--untracked-files=all"])).toBe("")
    expect(await revParse(h.root, "HEAD")).toBe(checkpoint?.base ?? "")
    expect(await gitOk(h.root, ["branch", "--list", checkpoint?.planBranch ?? ""])).toContain(
      checkpoint?.planBranch ?? "",
    )
  },
)
