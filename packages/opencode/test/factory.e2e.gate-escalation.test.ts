import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import {
  FACTORY_TEST_TIMEOUT_MS,
  REPEATED_GATE_ATTEMPTS_WITH_ARCHITECT,
  registerFactoryE2eHooks,
} from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, checkoutOf, DEVELOP, devWork } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

test(
  "malformed reports and unavailable diagnostics are retained for the next worker",
  async () => {
    const h = await harness(
      "invalid-developer-report",
      "bun run checks/verify-mathmod.ts && test -f .gate-magic",
      {
        develop: async ({ task, ordinal, prompt }) => {
          if (task !== "0101-add-math-functions") {
            return devWork(prompt)
          }
          if (ordinal === 1) {
            return '{"status":"COMPLETE"}'
          }
          if (ordinal === 2) {
            return devWork(prompt)
          }
          expect(prompt).toContain('Worker report and diagnosis:\n{"status":"COMPLETE"}')
          expect(prompt).toContain("Failure diagnosis unavailable:")
          expect(prompt).toContain("diagnosis transport failed")
          await writeFile(join(checkoutOf(prompt), ".gate-magic"), "ok")
          return devWork(prompt)
        },
        diagnose: () => {
          throw new Error("diagnosis transport failed")
        },
        review: ACCEPT,
      },
    )
    h.config.agentRetries = 1
    h.config.agentRetryBackoffMs = 1
    h.config.gateCorrections = 0
    expect(await h.run()).toStartWith("completed:")
    expect(h.api.created.some((entry) => String(entry.title).includes("— takeover · "))).toBe(false)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "identical gate failure escalates after one corrective pass and stops at an architect that changed nothing",
  async () => {
    const h = await harness("repeated-baseline", "echo baseline-defect; exit 1", {
      develop: DEVELOP,
      review: ACCEPT,
    })
    h.config.gateCorrections = 0
    const report = await h.run()
    expect(report).toContain("Repeated identical gate failure")
    const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
    const task = checkpoint?.tasks["add-math-functions"]
    expect(task?.stage).toBe("failed")
    expect(task?.gateAttempts).toBe(REPEATED_GATE_ATTEMPTS_WITH_ARCHITECT)
    expect(task?.failureReason).toContain("No further architect was started")
    expect(task?.gateFailureFingerprint).toBeDefined()
    expect(
      h.api.created.filter(
        (entry) => String(entry.title).split(" · ")[0] === "Developer: 0101-add-math-functions",
      ),
    ).toHaveLength(2)
    expect(
      h.api.created.filter((entry) => String(entry.title).startsWith("Architect:")),
    ).toHaveLength(1)
    expect(task?.landingOid).toBeUndefined()
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a gate deadline reaches the architect without spawning another developer, and stops when it changes nothing",
  async () => {
    const h = await harness("gate-deadline", "true", {
      develop: DEVELOP,
      review: ACCEPT,
    })
    const deadlineMs = 50
    h.config.gates = [{ name: "hung", command: "sleep 60", timeoutMs: deadlineMs, scope: "task" }]
    expect(await h.run()).toContain("Gate execution deadline reached")
    expect(
      h.api.created.filter(
        (entry) => String(entry.title).split(" · ")[0] === "Developer: 0101-add-math-functions",
      ),
    ).toHaveLength(1)
    expect(
      (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks["add-math-functions"],
    ).toMatchObject({
      stage: "failed",
      gateAttempts: 2,
    })
    expect(
      h.api.created.filter((entry) => String(entry.title).startsWith("Architect:")),
    ).toHaveLength(1)
  },
  FACTORY_TEST_TIMEOUT_MS,
)
