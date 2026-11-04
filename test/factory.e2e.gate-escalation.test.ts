import { expect, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "../src/checkpoint.ts"
import { MAX_TAKEOVER_CORRECTIONS } from "../src/taskRetry.ts"
import {
  FACTORY_TEST_TIMEOUT_MS,
  PLAN_RECORD_PATH,
  REPEATED_GATE_ATTEMPTS_WITH_ARCHITECT,
  registerFactoryE2eHooks,
  WHITESPACE_CHECK,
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
        integration: ACCEPT,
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
  "identical gate failure escalates after one corrective pass and stops once architect corrections are spent",
  async () => {
    const h = await harness("repeated-baseline", "echo baseline-defect; exit 1", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    h.config.gateCorrections = 0
    const report = await h.run()
    expect(report).toContain("Repeated identical gate failure")
    const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
    const task = checkpoint?.tasks["add-math-functions"]
    expect(task?.stage).toBe("failed")
    expect(task?.gateAttempts).toBe(
      REPEATED_GATE_ATTEMPTS_WITH_ARCHITECT + MAX_TAKEOVER_CORRECTIONS,
    )
    expect(task?.architectCorrections).toBe(MAX_TAKEOVER_CORRECTIONS)
    expect(task?.gateFailureFingerprint).toBeDefined()
    expect(
      h.api.created.filter(
        (entry) => String(entry.title).split(" · ")[0] === "Developer: 0101-add-math-functions",
      ),
    ).toHaveLength(2)
    expect(
      h.api.created.filter((entry) => String(entry.title).startsWith("Architect:")),
    ).toHaveLength(1 + MAX_TAKEOVER_CORRECTIONS)
    expect(task?.landingOid).toBeUndefined()
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a gate deadline reaches the architect and its corrections without spawning another developer",
  async () => {
    const h = await harness("gate-deadline", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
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
      gateAttempts: 2 + MAX_TAKEOVER_CORRECTIONS,
      architectCorrections: MAX_TAKEOVER_CORRECTIONS,
    })
    expect(
      h.api.created.filter((entry) => String(entry.title).startsWith("Architect:")),
    ).toHaveLength(1 + MAX_TAKEOVER_CORRECTIONS)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test("changing gate failures do not masquerade as review convergence", async () => {
  let fixes = 0
  const h = await harness("gate-nonprogress", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
    integrationFix: async ({ prompt }) => {
      fixes += 1
      await writeFile(
        join(checkoutOf(prompt), "docs", `gate-fix-${crypto.randomUUID()}.md`),
        "gate repair that does not make the proof pass\n",
      )
      return "Applied a gate repair."
    },
  })
  h.config.gates.push({
    name: "always-fails",
    scope: "integration",
    command: "date +%s%N; exit 1",
  })
  h.config.integrationReviewIterations = 1
  const report = await h.run()
  expect(report).toContain("no integration review progress in 1 consecutive round(s)")
  expect(fixes).toBeGreaterThan(0)
  expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.phase).toBe("failed")
})

test(
  "integration stops an identical gate failure after one fix pass without landing the plan",
  async () => {
    let fixes = 0
    const h = await harness("integration-baseline", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
      integrationFix: () => {
        fixes += 1
        return "No in-scope correction for the baseline defect."
      },
    })
    h.config.gates = [
      WHITESPACE_CHECK,
      {
        name: "integration-defect",
        command: 'if [ "$(basename "$PWD")" = plan ]; then echo integration-defect; exit 1; fi',
      },
    ]
    expect(await h.run()).toContain("Repeated identical gate failure")
    expect(fixes).toBe(1)
    expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.phase).toBe("failed")
    const basePlan = await readFile(join(h.root, PLAN_RECORD_PATH, "PLAN.md"), "utf8")
    expect(basePlan).not.toContain("status: completed")
  },
  FACTORY_TEST_TIMEOUT_MS,
)
