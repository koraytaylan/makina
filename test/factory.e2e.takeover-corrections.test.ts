import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "../src/checkpoint.ts"
import { MAX_TAKEOVER_CORRECTIONS } from "../src/taskRetry.ts"
import { failedReport } from "./developerReport.ts"
import { PLAN_SLUG } from "./factoryE2eConflictHelpers.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { injectPermanentFailure } from "./factoryE2eProtectedHelpers.ts"
import { ACCEPT, checkoutOf, DEVELOP, devWork, verdictReply } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

test(
  "an architect takeover whose review corrections are exhausted fails the task",
  async () => {
    const h = await harness("takeover-minor-exhausted", "true", {
      develop: DEVELOP,
      review: () =>
        verdictReply("REJECT", [
          { title: "module contract misstates the error", severity: "major" },
        ]),
      takeover: async ({ prompt, ordinal }) => {
        await writeFile(join(checkoutOf(prompt), `pass-${ordinal}`), "another attempt\n")
        return await devWork(prompt).catch(() => "Corrected the finding.")
      },
      integration: ACCEPT,
    })
    h.config.developerRetries = 0
    expect(await h.run()).toStartWith("failed:")
    const task = (await loadCheckpoint(h.root, PLAN_SLUG))?.tasks["add-math-functions"]
    expect(task?.stage).toBe("failed")
    expect(task?.architectCorrections).toBe(MAX_TAKEOVER_CORRECTIONS)
    expect(h.logs.some((entry) => entry.includes("Architect takeover failed at review"))).toBe(true)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "an architect takeover whose report is invalid is corrected instead of failing the task",
  async () => {
    const h = await harness("takeover-invalid-report", "true", {
      develop: () =>
        failedReport("Existing API cannot represent the input", ["Tried it"], ["Input fails"]),
      takeover: async ({ prompt, ordinal }) => {
        const summary = await devWork(prompt)
        if (ordinal > 1) {
          return summary
        }
        // A recovered flake listed under failed makes a COMPLETE report invalid.
        return JSON.stringify({
          status: "COMPLETE",
          summary,
          attempted: ["Ran every gate; the first run crashed, the rerun passed"],
          reason: "",
          failed: ["first gate run: SIGSEGV, passed on rerun"],
        })
      },
      review: ACCEPT,
      integration: ACCEPT,
    })
    h.config.developerRetries = 0
    expect(await h.run()).toStartWith("completed:")
    const task = (await loadCheckpoint(h.root, PLAN_SLUG))?.tasks["add-math-functions"]
    expect(task?.stage).toBe("done")
    expect(task?.architectCorrections).toBe(1)
    expect(task?.developerFailures?.at(-1)?.evidence).toContain(
      "Implementation did not return a valid report",
    )
    expect(h.logs.some((entry) => entry.includes("Architect takeover failed"))).toBe(false)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "an architect takeover corrects a gate deadline instead of failing the task",
  async () => {
    const h = await harness("takeover-gate-deadline", "true", {
      develop: async ({ task, prompt }) => {
        if (task === "0101-add-math-functions") {
          return failedReport("Existing API cannot represent the input", ["Tried it"], ["Fails"])
        }
        await writeFile(join(checkoutOf(prompt), ".gate-magic"), "ok")
        return devWork(prompt)
      },
      takeover: async ({ prompt, ordinal }) => {
        if (ordinal > 1) {
          await writeFile(join(checkoutOf(prompt), ".gate-magic"), "ok")
        }
        return devWork(prompt)
      },
      review: ACCEPT,
      integration: ACCEPT,
    })
    h.config.developerRetries = 0
    const deadlineMs = 500
    h.config.gates = [
      {
        name: "hung-until-ready",
        command: "test -f .gate-magic || sleep 60",
        timeoutMs: deadlineMs,
        scope: "task",
      },
    ]
    expect(await h.run()).toStartWith("completed:")
    const record = (await loadCheckpoint(h.root, PLAN_SLUG))?.tasks["add-math-functions"]
    expect(record?.stage).toBe("done")
    expect(record?.architectCorrections).toBe(1)
    expect(record?.developerFailures?.at(-1)?.evidence).toContain("Gate execution deadline reached")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "an architect takeover corrects a permanent provider rejection instead of failing the task",
  async () => {
    const h = await harness("takeover-provider-rejection", "true", {
      develop: ({ task, prompt }) => {
        if (task === "0101-add-math-functions") {
          return failedReport("Existing API cannot represent the input", ["Tried it"], ["Fails"])
        }
        return devWork(prompt)
      },
      takeover: ({ prompt }) => devWork(prompt),
      review: ACCEPT,
      integration: ACCEPT,
    })
    h.config.developerRetries = 0
    // Fake session ids number the created sessions from child-1; the rejection
    // must follow the prompt, or the pre-prompt baseline already holds it.
    const firstTakeover = (sessionId: string): boolean =>
      h.api.promptsOf(sessionId).length > 0 &&
      sessionId ===
        `child-${h.api.created.findIndex((entry) => String(entry.title).includes("— takeover · ")) + 1}`
    const stub = injectPermanentFailure(h.api, firstTakeover)
    try {
      expect(await h.run()).toStartWith("completed:")
    } finally {
      stub.mockRestore()
    }
    const record = (await loadCheckpoint(h.root, PLAN_SLUG))?.tasks["add-math-functions"]
    expect(record?.stage).toBe("done")
    expect(record?.architectCorrections).toBe(1)
    expect(record?.developerFailures?.at(-1)?.evidence).toContain("provider.invalid-request")
  },
  FACTORY_TEST_TIMEOUT_MS,
)
