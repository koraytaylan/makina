import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "../src/checkpoint.ts"
import { PARENT_ID_KEY, PROVIDER_ID_KEY } from "../src/externalKeys.ts"
import { failedReport, offSchemaReport } from "./developerReport.ts"
import { sh } from "./execution.ts"
import {
  DEFAULT_DEVELOPER_ATTEMPTS,
  FACTORY_TEST_TIMEOUT_MS,
  IMPLEMENTING_ARCHITECT_RULES,
  LONG_FAILURE_DETAILS,
  MODELS_ALL,
  REQUIRED_DELEGATE,
  registerFactoryE2eHooks,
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

test(
  "three fresh retries carry complete diagnostics before an architect implements directly",
  async () => {
    const history: string[] = []
    const h = await harness(
      "failure-history",
      "bun run checks/verify-mathmod.ts",
      {
        orchestrate: ({ prompt }) =>
          JSON.stringify({
            role: REQUIRED_DELEGATE.exec(prompt)?.[1] ?? "developer",
            instructions:
              (prompt.includes("Previous stage evidence:") &&
                "Use the reported failure cause; implement a different approach, preserving the proof.") ||
              "Implement the approved API and report the real proof output.",
          }),
        develop: ({ task, ordinal, prompt }) => {
          if (task !== "0101-add-math-functions") {
            return devWork(prompt)
          }
          for (const prior of history) {
            expect(prompt).toContain(prior)
          }
          const reason = `Cause ${ordinal}: existing approach cannot represent the input`
          let choice8: string
          if (ordinal === DEFAULT_DEVELOPER_ATTEMPTS) {
            choice8 = `${"x".repeat(LONG_FAILURE_DETAILS)} final diagnostic`
          } else {
            choice8 = ""
          }
          const failure = `Failed check ${ordinal}: exit 1, expected input rejected${choice8}`
          history.push(reason, `Approach ${ordinal}`, failure)
          return offSchemaReport(reason, [`Approach ${ordinal}`], [failure])
        },
        takeover: ({ prompt }) => {
          for (const prior of history) {
            expect(prompt).toContain(prior)
          }
          expect(prompt).toContain("Address this task yourself")
          expect(prompt).toContain(architectCatalogLine(prompt, h.plan, h.config))
          expect(prompt).toContain("do not merely advise")
          expect(prompt).toContain("implement a different approach")
          return devWork(prompt)
        },
        review: ACCEPT,
        integration: ACCEPT,
      },
      { configText: MODELS_ALL },
    )
    expect(await h.run()).toStartWith("completed:")
    expect(
      h.api.created.filter(
        (entry) => String(entry.title).split(" · ")[0] === "Developer: 0101-add-math-functions",
      ),
    ).toHaveLength(DEFAULT_DEVELOPER_ATTEMPTS)
    const state = (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks[
      "add-math-functions"
    ]
    expect(state?.developerFailureCount).toBe(DEFAULT_DEVELOPER_ATTEMPTS)
    expect(state?.developerFailures).toHaveLength(DEFAULT_DEVELOPER_ATTEMPTS)
    expect(state?.architectTakenOver).toBe(true)
    expect(state?.stage).toBe("done")
    expect((await sh(h.root, "bun run checks/verify-mathmod.ts")).code).toBe(0)
    expect(h.api.interrupted).toHaveLength(h.api.created.length)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test("architect takeover uses its configured model with only lifecycle and checkout-scope restrictions", async () => {
  const h = await harness(
    "architect-boundaries",
    "true",
    {
      develop: ({ task, prompt }) => {
        if (task === "0101-add-math-functions") {
          return failedReport("Proof is blocked", ["Ran proof"], ["Proof exits 1"])
        }
        return devWork(prompt)
      },
      takeover: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    },
    { configText: MODELS_ALL },
  )
  h.config.developerRetries = 1
  expect(await h.run()).toStartWith("completed:")
  const architect = h.api.created.find(
    (entry) =>
      String(entry.title).split(" · ")[0] === "Architect: 0101-add-math-functions — takeover",
  )
  expect(architect).toMatchObject({
    [PARENT_ID_KEY]: "child-1",
    model: { [PROVIDER_ID_KEY]: "test", id: "arch-model" },
  })
  expect(architect?.permissions).toEqual(IMPLEMENTING_ARCHITECT_RULES)
})

test(
  "developer, gate, and review failures consume one shared configurable retry budget",
  async () => {
    const h = await harness(
      "mixed-failures",
      "bun run checks/verify-mathmod.ts && test -f .gate-magic",
      {
        develop: async ({ task, ordinal, prompt }) => {
          if (task !== "0101-add-math-functions") {
            return devWork(prompt)
          }
          if (ordinal === 1) {
            return devWork(prompt)
          }
          if (ordinal === 2) {
            await writeFile(join(checkoutOf(prompt), ".gate-magic"), "ok")
            return devWork(prompt)
          }
          expect(prompt).toContain("gate 'unit'")
          expect(prompt).toContain("Required API edge case remains unproved")
          return failedReport(
            "Cannot prove the edge case",
            ["Tried the existing proof"],
            ["Missing edge case assertion"],
          )
        },
        review: ({ task, ordinal }) => {
          if (task === "0101-add-math-functions" && ordinal === 1) {
            return verdictReply("REJECT", [
              { title: "Required API edge case remains unproved", severity: "major" },
            ])
          }
          return verdictReply("ACCEPT")
        },
        takeover: ({ prompt }) => {
          expect(prompt).toContain("Missing edge case assertion")
          expect(prompt).toContain("gate 'unit'")
          expect(prompt).toContain("Required API edge case remains unproved")
          return devWork(prompt)
        },
        integration: ACCEPT,
      },
    )
    h.config.developerRetries = 2
    h.config.gateCorrections = 0
    expect(await h.run()).toStartWith("completed:")
    const taskCheckpoint = (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks[
      "add-math-functions"
    ]
    expect(taskCheckpoint?.developerFailures?.map((failure) => failure.stage)).toEqual([
      "gate",
      "review",
      "develop",
    ])
    expect(
      h.api.created.filter(
        (entry) => String(entry.title).split(" · ")[0] === "Developer: 0101-add-math-functions",
      ),
    ).toHaveLength(h.config.developerRetries + 1)
  },
  FACTORY_TEST_TIMEOUT_MS,
)
