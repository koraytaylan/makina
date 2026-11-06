import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "../src/checkpoint.ts"
import { MAX_TAKEOVER_CORRECTIONS } from "../src/taskRetry.ts"
import { failedReport } from "./developerReport.ts"
import { sh } from "./execution.ts"
import {
  CANCELLATION_POLL_INTERVAL_MS,
  FACTORY_TEST_TIMEOUT_MS,
  MODELS_REVIEWER_ONLY,
  REQUIRED_DELEGATE,
  registerFactoryE2eHooks,
  sleep,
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
        integration: ACCEPT,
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
    integration: ACCEPT,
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
      { develop: DEVELOP, review: ACCEPT, integration: ACCEPT },
      { configText: MODELS_REVIEWER_ONLY, modelExists: async () => true },
    )
    const report = await h.run()
    expect(report).toStartWith("completed:")
    expect(h.api.created.length).toBeGreaterThan(0)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "role subagents work in parallel; no conversation overlaps",
  async () => {
    const h = await harness(
      "parallel-models",
      "true",
      {
        orchestrate: async ({ prompt }) => {
          await sleep(CANCELLATION_POLL_INTERVAL_MS)
          return JSON.stringify({
            role: REQUIRED_DELEGATE.exec(prompt)?.[1] ?? "developer",
            instructions: "Follow the packet.",
          })
        },
        develop: async ({ prompt }) => {
          await sleep(CANCELLATION_POLL_INTERVAL_MS)
          return devWork(prompt)
        },
        review: ACCEPT,
        integration: ACCEPT,
      },
      {
        independent: true,
        configText: `base_branch = "main"\nconcurrency = 2\n\n[models]\nspawn = true\ndeveloper = "test/dev-model"\nreviewer = "test/rev-model"\narchitect = "test/arch-model"\n`,
      },
    )
    h.config.gates.push(WHITESPACE_CHECK)
    const report = await h.run()

    expect(report).toStartWith("completed:")
    // Two subagents were in flight at the same time...
    expect(h.api.maxConcurrentTaskActors).toBeGreaterThanOrEqual(2)
    // ...but no single conversation ever answered two prompts at once.
    expect(h.api.maxInFlight).toBe(1)
    const gate = await sh(h.root, "bun run checks/verify-mathmod.ts")
    expect(gate.code).toBe(0)
  },
  FACTORY_TEST_TIMEOUT_MS,
)
