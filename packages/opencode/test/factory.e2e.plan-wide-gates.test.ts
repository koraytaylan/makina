import { expect, spyOn, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { buildDirectory, SCRATCH_PREFIX, shellQuote } from "@makina/core/execution.ts"
import { failureBlocker } from "@makina/core/factoryStop.ts"
import { runGates } from "@makina/core/gates.ts"
import { noop } from "@makina/core/noop.ts"
import { architectTaskChecks } from "@makina/core/planChecks.ts"
import {
  freshBudget,
  MAX_JUDGED_SELF_REPAIRS,
  refillOnProgress,
  runBlockerFingerprint,
} from "@makina/core/selfRepair.ts"
import { failedReport } from "@makina/core/test/developerReport.ts"
import { sh } from "@makina/core/test/execution.ts"
import { required } from "@makina/core/test/required.ts"
import {
  FACTORY_TEST_TIMEOUT_MS,
  HOURS_LONG_PROOF_MS,
  IMPLEMENTING_ARCHITECT_RULES,
  registerFactoryE2eHooks,
  roots,
} from "./factoryE2eFixtures.ts"
import { type Harness, harness } from "./factoryE2eHarness.ts"
import { ACCEPT, checkoutOf, DEVELOP, devWork, verdictReply } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

/** The checkouts one gate ran in, read from the host's own gate log. */
function gateWorktrees(logs: string[], gate: string): string[] {
  return logs
    .filter((line) => line.includes(`gate '${gate}': started`))
    .map((line) => line.slice(line.indexOf("started in ") + "started in ".length))
}

/** A reviewer's ACCEPT in a block that does not parse, which its format correction then restates. */
const MALFORMED_ACCEPT = verdictReply("ACCEPT").replace("}", ",}")

/** A reviewer that rejects once, then accepts. */
const REVIEW_ONCE = ({ ordinal }: { ordinal: number }) =>
  ordinal === 1
    ? verdictReply("REJECT", [{ title: "add task comment", fix: "Add a comment" }])
    : verdictReply("ACCEPT")

/** A two-task run whose repo-wide gate `heavy` is the plan tier's, with one rejected review. */
async function repoWideGateRun(): Promise<{ h: Harness; report: string }> {
  const h = await harness(
    "integration-only-gates",
    "bun run checks/verify-mathmod.ts",
    {
      develop: DEVELOP,
      review: REVIEW_ONCE,
    },
    { secondTask: true },
  )
  h.config.gates.push({
    name: "heavy",
    command: "bun run checks/verify-mathops.ts",
    inputs: ["src/**", "checks/**"],
  })
  return { h, report: await h.run() }
}

test(
  "a repo-wide gate judges the plan branch once at the end, never a task's worktree, and a task review's evidence names it as the plan tier's, never a finding against the task",
  async () => {
    const { h, report } = await repoWideGateRun()
    expect(report).toStartWith("completed:")
    // The repo-wide gate judges the plan branch, so it never runs in a task's worktree.
    const worktrees = gateWorktrees(h.logs, "heavy")
    expect(worktrees.length).toBeGreaterThan(0)
    for (const worktree of worktrees) {
      expect(worktree).toContain("/wt/plan")
    }
    // A developer's catalog holds the task tier alone; the repo-wide gate is not offered.
    const developers = h.api.prompts.filter((text) =>
      text.startsWith("You are the factory developer"),
    )
    expect(developers.length).toBeGreaterThan(0)
    for (const prompt of developers) {
      expect(prompt).not.toContain('"name":"heavy"')
    }
    const finalGates = h.logs.findIndex((line) => line.includes("final plan gates"))
    expect(finalGates).toBeGreaterThan(-1)
    // The repo-wide gate runs once, on the combined plan tree, after every task landed.
    expect(
      h.logs.slice(finalGates).filter((line) => line.includes("gate 'heavy': started")),
    ).toHaveLength(1)
    expect(
      h.api.created.some((role) => String(role.title).startsWith("Reviewer: integration review")),
    ).toBe(false)
    const isArchitect = (role: { title?: unknown }): boolean =>
      String(role.title).startsWith("Architect:")
    for (const role of h.api.created.filter(isArchitect)) {
      expect(role.permissions).toEqual(IMPLEMENTING_ARCHITECT_RULES)
    }
    for (const role of h.api.created.filter((candidate) => !isArchitect(candidate))) {
      expect(role.permissions).toContainEqual({ action: "shell", resource: "*", effect: "deny" })
      expect(role.permissions).toContainEqual({ action: "*", resource: "*", effect: "deny" })
    }
    expect(h.api.prompts).toContainEqual(expect.stringContaining("# Host task gate evidence"))
    const reviews = h.api.prompts.filter((text) => text.includes("# Host task gate evidence"))
    expect(reviews.length).toBeGreaterThan(0)
    for (const prompt of reviews) {
      expect(prompt).toContain("The plan's repo-wide gates ('heavy'")
      expect(prompt).toContain("is never a finding against this task")
    }
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a final gate keeps the same repair budget across scratch paths and line numbers until a different diagnostic appears",
  async () => {
    const h = await harness("final-gate-scratch", "true", { develop: DEVELOP, review: ACCEPT })
    h.config.planGateSeconds = 0
    h.config.gateCorrections = 0
    const diagnostic = `${h.root}.diagnostic`
    roots.push(diagnostic)
    h.config.gates.push({
      name: "suite",
      command: `printf '%s/' "$TMPDIR"; cat ${shellQuote(diagnostic)}; exit 1`,
    })
    const budget = freshBudget()
    const fail = async (message: string) => {
      await writeFile(diagnostic, message)
      const report = await h.run()
      expect(report).toContain("final plan gate suite failed")
      const checkpoint = required(await loadCheckpoint(h.root, h.plan.slug), "failed run")
      const blocker = required(failureBlocker(checkpoint), "repair blocker")
      expect(blocker).toContain(
        join(buildDirectory(checkpoint.integrationWorktree), SCRATCH_PREFIX),
      )
      expect(blocker).toContain(message)
      expect(blocker).toContain("Second attempt")
      refillOnProgress(budget, 0, runBlockerFingerprint(checkpoint, blocker))
      return blocker
    }
    const first = await fail("lint.ts:12")
    budget.judged = MAX_JUDGED_SELF_REPAIRS
    expect(await fail("lint.ts:81")).not.toBe(first)
    expect(budget.judged).toBe(MAX_JUDGED_SELF_REPAIRS)
    expect(budget.sameBlockerRuns).toBe(2)
    await fail("tests.ts:81")
    expect(budget.judged).toBe(0)
    expect(budget.newBlockerRefills).toBe(1)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "one failed final sweep names every failing plan gate and reports their output",
  async () => {
    const h = await harness("every-final-failure", "bun run checks/verify-mathmod.ts", {
      develop: DEVELOP,
      review: ACCEPT,
    })
    h.config.gates.push(
      { name: "first-red", command: "echo first-red-diagnostic; exit 1" },
      { name: "green", command: "true" },
      { name: "second-red", command: "echo second-red-diagnostic; exit 1" },
    )
    const report = await h.run()
    expect(report).toStartWith(
      "failed: final plan gates did not pass (2 final plan gates failed: first-red, second-red)",
    )
    expect(report).toContain("Failing gate output:\ngate 'first-red'")
    expect(report).toContain("first-red-diagnostic")
    expect(report).toContain("second-red-diagnostic")
    const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
    expect(checkpoint?.phase).toBe("failed")
    expect(checkpoint?.failureReason).toBe("2 final plan gates failed: first-red, second-red")
    // The automatic repair's blocker carries the gates' own output, not only their names.
    expect(checkpoint?.failureEvidence).toContain("first-red-diagnostic")
    const blocker = checkpoint && failureBlocker(checkpoint)
    expect(blocker).toStartWith(
      "2 final plan gates failed: first-red, second-red\nFailing gate output:\n",
    )
    expect(blocker).toContain("second-red-diagnostic")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a repo-wide gate a role proved on the task checkout reaches the task review as host evidence",
  async () => {
    const h = await harness("role-proved-plan-gate", "bun run checks/verify-mathmod.ts", {
      develop: async ({ prompt }) => {
        const report = await devWork(prompt)
        const task = h.plan.tasks.find((candidate) => prompt.includes(`# Task ${candidate.file}`))
        if (task?.file === "0101-add-math-functions") {
          // What `makina_verify` does for an architect requesting the repo-wide gate by name.
          const gates = architectTaskChecks(h.plan, task, h.config).filter(
            (gate) => gate.name === "heavy",
          )
          await runGates(gates, checkoutOf(prompt), noop, { rejectCheckoutChanges: true })
        }
        return report
      },
      review: ACCEPT,
    })
    h.config.gates.push({ name: "heavy", command: "bun run checks/verify-mathmod.ts # repo-wide" })
    expect(await h.run()).toStartWith("completed:")
    const reviews = h.api.prompts.filter((text) => text.includes("# Host task gate evidence"))
    const proved = reviews.filter((text) => text.includes("# Task 0101-add-math-functions"))
    expect(proved.length).toBeGreaterThan(0)
    for (const prompt of proved) {
      expect(prompt).toContain("Repo-wide gates a role already proved on this exact checkout")
      expect(prompt).toContain("gate 'heavy' (bun run checks/verify-mathmod.ts # repo-wide)")
    }
    // The repo-wide gate itself never ran in a task's worktree.
    for (const worktree of gateWorktrees(h.logs, "heavy")) {
      expect(worktree).toContain("/wt/plan")
    }
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "hours-long reviewer and architect turns survive observation retries and still require acceptance before landing",
  async () => {
    const h = await harness(
      "hours-long-reviews",
      "bun run checks/verify-mathmod.ts",
      {
        // The first task's developer fails, so an architect takes the task over and turns too.
        develop: ({ task, prompt }) => {
          if (task === "0101-add-math-functions") {
            return failedReport("Proof is blocked", ["Ran proof"], ["Proof exits 1"])
          }
          return devWork(prompt)
        },
        takeover: ({ prompt }) => devWork(prompt),
        review: ({ ordinal }) => {
          if (ordinal === 1) {
            return MALFORMED_ACCEPT
          }
          return verdictReply("ACCEPT")
        },
        integration: ({ ordinal }) => {
          if (ordinal === 1) {
            return MALFORMED_ACCEPT
          }
          return verdictReply("ACCEPT")
        },
      },
      { secondTask: true },
    )
    h.config.developerRetries = 0
    let now = Date.now()
    const clock = spyOn(Date, "now").mockImplementation(() => now)
    const observed = new Set<string>()
    const wait = h.api.wait.bind(h.api)
    h.api.wait = (input) => {
      const title = String(
        h.api.created.find((_entry, index) => input.sessionID === `child-${index + 1}`)?.title,
      )
      if (
        (title.startsWith("Reviewer:") || title.startsWith("Architect:")) &&
        h.api.promptsOf(input.sessionID).length > 0 &&
        !observed.has(input.sessionID)
      ) {
        observed.add(input.sessionID)
        now += HOURS_LONG_PROOF_MS
        return Promise.reject(new Error("temporary observation failure after a long proof"))
      }
      return wait(input)
    }
    try {
      expect(await h.run()).toStartWith("completed:")
    } finally {
      clock.mockRestore()
    }
    const reviewers = h.api.created.filter((entry) => String(entry.title).startsWith("Reviewer:"))
    const architects = h.api.created.filter((entry) => String(entry.title).startsWith("Architect:"))
    expect(architects.length).toBeGreaterThan(0)
    expect(observed.size).toBe(reviewers.length + architects.length)
    expect(
      h.api.prompts.filter((text) => text.startsWith("Your reply was not a valid verdict")),
    ).toHaveLength(reviewers.length)
    expect(h.api.interrupted).toHaveLength(h.api.created.length)
    expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.phase).toBe("landed")
    expect((await sh(h.root, "bun run checks/verify-mathmod.ts")).code).toBe(0)
    expect((await sh(h.root, "bun run checks/verify-mathops.ts")).code).toBe(0)
  },
  FACTORY_TEST_TIMEOUT_MS,
)
