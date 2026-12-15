/** The repair driver: host snapshot failures, review budgets, repository drift and aborted role sessions. */
import { expect, test } from "bun:test"
import { chmod, writeFile } from "node:fs/promises"
import { delimiter, join } from "node:path"
import { parseFactoryConfig } from "@makina/core/config.ts"
import { RepairDriver } from "@makina/core/repairDriver.ts"
import { completeReport } from "@makina/core/test/developerReport.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { ROLE_TOOLCHAINS_VARIABLE } from "@makina/core/toolchains.ts"
import { seededRepairRepository } from "./repairHarness.ts"
import { repairDriverOver, repairSessionHarness } from "./repairSessionHarness.ts"

/** No permissions: reading the protected factory settings fails, so the host snapshot fails. */
const UNREADABLE_MODE = 0o000
const INCOMPLETE_REPORT = JSON.stringify({ status: "COMPLETE" })
const READABLE_MODE = 0o644
const FORMAT_CORRECTION = "Format correction only"
const scratch = scratchDirectories("makina-repair-driver-")

function repository() {
  return seededRepairRepository(scratch)
}

test.each(["before", "after"] as const)(
  "a host snapshot failure %s a report format correction is the host's fault, not the role's",
  async (when) => {
    const { root, settings } = await repository()
    const sessions = repairSessionHarness(root)
    sessions.setWorker(async (_role, text) => {
      const correction = text.includes(FORMAT_CORRECTION)
      if (correction === (when === "after")) {
        await chmod(settings, UNREADABLE_MODE)
      }
      if (correction) {
        return completeReport("Repair complete")
      }
      return INCOMPLETE_REPORT
    })
    const repair = repairDriverOver(root, sessions)
    try {
      const progress = await repair.advance(new AbortController().signal)
      expect(progress).toMatchObject({ stage: "architect", done: false })
      expect(progress.evidence).toContain("Host repair snapshot failed")
      expect(progress.evidence).not.toContain("Role execution failed")
    } finally {
      await chmod(settings, READABLE_MODE)
      await repair.dispose()
    }
  },
)

/** A reviewer ACCEPT whose negative check omits its required expectedExitCode field. */
const MALFORMED_ACCEPT = JSON.stringify({
  verdict: "ACCEPT",
  findings: [],
  targets: ["0001-repair-target"],
  checks: [
    {
      command: "git merge-base --is-ancestor missing HEAD",
      exitCode: 1,
      output: "",
      note: "expectedExitCode: 1 explains the intentionally absent ancestor",
    },
  ],
})

test("a reviewer's malformed ACCEPT repeats the independent review, and never fails an unchanged repair", async () => {
  const { root } = await repository()
  const sessions = repairSessionHarness(root)
  let reviews = 0
  sessions.setWorker((role, text) => {
    if (role === "architect") {
      return Promise.resolve(completeReport("Repair complete"))
    }
    if (text.includes(FORMAT_CORRECTION)) {
      return Promise.resolve(MALFORMED_ACCEPT)
    }
    reviews += 1
    if (reviews === 1) {
      return Promise.resolve(MALFORMED_ACCEPT)
    }
    return Promise.resolve("not a review")
  })
  const repair = repairDriverOver(root, sessions, {
    ...parseFactoryConfig(""),
    integrationReviewIterations: 3,
  })
  const { signal } = new AbortController()
  try {
    expect(await repair.advance(signal)).toMatchObject({ stage: "review" })
    const first = await repair.advance(signal)
    expect(first).toMatchObject({ stage: "review", done: false })
    expect(first.evidence).toContain("a fresh independent reviewer must verify it")
    expect(first.evidence).toContain("no valid targeted-plan proof record")
    expect(reviews).toBe(1)
    const second = await repair.advance(signal)
    expect(second).toMatchObject({ stage: "review", done: false })
    expect(reviews).toBe(2)
    expect(second.evidence).toContain("Invalid independent review report")
  } finally {
    await repair.dispose()
  }
})

test("malformed independent reviews exhaust the review budget instead of looping forever", async () => {
  const { root } = await repository()
  const sessions = repairSessionHarness(root)
  sessions.setWorker((role, text) => {
    if (role === "architect") {
      return Promise.resolve(completeReport("Repair complete"))
    }
    if (text.includes(FORMAT_CORRECTION)) {
      return Promise.resolve("still not a review")
    }
    return Promise.resolve(MALFORMED_ACCEPT)
  })
  const repair = repairDriverOver(root, sessions, {
    ...parseFactoryConfig(""),
    integrationReviewIterations: 2,
  })
  const { signal } = new AbortController()
  try {
    expect(await repair.advance(signal)).toMatchObject({ stage: "review" })
    expect(await repair.advance(signal)).toMatchObject({ stage: "review", done: false })
    const progress = await repair.advance(signal)
    expect(progress).toMatchObject({ stage: "failed", done: true, outcome: { ok: false } })
    expect(progress.evidence).toContain("Independent review budget exhausted")
  } finally {
    await repair.dispose()
  }
})

test("a format correction that changes the repository is still the role's failure", async () => {
  const { root } = await repository()
  const sessions = repairSessionHarness(root)
  sessions.setWorker(async (_role, text) => {
    if (!text.includes(FORMAT_CORRECTION)) {
      return INCOMPLETE_REPORT
    }
    await writeFile(join(root, "drift.txt"), "changed during correction\n")
    return completeReport("Repair complete")
  })
  const repair = repairDriverOver(root, sessions)
  try {
    const progress = await repair.advance(new AbortController().signal)
    expect(progress.stage).toBe("architect")
    expect(progress.evidence).toContain(
      "Role execution failed: Report format correction changed the repository",
    )
  } finally {
    await repair.dispose()
  }
})

test("a repository change between repair and review is rejected before any reviewer spawns", async () => {
  const { root } = await repository()
  const sessions = repairSessionHarness(root)
  sessions.setWorker(() => Promise.resolve(completeReport("Repair complete")))
  const repair = repairDriverOver(root, sessions)
  const { signal } = new AbortController()
  try {
    expect(await repair.advance(signal)).toMatchObject({ stage: "review" })
    await writeFile(join(root, "drift.txt"), "changed after repair\n")
    const progress = await repair.advance(signal)
    expect(progress.done).toBe(false)
    expect(progress.evidence).toContain("Repository changed after repair; re-establish")
    expect(sessions.create).toHaveBeenCalledTimes(1)
  } finally {
    await repair.dispose()
  }
})

test("an abort after a role session spawns is the turn's error and the session is still finished", async () => {
  const { root } = await repository()
  const sessions = repairSessionHarness(root)
  const controller = new AbortController()
  const stop = new Error("stop requested")
  const originalSynthetic = sessions.api.synthetic?.bind(sessions.api)
  const api = {
    ...sessions.api,
    synthetic: (
      input: Parameters<NonNullable<typeof originalSynthetic>>[0],
      opts?: { signal?: AbortSignal },
    ) => {
      if (input.metadata?.stage === "started") {
        controller.abort(stop)
      }
      if (originalSynthetic) {
        return originalSynthetic(input, opts)
      }
      return Promise.resolve()
    },
  }
  const repair = repairDriverOver(root, { ...sessions, api })
  try {
    await expect(repair.advance(controller.signal)).rejects.toBe(stop)
    expect(sessions.prompt).not.toHaveBeenCalled()
    expect(sessions.interrupt.mock.calls.map(([input]) => input.sessionID)).toEqual([
      "repair-role-1",
    ])
  } finally {
    await repair.dispose()
  }
})

test("a repair architect's shell keeps the toolchains the repair's targets declare", async () => {
  const { root } = await repository()
  const sessions = repairSessionHarness(root)
  sessions.setWorker(() => Promise.resolve(completeReport("Repair complete")))
  const variables: Record<string, string>[] = []
  const repair = new RepairDriver({
    api: {
      ...sessions.api,
      environment: (input) => {
        variables.push(input.variables)
        return Promise.resolve()
      },
      clearEnvironment: () => Promise.resolve(),
    },
    root,
    parentId: "conversation",
    brief: "Repair the targeted plan",
    config: parseFactoryConfig(""),
    models: { architect: "test/main#high" },
    turns: { retries: 0, backoffMs: 0 },
    requiredTargets: [],
    toolchains: ["bun", "git"],
  })
  try {
    await repair.advance(new AbortController().signal)
    expect(variables.length).toBeGreaterThan(0)
    expect(variables[0]?.[ROLE_TOOLCHAINS_VARIABLE]).toBe(["bun", "git"].join(delimiter))
  } finally {
    await repair.dispose()
  }
})

test("a host-driven repair reports each pass for the target's card", async () => {
  const { root } = await repository()
  const sessions = repairSessionHarness(root)
  sessions.setWorker(() => Promise.resolve("not a report"))
  const stages: string[] = []
  const { signal } = new AbortController()
  const repair = new RepairDriver({
    api: {
      ...sessions.api,
      environment: () => Promise.resolve(),
      clearEnvironment: () => Promise.resolve(),
    },
    root,
    parentId: "conversation",
    brief: "Repair the plan",
    config: parseFactoryConfig(""),
    models: { architect: "test/main#high" },
    turns: { retries: 0, backoffMs: 0 },
    requiredTargets: ["0001-plan"],
    reportStage: (stage, note) => stages.push(`${stage}: ${note}`),
  })
  await repair.advance(signal)
  expect(stages).toEqual(["repair: pass 1"])
})

test("a driver holds a worker for the length of its turn, so its recovery is the repair's own", async () => {
  const { root } = await repository()
  const sessions = repairSessionHarness(root)
  let held: boolean | undefined
  const repair = repairDriverOver(root, sessions)
  sessions.setWorker(() => {
    held = repair.holdsWorker("repair-role-1")
    return Promise.reject(new Error("the turn ends here"))
  })
  try {
    expect(repair.holdsWorker("repair-role-1")).toBe(false)
    await repair.advance(new AbortController().signal)
    expect(held).toBe(true)
    expect(repair.holdsWorker("repair-role-1")).toBe(false)
  } finally {
    await repair.dispose()
  }
})

test("unstructured repair architect prose skips format correction and rejects pass 1 instead of hard-failing", async () => {
  const { root } = await repository()
  const sessions = repairSessionHarness(root)
  sessions.setWorker(() => Promise.resolve("prose with no JSON reply"))
  const repair = repairDriverOver(root, sessions)
  try {
    const progress = await repair.advance(new AbortController().signal)
    // Two prompts on the session: the initial turn plus the architect continuation prompt, zero format correction.
    expect(sessions.prompt).toHaveBeenCalledTimes(2)
    expect(progress.stage).toBe("architect")
    expect(progress.done).toBe(false)
  } finally {
    await repair.dispose()
  }
})
