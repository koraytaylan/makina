import { expect, spyOn, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { loadPlan } from "@makina/core/plan.ts"
import { failedReport } from "@makina/core/test/developerReport.ts"
import { sh } from "@makina/core/test/execution.ts"
import {
  FACTORY_TEST_TIMEOUT_MS,
  registerFactoryE2eHooks,
  WHITESPACE_CHECK,
} from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import {
  ACCEPT,
  architectCatalogLine,
  checkoutOf,
  DEVELOP,
  devWork,
  verdictReply,
} from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

test("parallel task workers serialize shared Git worktree registration", async () => {
  const h = await harness(
    "serialized-worktrees",
    "true",
    { develop: DEVELOP, review: ACCEPT },
    { independent: true },
  )
  h.config.concurrency = 2
  const gitModule = await import("@makina/core/git.ts")
  const original = gitModule.gitOk
  let active = 0
  let peak = 0
  let registrations = 0
  // Forward every argument: commits stream their message through the options' stdin input.
  const stub = spyOn(gitModule, "gitOk").mockImplementation(async (cwd, args, options) => {
    if (
      cwd !== h.root ||
      args[0] !== "worktree" ||
      args[1] !== "add" ||
      !args.some((arg) => arg.startsWith("makina/"))
    ) {
      return original(cwd, args, options)
    }
    registrations += 1
    active += 1
    peak = Math.max(peak, active)
    try {
      return await original(cwd, args, options)
    } finally {
      active -= 1
    }
  })
  try {
    expect(await h.run()).toStartWith("completed:")
    expect(registrations).toBe(2)
    expect(peak).toBe(1)
  } finally {
    stub.mockRestore()
  }
})

test("parallel conflicts are replayed and staged by the host without losing task records", async () => {
  const h = await harness(
    "conflict-replay",
    "true",
    {
      develop: async ({ prompt }) => {
        const reply = await devWork(prompt)
        await writeFile(
          join(checkoutOf(prompt), "bun.lock"),
          `# ${(prompt.includes("0101-") && "mathmod") || "mathops"}\n`,
        )
        return reply
      },
      review: ACCEPT,
      resolve: async ({ prompt }) => {
        await writeFile(join(checkoutOf(prompt), "bun.lock"), "# mathmod and mathops\n")
        return "Resolved without git writes."
      },
    },
    { secondTask: true, independent: true, configText: 'base_branch = "main"\nconcurrency = 2\n' },
  )
  h.config.gates.push(WHITESPACE_CHECK)
  expect(await h.run()).toStartWith("completed:")
  expect(h.api.prompts.some((prompt) => prompt.includes("Resolve the conflict markers"))).toBe(true)
  expect(
    h.api.created.some(
      (entry) =>
        String(entry.title).startsWith("Developer: 010") &&
        String(entry.title).includes("— conflict resolution · "),
    ),
  ).toBe(true)
  const plan = await loadPlan(join(h.root, "docs/plans/0001-add-math-module"))
  expect(plan.tasks.every((task) => task.status === "done" && task.mergedAs !== "")).toBe(true)
  expect((await sh(h.root, "git status --porcelain")).output.trim()).toBe("")
})

test(
  "a lost reviewer during conflict replay restarts only the replay review",
  async () => {
    let lost = false
    const h = await harness(
      "conflict-replay-lost-reviewer",
      "true",
      {
        develop: async ({ prompt }) => {
          const reply = await devWork(prompt)
          await writeFile(
            join(checkoutOf(prompt), "bun.lock"),
            `# ${(prompt.includes("0101-") && "mathmod") || "mathops"}\n`,
          )
          return reply
        },
        // A task's second review only happens after its landing conflict was resolved.
        review: ({ ordinal }) => {
          if (ordinal === 2 && !lost) {
            lost = true
            throw new Error("Session.NotFoundError: replay reviewer deleted")
          }
          return verdictReply("ACCEPT")
        },
        resolve: async ({ prompt }) => {
          await writeFile(join(checkoutOf(prompt), "bun.lock"), "# mathmod and mathops\n")
          return "Resolved without git writes."
        },
      },
      {
        secondTask: true,
        independent: true,
        configText: 'base_branch = "main"\nconcurrency = 2\n',
      },
    )
    h.config.gates.push(WHITESPACE_CHECK)
    expect(await h.run()).toStartWith("completed:")
    expect(lost).toBe(true)
    const tasks = Object.values((await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks ?? {})
    expect(tasks.map((task) => task.transientRetries).sort()).toEqual([0, 1])
    expect(tasks.every((task) => task.stage === "done")).toBe(true)
    expect(h.logs.some((line) => line.includes("Task checkout changed after review"))).toBe(false)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test.each(["report", "markers"])(
  "a failed conflict %s carries its diagnostics to the architect",
  async (failureKind) => {
    const h = await harness(
      `conflict-${failureKind}-history`,
      "true",
      {
        develop: async ({ prompt }) => {
          const reply = await devWork(prompt)
          await writeFile(
            join(checkoutOf(prompt), "bun.lock"),
            `# ${(prompt.includes("0101-") && "mathmod") || "mathops"}\n`,
          )
          return reply
        },
        review: ACCEPT,
        resolve: async ({ prompt, ordinal }) => {
          if (ordinal <= ((failureKind === "report" && 1) || 2)) {
            if (failureKind === "report") {
              return failedReport(
                "Cannot reconcile the headings",
                ["Inspected both headings"],
                ["Conflicting bun.lock headings remain"],
              )
            }
            return "Claimed to fix it but left the markers."
          }
          expect(prompt).toContain("Address this task yourself")
          expect(prompt).toContain(architectCatalogLine(prompt, h.plan, h.config))
          expect(prompt).toContain(
            (failureKind === "report" && "Cannot reconcile the headings") ||
              "Unresolved conflict markers remain in: bun.lock",
          )
          await writeFile(join(checkoutOf(prompt), "bun.lock"), "# mathmod and mathops\n")
          return "Resolved both headings; proof passes."
        },
      },
      {
        secondTask: true,
        independent: true,
        configText: 'base_branch = "main"\nconcurrency = 2\n',
      },
    )
    h.config.gates.push(WHITESPACE_CHECK)
    h.config.developerRetries = 1
    expect(await h.run()).toStartWith("completed:")
    expect(
      h.api.created.filter(
        (entry) =>
          String(entry.title).startsWith("Architect:") &&
          String(entry.title).includes("— conflict resolution · "),
      ),
    ).toHaveLength(1)
    expect(await Bun.file(join(h.root, "bun.lock")).text()).toBe("# mathmod and mathops\n")
    expect(h.api.interrupted).toHaveLength(h.api.created.length)
  },
  FACTORY_TEST_TIMEOUT_MS,
)
