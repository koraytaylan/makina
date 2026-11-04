import { expect, spyOn, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "../src/checkpoint.ts"
import { requestStop } from "../src/checkpointStop.ts"
import { errorMessage } from "../src/errorMessage.ts"
import { gitOk } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import { sh } from "./execution.ts"
import {
  HOOK_TARGETS,
  INTEGRATION_WORKTREE_PATH,
  INTERRUPT_WAIT,
  MAX_MERGE_ATTEMPTS,
  MERGES_BEFORE_INTERRUPTION,
  PLAN_SLUG,
  simulateLandingConflicts,
} from "./factoryE2eConflictHelpers.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, DEVELOP } from "./factoryE2eScripts.ts"
import { pollUntil } from "./timing.ts"

registerFactoryE2eHooks()

test("repeated landing conflicts exhaust the persisted merge budget and fail closed", async () => {
  const h = await harness("merge-budget", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  const landing = await simulateLandingConflicts(h.root)
  try {
    expect(await h.run()).toContain("landing exhausted its merge budget")
  } finally {
    landing.restore()
  }
  expect(landing.merges()).toBe(MAX_MERGE_ATTEMPTS)
  const task = (await loadCheckpoint(h.root, PLAN_SLUG))?.tasks["add-math-functions"]
  expect(task?.stage).toBe("failed")
  expect(task?.mergeAttempts).toBe(MAX_MERGE_ATTEMPTS)
  expect(task?.failureReason).toBe("landing exhausted its merge budget")
  expect(h.logs.some((line) => line.includes("refilled"))).toBe(false)
})

test(
  "a resumed landing spends only the merge budget left before its interruption",
  async () => {
    const h = await harness("merge-budget-resume", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    const landing = await simulateLandingConflicts(h.root, {
      onPlanMerge: async (count) => {
        if (count !== MERGES_BEFORE_INTERRUPTION) {
          return
        }
        const interrupted = h.api.interrupted.length
        await requestStop(h.root, PLAN_SLUG, "dashboard")
        await pollUntil(() => h.api.interrupted.length > interrupted, INTERRUPT_WAIT)
        throw new Error("simulated interruption during landing")
      },
    })
    try {
      expect(await h.run()).toStartWith("stopped safely:")
      const stopped = (await loadCheckpoint(h.root, PLAN_SLUG))?.tasks["add-math-functions"]
      expect(stopped?.stage).toBe("land")
      expect(stopped?.mergeAttempts).toBe(MERGES_BEFORE_INTERRUPTION)
      expect(await h.run()).toContain("landing exhausted its merge budget")
    } finally {
      landing.restore()
    }
    expect(landing.merges()).toBe(MAX_MERGE_ATTEMPTS)
    const task = (await loadCheckpoint(h.root, PLAN_SLUG))?.tasks["add-math-functions"]
    expect(task?.mergeAttempts).toBe(MAX_MERGE_ATTEMPTS)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test("a replay merge Git refuses without conflicts fails closed instead of spawning a resolver", async () => {
  const h = await harness("replay-refused", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  const integration = join(h.root, INTEGRATION_WORKTREE_PATH)
  const landing = await simulateLandingConflicts(h.root, {
    // A plan-side file the task checkout holds untracked makes the real replay refuse to start.
    replay: async (real, cwd, branch, message) => {
      await writeFile(join(integration, "blocker.txt"), "plan\n")
      await sh(integration, "git add blocker.txt && git commit -qm 'chore: plan-side blocker'")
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

test("a landing merge a hook refuses to commit leaves no merge state in the plan checkout", async () => {
  const h = await harness("landing-hook-refused", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  // A repository-local hooks directory whose pre-merge-commit hook rejects every merge commit.
  const hooks = join(h.root, ".git", "makina-test-hooks")
  await mkdir(hooks, { recursive: true })
  await writeFile(
    join(hooks, "pre-merge-commit"),
    "#!/bin/sh\necho 'merge commits are refused' >&2\nexit 1\n",
    { mode: 0o755 },
  )
  await gitOk(h.root, ["config", "core.hooksPath", hooks])
  const report = await h.run()
  expect(report).toContain("task landing failed")
  expect(report).toContain("merge commits are refused")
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
])(
  "a rewriting hook on the $checkout commit cannot change the verified tree a $strategy landing seals",
  async ({ strategy, checkout }) => {
    const h = await harness(`rewriting-${checkout}-hook-${strategy}`, "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    h.config.landStrategy = strategy
    // A formatter-style hook that rewrites an implementation file and stages it into the one
    // host commit it targets, after the host proved that commit's tree.
    const hooks = join(h.root, ".git", "makina-test-hooks")
    await mkdir(hooks, { recursive: true })
    const rewrite = `#!/bin/sh\nif ${HOOK_TARGETS[checkout](h.root)}; then\n  echo hooked >> src/mathmod.ts\n  git add src/mathmod.ts\nfi\n`
    await Promise.all(
      ["pre-commit", "pre-merge-commit"].map((hook) =>
        writeFile(join(hooks, hook), rewrite, { mode: 0o755 }),
      ),
    )
    await gitOk(h.root, ["config", "core.hooksPath", hooks])
    const report = await h.run()
    expect(report).toStartWith("completed:")
    expect(await readFile(join(h.root, "src/mathmod.ts"), "utf8")).not.toContain("hooked")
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
  "a refused $strategy base landing leaves the base checkout clean at its base",
  async ({ strategy, refuse }) => {
    const h = await harness(`refused-base-landing-${strategy}`, "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    h.config.landStrategy = strategy
    const gitModule = await import("../src/git.ts")
    const original = gitModule.gitOk
    let refused = 0
    const stub = spyOn(gitModule, "gitOk").mockImplementation(async (cwd, args, options) => {
      if (cwd !== h.root || !refuse(args)) {
        return original(cwd, args, options)
      }
      refused += 1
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
    expect(refused).toBe(1)
    expect(outcome).toContain("simulated base landing refusal")
    const checkpoint = await loadCheckpoint(h.root, PLAN_SLUG)
    expect(checkpoint?.phase).not.toBe("landed")
    expect((await sh(h.root, "git rev-parse -q --verify MERGE_HEAD")).code).not.toBe(0)
    expect(await gitOk(h.root, ["status", "--porcelain", "--untracked-files=all"])).toBe("")
    expect(await revParse(h.root, "HEAD")).toBe(checkpoint?.base ?? "")
  },
)
