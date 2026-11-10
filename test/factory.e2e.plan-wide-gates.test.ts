import { expect, spyOn, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "../src/checkpoint.ts"
import { runGates } from "../src/gates.ts"
import { noop } from "../src/noop.ts"
import { architectTaskChecks } from "../src/planChecks.ts"
import { sh } from "./execution.ts"
import {
  FACTORY_TEST_TIMEOUT_MS,
  HOURS_LONG_PROOF_MS,
  IMPLEMENTING_ARCHITECT_RULES,
  INTEGRATION_REVIEWER_RULES,
  REQUIRED_DELEGATE,
  registerFactoryE2eHooks,
} from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, checkoutOf, DEVELOP, devWork, verdictReply } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

/** The checkouts one gate ran in, read from the host's own gate log. */
function gateWorktrees(logs: string[], gate: string): string[] {
  return logs
    .filter((line) => line.includes(`gate '${gate}': started`))
    .map((line) => line.slice(line.indexOf("started in ") + "started in ".length))
}

/** A reviewer that rejects once, then accepts. */
const REVIEW_ONCE = ({ ordinal }: { ordinal: number }) =>
  ordinal === 1
    ? verdictReply("REJECT", [{ title: "add task comment", fix: "Add a comment" }])
    : verdictReply("ACCEPT")

/** An integration reviewer that rejects once, then accepts. */
const INTEGRATION_ONCE = ({ ordinal }: { ordinal: number }) =>
  ordinal === 1
    ? verdictReply("REJECT", [{ title: "clarify README", fix: "Clarify the README" }])
    : verdictReply("ACCEPT")

test(
  "a repo-wide gate judges the plan branch at integration, never a task's worktree",
  async () => {
    const h = await harness("integration-only-gates", "bun run checks/verify-mathmod.ts", {
      develop: DEVELOP,
      review: REVIEW_ONCE,
      integration: INTEGRATION_ONCE,
      integrationFix: async ({ prompt }) => {
        await writeFile(join(checkoutOf(prompt), "README.md"), "# Verified math module\n")
        return "Clarified the README without changing proof inputs."
      },
    })
    h.config.gates.push({
      name: "heavy",
      command: "bun run checks/verify-mathops.ts",
      inputs: ["src/**", "checks/**"],
    })
    expect(await h.run()).toStartWith("completed:")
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
    const integration = h.logs.findIndex((line) => line.includes("starting integration gates"))
    expect(integration).toBeGreaterThan(-1)
    const integrationLogs = h.logs.slice(integration)
    // Task proofs belong to their own checkouts; the integration proves once and reuses it.
    expect(integrationLogs.filter((line) => line.includes("gate 'heavy': started"))).toHaveLength(1)
    expect(integrationLogs).toContainEqual(
      expect.stringContaining("gate 'heavy': reused host proof"),
    )
    expect(
      h.api.created.some((role) => String(role.title).startsWith("Architect: integration review")),
    ).toBe(true)
    for (const role of h.api.created) {
      const title = String(role.title)
      if (title.startsWith("Architect: integration review")) {
        // Integration reviewers verify like architects but may never edit, delegate or start
        // lifecycle runs, and reach nothing outside their checkout but OpenCode's saved tool outputs.
        expect(role.permissions).toEqual(INTEGRATION_REVIEWER_RULES)
      } else if (title.startsWith("Architect:")) {
        expect(role.permissions).toEqual(IMPLEMENTING_ARCHITECT_RULES)
      } else {
        expect(role.permissions).toContainEqual({
          action: "shell",
          resource: "*",
          effect: "deny",
        })
        expect(role.permissions).toContainEqual({ action: "*", resource: "*", effect: "deny" })
      }
    }
    expect(h.api.prompts).toContainEqual(expect.stringContaining("# Host task gate evidence"))
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a task review's evidence names the plan's repo-wide gates as the plan tier's, never a finding against the task",
  async () => {
    const h = await harness("plan-tier-named-in-evidence", "bun run checks/verify-mathmod.ts", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    h.config.gates.push({ name: "heavy", command: "bun run checks/verify-mathops.ts" })
    expect(await h.run()).toStartWith("completed:")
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
      integration: ACCEPT,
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
    const h = await harness("hours-long-reviews", "bun run checks/verify-mathmod.ts", {
      orchestrate: ({ ordinal, prompt }) => {
        let choice5: string
        if (ordinal === 1) {
          choice5 = "architect"
        } else {
          choice5 = REQUIRED_DELEGATE.exec(prompt)?.[1] ?? "developer"
        }
        return JSON.stringify({
          role: choice5,
          instructions: "Follow the approved packet and prove the actual result.",
        })
      },
      architect: () => "Implement the approved API and run its proof.",
      develop: DEVELOP,
      review: ({ ordinal }) => {
        if (ordinal === 1) {
          return "Invalid verdict"
        }
        return verdictReply("ACCEPT")
      },
      integration: ({ ordinal }) => {
        if (ordinal === 1) {
          return "Invalid verdict"
        }
        return verdictReply("ACCEPT")
      },
    })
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
    expect(observed.size).toBe(reviewers.length + architects.length)
    expect(
      h.api.prompts.filter((text) => text.startsWith("Your reply was not a valid verdict")),
    ).toHaveLength(reviewers.length + 1)
    expect(h.api.interrupted).toHaveLength(h.api.created.length)
    expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.phase).toBe("landed")
    expect((await sh(h.root, "bun run checks/verify-mathmod.ts")).code).toBe(0)
    expect((await sh(h.root, "bun run checks/verify-mathops.ts")).code).toBe(0)
  },
  FACTORY_TEST_TIMEOUT_MS,
)
