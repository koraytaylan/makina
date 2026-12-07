/**
 * Mock-model end-to-end tests for the factory FSM. The SessionApi seam is
 * faked with scripted conversations: every role packet lands in an isolated
 * child on its override or the main chat's explicitly selected model. Replies are
 * dispatched by packet content. Every host-side behavior — git repo,
 * worktrees, gates, frontmatter, merges, landing, roll-up, purge — runs for
 * real. No model calls, no OpenCode server, no runtimes beyond bun itself:
 * the proof commands are `bun run checks/verify-*.ts` scripts shipped in the
 * fixture repo.
 */
import { expect, test } from "bun:test"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint, slugDir } from "@makina/core/checkpoint.ts"
import { compareCodeUnits } from "@makina/core/compare.ts"
import { buildDirectory } from "@makina/core/execution.ts"
import { PROVIDER_ID_KEY } from "@makina/core/externalKeys.ts"
import { pathPresent } from "@makina/core/fsPath.ts"
import { gitOk } from "@makina/core/git.ts"
import { INTEGRATION_CHECKOUT_NAME } from "@makina/core/planFrontmatter.ts"
import { failedReport } from "@makina/core/test/developerReport.ts"
import {
  FACTORY_TEST_TIMEOUT_MS,
  MODELS_ALL,
  PLAN_RECORD_PATH,
  registerFactoryE2eHooks,
} from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, checkoutOf, DEVELOP, devWork } from "./factoryE2eScripts.ts"
import { assignArchitect } from "./factoryE2eTaskHelpers.ts"

registerFactoryE2eHooks()

test("architect-owned tasks start on the architect model and retain ownership through correction", async () => {
  const h = await harness(
    "assigned-architect",
    "true",
    {
      develop: DEVELOP,
      takeover: async ({ prompt, ordinal }) => {
        expect(prompt).toContain("assigned implementation architect")
        expect(prompt).not.toContain("after developer retries were exhausted")
        if (ordinal === 1) {
          await devWork(prompt)
          return failedReport(
            "Architect needs one correction",
            ["Inspected the scaffold"],
            ["Implementation incomplete"],
          )
        }
        return devWork(prompt)
      },
      review: ACCEPT,
    },
    { configText: MODELS_ALL },
  )
  await assignArchitect(h.root)
  expect(await h.run()).toStartWith("completed:")
  const firstTask = h.api.created.filter((entry) =>
    String(entry.title).includes("0101-add-math-functions"),
  )
  expect(firstTask.filter((entry) => String(entry.title).startsWith("Developer:"))).toHaveLength(0)
  expect(firstTask.filter((entry) => String(entry.title).startsWith("Architect:"))).toHaveLength(2)
  for (const entry of firstTask.filter((child) => String(child.title).startsWith("Architect:"))) {
    expect(entry.model).toEqual({ [PROVIDER_ID_KEY]: "test", id: "arch-model" })
    expect(entry.permissions).toContainEqual({ action: "*", resource: "*", effect: "allow" })
  }
  expect(firstTask.filter((entry) => String(entry.title).startsWith("Reviewer:"))).toHaveLength(1)
})

test("an assigned architect that keeps failing exhausts its retry budget and fails closed", async () => {
  const h = await harness(
    "assigned-architect-exhausted",
    "true",
    {
      develop: DEVELOP,
      takeover: async ({ prompt, ordinal }) => {
        await writeFile(join(checkoutOf(prompt), `attempt-${ordinal}`), "tried\n")
        return failedReport(
          "Architect cannot finish",
          ["Inspected the scaffold"],
          ["Still incomplete"],
        )
      },
      review: ACCEPT,
    },
    { configText: `base_branch = "main"\n\n[caps]\ndeveloper_retries = 1\n` },
  )
  await assignArchitect(h.root)
  const report = await h.run()
  expect(report).toStartWith("failed:")
  const firstTask = h.api.created.filter((entry) =>
    String(entry.title).includes("0101-add-math-functions"),
  )
  // Failure 1 is a correction within the budget of 1; failure 2 exhausts it.
  expect(firstTask.filter((entry) => String(entry.title).startsWith("Architect:"))).toHaveLength(2)
  expect(firstTask.filter((entry) => String(entry.title).startsWith("Developer:"))).toHaveLength(0)
  const task = (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks["add-math-functions"]
  expect(task?.stage).toBe("failed")
  expect(task?.developerFailureCount).toBe(2)
  expect(task?.failureReason).toContain("Assigned architect retry budget exhausted")
  expect(report).toContain("Assigned architect retry budget exhausted")
})

test(
  "literal and binary plan fixtures survive startup, task reviews, integration and landing",
  async () => {
    const h = await harness("literal-records", "true", {
      develop: DEVELOP,
      review: ACCEPT,
    })
    const name = `${PLAN_RECORD_PATH}/NULL-CONFIG-ORIGIN\tWITH\nCONTROLS.gitconfig`
    const binary = `${PLAN_RECORD_PATH}/binary fixture `
    const bytes = Buffer.from("00ff80fe0a", "hex")
    await writeFile(join(h.root, name), "literal fixture\n")
    await writeFile(join(h.root, binary), bytes)
    await gitOk(h.root, ["add", "--", PLAN_RECORD_PATH])
    await gitOk(h.root, ["commit", "-qm", "test: adversarial plan fixture names"])
    expect(await h.run()).toStartWith("completed:")
    expect(await readFile(join(h.root, name), "utf8")).toBe("literal fixture\n")
    expect(await readFile(join(h.root, binary))).toEqual(bytes)
    expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.phase).toBe("landed")
    expect(await gitOk(h.root, ["status", "--porcelain"])).toBe("")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "landing removes every landed task and integration checkout's build output",
  async () => {
    const h = await harness(
      "landed-build-output",
      "true",
      {
        develop: DEVELOP,
        review: ACCEPT,
      },
      { secondTask: true },
    )
    const slug = "0001-add-math-module"
    const checkouts = ["add-math-functions", "add-negate-function", INTEGRATION_CHECKOUT_NAME].map(
      (name) => join(slugDir(h.root, slug), "wt", name),
    )
    // Seed output the gates would leave, so the cleanup is observed rather than assumed.
    await Promise.all(
      checkouts.map(async (checkout) => {
        await mkdir(join(buildDirectory(checkout), "target"), { recursive: true })
        await writeFile(join(buildDirectory(checkout), "target", "artifact"), "build output\n")
      }),
    )
    try {
      expect(await h.run()).toStartWith("completed:")
      const checkpoint = await loadCheckpoint(h.root, slug)
      if (!checkpoint) {
        throw new Error("the landed run left no checkpoint")
      }
      expect(checkpoint.phase).toBe("landed")
      expect(
        [
          ...Object.values(checkpoint.tasks).map((task) => task.worktree),
          checkpoint.integrationWorktree,
        ].toSorted(compareCodeUnits),
      ).toEqual(checkouts.toSorted(compareCodeUnits))
      const present = await Promise.all(
        checkouts.map((checkout) => pathPresent(buildDirectory(checkout))),
      )
      expect(present).toEqual(checkouts.map(() => false))
    } finally {
      await Promise.all(
        checkouts.map((checkout) => rm(buildDirectory(checkout), { recursive: true, force: true })),
      )
    }
  },
  FACTORY_TEST_TIMEOUT_MS,
)
