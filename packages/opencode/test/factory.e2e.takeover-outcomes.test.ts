import { expect, spyOn, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { MAX_TAKEOVER_CORRECTIONS } from "@makina/core/taskRetry.ts"
import { failedReport } from "@makina/core/test/developerReport.ts"
import { sh } from "@makina/core/test/execution.ts"
import { STEP_WAIT_MS, within } from "@makina/core/test/timing.ts"
import {
  FACTORY_TEST_TIMEOUT_MS,
  MODELS_REVIEWER_ONLY,
  registerFactoryE2eHooks,
  WHITESPACE_CHECK,
} from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, checkoutOf, DEVELOP, devWork } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

test.each([
  {
    failureKind: "report",
    corrections: MAX_TAKEOVER_CORRECTIONS,
    cause: "Architect takeover failed",
  },
  {
    failureKind: "gate",
    corrections: MAX_TAKEOVER_CORRECTIONS,
    cause: "Repeated identical gate failure",
  },
  {
    failureKind: "session",
    corrections: MAX_TAKEOVER_CORRECTIONS,
    cause: "Architect takeover failed",
  },
])(
  "an unsuccessful architect $failureKind is corrected, then stops without another developer loop",
  async ({ failureKind, corrections, cause }) => {
    const h = await harness(
      `architect-${failureKind}-failure`,
      "bun run checks/verify-mathmod.ts && test -f .architect-ready",
      {
        develop: () =>
          failedReport(
            "Existing API cannot represent the input",
            ["Tried the existing API"],
            ["Missing input fails"],
          ),
        takeover: async ({ prompt, ordinal }) => {
          expect(prompt).toContain("Existing API cannot represent the input")
          await writeFile(join(checkoutOf(prompt), `attempt-${ordinal}`), "tried\n")
          if (failureKind === "session") {
            throw new Error("architect session unavailable")
          }
          if (failureKind === "report") {
            return failedReport(
              "Repair is blocked",
              ["Inspected both failed approaches"],
              ["Required API is unavailable"],
            )
          }
          return devWork(prompt)
        },
        review: ACCEPT,
      },
    )
    h.config.developerRetries = 1
    h.config.agentRetries = 1
    h.config.agentRetryBackoffMs = 1
    expect(await h.run()).toStartWith("failed:")
    expect(
      h.api.created.filter(
        (entry) => String(entry.title).split(" · ")[0] === "Developer: 0101-add-math-functions",
      ),
    ).toHaveLength(1)
    expect(
      h.api.created.filter((entry) => String(entry.title).includes("— takeover · ")),
    ).toHaveLength(1 + corrections)
    const taskCheckpoint = (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks[
      "add-math-functions"
    ]
    expect(taskCheckpoint?.stage).toBe("failed")
    expect(taskCheckpoint?.architectCorrections).toBe(corrections)
    expect(taskCheckpoint?.developerFailures).toHaveLength(2 + corrections)
    expect(taskCheckpoint?.failureReason).toContain(cause)
    expect(h.api.interrupted).toHaveLength(h.api.created.length)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test("a rejected landing milestone cannot invalidate an already-landed task", async () => {
  const h = await harness("landing-notification-error", "true", {
    develop: DEVELOP,
    review: ACCEPT,
  })
  h.api.synthetic = (input) => {
    if ((input.metadata as { stage?: string }).stage === "done") {
      return Promise.reject(new Error("activity transport unavailable"))
    }
    h.api.activity.push(input)
    return Promise.resolve({})
  }
  const report = await h.run()
  expect(report).toStartWith("completed:")
  expect(report).toContain("Activity delivery warning(s): activity transport unavailable")
  expect((await sh(h.root, "git status --porcelain")).output.trim()).toBe("")
  expect(h.api.promptsOf("fake-parent")).toEqual([])
})

test(
  "a configured role model missing from the catalog refuses the run — never substitutes, positive control",
  async () => {
    const h = await harness(
      "present-model",
      "bun run checks/verify-mathmod.ts",
      { develop: DEVELOP, review: ACCEPT },
      { configText: MODELS_REVIEWER_ONLY, modelExists: async () => true },
    )
    const report = await h.run()
    expect(report).toStartWith("completed:")
    expect(h.api.created.length).toBeGreaterThan(0)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

/** Task worktree registrations observed during a run, and the restore of the real Git runner. */
interface RegistrationWatch {
  /** Registrations of a `makina/` branch checkout seen so far. */
  registrations: () => number
  /** The most registrations ever in flight at once. */
  peak: () => number
  restore: () => void
}

/** Count the `makina/` branch worktree registrations in `root` and how many ever overlapped. */
async function watchRegistrations(root: string): Promise<RegistrationWatch> {
  const gitModule = await import("@makina/core/git.ts")
  const original = gitModule.gitOk
  let active = 0
  let peak = 0
  let registrations = 0
  // Forward every argument: commits stream their message through the options' stdin input.
  const stub = spyOn(gitModule, "gitOk").mockImplementation(async (cwd, args, options) => {
    if (
      cwd !== root ||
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
  return {
    registrations: () => registrations,
    peak: () => peak,
    restore: () => stub.mockRestore(),
  }
}

test(
  "role subagents work in parallel; no conversation overlaps, and parallel task workers serialize shared Git worktree registration",
  async () => {
    const both = Promise.withResolvers<void>()
    const checkouts = new Set<string>()
    const h = await harness(
      "parallel-models",
      "true",
      {
        develop: async ({ prompt }) => {
          checkouts.add(checkoutOf(prompt))
          if (checkouts.size === 2) {
            both.resolve()
          }
          await within(both.promise, "both developer checkouts", STEP_WAIT_MS)
          return devWork(prompt)
        },
        review: ACCEPT,
      },
      {
        independent: true,
        configText: `base_branch = "main"\nconcurrency = 2\n\n[models]\nspawn = true\ndeveloper = "test/dev-model"\nreviewer = "test/rev-model"\narchitect = "test/arch-model"\n`,
      },
    )
    h.config.gates.push(WHITESPACE_CHECK)
    const watch = await watchRegistrations(h.root)
    let report: string
    try {
      report = await h.run()
    } finally {
      watch.restore()
    }

    expect(report).toStartWith("completed:")
    expect(watch.registrations()).toBe(2)
    expect(watch.peak()).toBe(1)
    // Two subagents were in flight at the same time...
    expect(h.api.maxConcurrentSessions).toBeGreaterThanOrEqual(2)
    // ...but no single conversation ever answered two prompts at once.
    expect(h.api.maxInFlight).toBe(1)
    const gate = await sh(h.root, "bun run checks/verify-mathmod.ts")
    expect(gate.code).toBe(0)
  },
  FACTORY_TEST_TIMEOUT_MS,
)
