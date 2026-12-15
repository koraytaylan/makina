import { expect, test } from "bun:test"
import { readdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { planBlockerReport } from "@makina/core/test/developerReport.ts"
import {
  AUTHORIZATION_PATH,
  FACTORY_TEST_TIMEOUT_MS,
  PLAN_RECORD_PATH,
  registerFactoryE2eHooks,
  WHITESPACE_CHECK,
} from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import {
  blockTask0101,
  criterionFileOf,
  recordAmendmentAuthorization,
} from "./factoryE2eProtectedHelpers.ts"
import { amendersOf, blockedTaskGrant, editPacketAndClaimSuccess } from "./factoryE2eRunHelpers.ts"
import { ACCEPT, checkoutOf, devWork } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

/** An amendment architect's work: the task's Done when gains `amended`, and the amendment is recorded. */
async function amendCriterion(prompt: string, amended: string): Promise<string> {
  const criterion = criterionFileOf(prompt)
  await writeFile(
    criterion,
    (await readFile(criterion, "utf8")).replace(
      "- **Done when:**",
      `- **Done when:** ${amended}, and`,
    ),
  )
  await recordAmendmentAuthorization(prompt)
  return "Amended the contradictory criterion and recorded why."
}

test("an architect's plan blocker is unblocked by one recorded plan amendment and the task lands under it", async () => {
  const amendedCriterion = "the architect-amended mathmod criterion holds"
  let amendments = 0
  const h = await harness(
    "task-plan-amendment",
    "git diff --check",
    {
      develop: blockTask0101(() =>
        planBlockerReport("The criterion contradicts its source", ["Read the source"], ["bound"]),
      ),
      takeover: ({ prompt, ordinal }) => {
        if (ordinal === 1) {
          return planBlockerReport(
            "The approved bound is below what the source permits",
            ["Measured the source bound"],
            ["bound 5 < measured 7"],
          )
        }
        // The architect resumes under the amended contract, merged into its task branch.
        expect(prompt).toContain(amendedCriterion)
        return devWork(prompt)
      },
      amendment: ({ prompt }) => {
        amendments += 1
        expect(prompt).toContain("bound 5 < measured 7")
        return amendCriterion(prompt, amendedCriterion)
      },
      review: ACCEPT,
    },
    { secondTask: true },
  )
  const report = await h.run()
  expect(report).toStartWith("completed:")
  expect(amendments).toBe(1)
  // Confined to the integration checkout, the one architect may still read the blocked task's worktree.
  expect(amendersOf(h.api.created).map((entry) => entry.permissions)).toEqual([
    expect.arrayContaining([blockedTaskGrant(h.root)]),
  ])
  const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
  expect(checkpoint?.planApproved).toBeString()
  const landed = join(h.root, PLAN_RECORD_PATH)
  expect(await readFile(join(landed, "tasks", "0101-add-math-functions.md"), "utf8")).toContain(
    amendedCriterion,
  )
  expect(await readFile(join(landed, "AUTHORIZATION.md"), "utf8")).toContain(
    "The approved criterion contradicts its source.",
  )
  expect(
    h.api.created.filter((entry) => String(entry.title).startsWith("Architect: 0102")),
  ).toHaveLength(0)
})

test("a developer's plan-record edit is discarded and reaches the architect instead of a review", async () => {
  const h = await harness("developer-record-edit", "git diff --check", {
    develop: ({ prompt }) => {
      if (prompt.includes("# Task 0101-")) {
        return editPacketAndClaimSuccess(prompt)
      }
      return devWork(prompt)
    },
    takeover: ({ prompt }) => {
      expect(prompt).toContain("edited protected plan record(s)")
      expect(prompt).toContain("0101-add-math-functions.md")
      return devWork(prompt)
    },
    review: ACCEPT,
  })
  expect(await h.run()).toStartWith("completed:")
  expect(
    h.api.created.filter((entry) => String(entry.title).startsWith("Architect: 0101")),
  ).toHaveLength(1)
  const landed = await readFile(
    join(h.root, PLAN_RECORD_PATH, "tasks", "0101-add-math-functions.md"),
    "utf8",
  )
  expect(landed).not.toContain("A forged unrecorded criterion.")
})

test("an architect's plan-record edit escalates to the one recorded plan amendment rather than a review of unauthorized work", async () => {
  let amendments = 0
  const h = await harness("architect-record-edit", "git diff --check", {
    develop: blockTask0101(() =>
      planBlockerReport("The criterion contradicts", ["Read"], ["bound"]),
    ),
    takeover: ({ prompt, ordinal }) => {
      if (ordinal === 1) {
        return editPacketAndClaimSuccess(prompt)
      }
      return devWork(prompt)
    },
    amendment: async ({ prompt }) => {
      amendments += 1
      expect(prompt).toContain("edited protected plan record(s)")
      const criterion = criterionFileOf(prompt)
      await writeFile(criterion, `${await readFile(criterion, "utf8")}\nThe recorded amendment.\n`)
      await recordAmendmentAuthorization(prompt)
      return "Amended the contradictory criterion and recorded why."
    },
    review: ACCEPT,
  })
  expect(await h.run()).toStartWith("completed:")
  expect(amendments).toBe(1)
  const landed = await readFile(
    join(h.root, PLAN_RECORD_PATH, "tasks", "0101-add-math-functions.md"),
    "utf8",
  )
  expect(landed).toContain("The recorded amendment.")
  expect(landed).not.toContain("A forged unrecorded criterion.")
})

async function amendBlockedTaskCriterion(
  prompt: string,
  amendedCriterion: string,
): Promise<string> {
  const authPath = AUTHORIZATION_PATH.exec(prompt)?.groups?.path
  if (!authPath) {
    throw new Error("amendment packet did not name the authorization record")
  }
  const tasksDir = join(authPath, "..", "tasks")
  const taskFile = (await readdir(tasksDir)).find((name) => {
    const dash = name.indexOf("-")
    return dash >= 0 && name.endsWith(".md") && prompt.includes(name.slice(dash + 1, -".md".length))
  })
  if (!taskFile) {
    throw new Error("amendment packet did not name the blocked task file")
  }
  const criterion = join(tasksDir, taskFile)
  await writeFile(
    criterion,
    (await readFile(criterion, "utf8")).replace(
      "- **Done when:**",
      `- **Done when:** ${amendedCriterion}, and`,
    ),
  )
  await recordAmendmentAuthorization(prompt)
  return "Amended the task criterion for the conflict."
}

test(
  "a plan amendment during conflict resolution replays architect, gates, and review under the amended plan",
  async () => {
    const amendedCriterion = "the conflict-amended criterion holds"
    const order: string[] = []
    let amended = false
    const reviewPrompts: string[] = []
    const h = await harness(
      "conflict-plan-amendment",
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
        resolve: async ({ ordinal, prompt }) => {
          order.push(`resolve:${ordinal}`)
          if (ordinal <= 2) {
            return planBlockerReport("Frozen contract requirement", ["Inspected"], ["Conflict"])
          }
          await writeFile(join(checkoutOf(prompt), "bun.lock"), "# mathmod and mathops\n")
          return "Resolved under the amended contract."
        },
        amendment: ({ prompt }) => {
          order.push("amendment")
          amended = true
          return amendBlockedTaskCriterion(prompt, amendedCriterion)
        },
        takeover: ({ prompt }) => {
          order.push("takeover")
          expect(prompt).toContain(amendedCriterion)
          return devWork(prompt)
        },
        review: (input) => {
          if (amended) {
            order.push("review")
            reviewPrompts.push(input.prompt)
          }
          return ACCEPT(input)
        },
      },
      { independent: true, configText: 'base_branch = "main"\nconcurrency = 2\n' },
    )
    h.config.gates.push(WHITESPACE_CHECK)
    expect(await h.run()).toStartWith("completed:")
    const amendIdx = order.indexOf("amendment")
    const takeoverIdx = order.indexOf("takeover", amendIdx)
    const reviewIdx = order.indexOf("review", takeoverIdx)
    expect(amendIdx).toBeGreaterThan(-1)
    expect(takeoverIdx).toBeGreaterThan(amendIdx)
    expect(reviewIdx).toBeGreaterThan(takeoverIdx)
    expect(reviewPrompts.some((prompt) => prompt.includes(amendedCriterion))).toBe(true)
    const tasksDir = join(h.root, PLAN_RECORD_PATH, "tasks")
    const texts = await Promise.all(
      (await readdir(tasksDir)).map((file) => readFile(join(tasksDir, file), "utf8")),
    )
    expect(texts.some((text) => text.includes(amendedCriterion))).toBe(true)
  },
  FACTORY_TEST_TIMEOUT_MS,
)
