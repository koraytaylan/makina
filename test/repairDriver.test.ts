import { expect, test } from "bun:test"
import { appendFile, chmod, mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { parseFactoryConfig } from "../src/config.ts"
import { gitOk } from "../src/git.ts"
import {
  numericRepairSpans,
  RepairDriver,
  repairRequiredTargets,
  repairSnapshot,
} from "../src/repairDriver.ts"
import { forEachSequentially } from "../src/sequential.ts"
import { completeReport } from "./developerReport.ts"
import { EXECUTABLE_MODE, scratchDirectories } from "./execution.ts"
import { repairSessionHarness, seedRepairRepository } from "./repairHarness.ts"

/** No permissions: reading the protected factory settings fails, so the host snapshot fails. */
const UNREADABLE_MODE = 0o000
const READABLE_MODE = 0o644
const FORMAT_CORRECTION = "Format correction only"
const scratch = scratchDirectories("makina-repair-driver-")

async function repository() {
  const root = await scratch()
  await seedRepairRepository(root)
  return { root, settings: join(root, ".makina/factory.toml") }
}

function driver(
  root: string,
  sessions: ReturnType<typeof repairSessionHarness>,
  config = parseFactoryConfig(""),
) {
  return new RepairDriver({
    api: {
      ...sessions.api,
      environment: () => Promise.resolve(),
      clearEnvironment: () => Promise.resolve(),
    },
    root,
    parentId: "coordinator",
    brief: "Repair the targeted plan",
    config,
    models: { orchestrator: "test/main#high", architect: "test/main#high" },
    turns: { retries: 0, backoffMs: 0 },
    requiredTargets: [],
  })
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
      return "not a report"
    })
    const repair = driver(root, sessions)
    try {
      const progress = await repair.advance("", new AbortController().signal)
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
  const repair = driver(root, sessions, {
    ...parseFactoryConfig(""),
    integrationReviewIterations: 3,
  })
  const { signal } = new AbortController()
  try {
    expect(await repair.advance("", signal)).toMatchObject({ stage: "review" })
    const first = await repair.advance("", signal)
    expect(first).toMatchObject({ stage: "review", done: false })
    expect(first.evidence).toContain("a fresh independent reviewer must verify it")
    expect(first.evidence).toContain("no valid targeted-plan proof record")
    expect(reviews).toBe(1)
    const second = await repair.advance("", signal)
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
  const repair = driver(root, sessions, {
    ...parseFactoryConfig(""),
    integrationReviewIterations: 2,
  })
  const { signal } = new AbortController()
  try {
    expect(await repair.advance("", signal)).toMatchObject({ stage: "review" })
    expect(await repair.advance("", signal)).toMatchObject({ stage: "review", done: false })
    const progress = await repair.advance("", signal)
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
      return "not a report"
    }
    await writeFile(join(root, "drift.txt"), "changed during correction\n")
    return completeReport("Repair complete")
  })
  const repair = driver(root, sessions)
  try {
    const progress = await repair.advance("", new AbortController().signal)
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
  const repair = driver(root, sessions)
  const { signal } = new AbortController()
  try {
    expect(await repair.advance("", signal)).toMatchObject({ stage: "review" })
    await writeFile(join(root, "drift.txt"), "changed after repair\n")
    const progress = await repair.advance("", signal)
    expect(progress.done).toBe(false)
    expect(progress.evidence).toContain("Repository changed after repair; re-establish")
    expect(sessions.create).toHaveBeenCalledTimes(1)
  } finally {
    await repair.dispose()
  }
})

test("an escalation at the architect pass ceiling exhausts the repair budget", async () => {
  const { root } = await repository()
  const sessions = repairSessionHarness(root)
  sessions.setWorker(() => Promise.resolve(completeReport("Repair complete")))
  const repair = driver(root, sessions, {
    ...parseFactoryConfig(""),
    integrationReviewIterations: 1,
  })
  const { signal } = new AbortController()
  try {
    expect(await repair.advance("", signal)).toMatchObject({ stage: "review" })
    expect(await repair.escalate("Take over directly", signal)).toMatchObject({
      stage: "architect",
    })
    const progress = await repair.advance("", signal)
    expect(progress).toMatchObject({ stage: "failed", done: true, outcome: { ok: false } })
    expect(progress.evidence).toContain("Architect repair/review budget exhausted")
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
  sessions.create.mockImplementationOnce((input) => {
    controller.abort(stop)
    sessions.sessions.set("repair-child", input ?? {})
    return Promise.resolve({ id: "repair-child" })
  })
  const repair = driver(root, sessions)
  try {
    await expect(repair.advance("", controller.signal)).rejects.toBe(stop)
    expect(sessions.prompt).not.toHaveBeenCalled()
    expect(sessions.interrupt.mock.calls.map(([input]) => input.sessionID)).toEqual([
      "repair-child",
    ])
  } finally {
    await repair.dispose()
  }
})

test("repair snapshots see shared Git control edits a shell-capable reviewer could make", async () => {
  const { root } = await repository()
  const seen = new Set([await repairSnapshot(root)])
  const changes: [string, () => Promise<unknown>][] = [
    [
      "hook",
      async () => {
        await mkdir(join(root, ".git/hooks"), { recursive: true })
        await writeFile(join(root, ".git/hooks/post-checkout"), "#!/bin/sh\nexit 0\n")
        await chmod(join(root, ".git/hooks/post-checkout"), EXECUTABLE_MODE)
      },
    ],
    ["config", () => gitOk(root, ["config", "core.hooksPath", ".git/elsewhere"])],
    [
      "exclude",
      async () => {
        await mkdir(join(root, ".git/info"), { recursive: true })
        await appendFile(join(root, ".git/info/exclude"), "hidden.txt\n")
      },
    ],
  ]
  // Each change builds on the previous ones, so they apply strictly in order.
  await forEachSequentially(changes, async ([name, change]) => {
    await change()
    const snapshot = await repairSnapshot(root)
    expect({ name, changed: !seen.has(snapshot) }).toEqual({ name, changed: true })
    seen.add(snapshot)
  })
})

test("repair snapshots frame a plan record hidden by a self-ignoring .gitignore", async () => {
  const { root } = await repository()
  const plan = join(root, "docs/plans/0001-plan")
  await mkdir(plan, { recursive: true })
  await writeFile(join(plan, ".gitignore"), "*\n")
  const before = await repairSnapshot(root)
  await writeFile(join(plan, "AUTHORIZATION.md"), "forged amendment\n")
  expect(await gitOk(root, ["status", "--porcelain", "--untracked-files=all"])).toBe("")
  const forged = await repairSnapshot(root)
  expect(forged).not.toBe(before)
  await writeFile(join(plan, "AUTHORIZATION.md"), "another forged amendment\n")
  expect(await repairSnapshot(root)).not.toBe(forged)
})

test("a numbered repair request binds every published plan it spans and refuses a span that matches none", async () => {
  const root = await scratch()
  await Promise.all(
    ["0008-early", "0009-fluid", "0010-next", "0020-last"].map((plan) =>
      mkdir(join(root, "docs/plans", plan), { recursive: true }),
    ),
  )
  expect(await repairRequiredTargets(root, "repair plans 9 and onwards")).toEqual([
    "0009-fluid",
    "0010-next",
    "0020-last",
  ])
  expect(await repairRequiredTargets(root, "plans 9-10")).toEqual(["0009-fluid", "0010-next"])
  expect(await repairRequiredTargets(root, "repair 9+")).toEqual([
    "0009-fluid",
    "0010-next",
    "0020-last",
  ])
  await expect(repairRequiredTargets(root, "plans 50 and onwards")).rejects.toThrow(
    "no published plan under docs/plans matches",
  )
  await expect(repairRequiredTargets(root, "plans 12-9")).rejects.toThrow("empty plan range 12-9")
})

test("dates and slugs are never numeric repair spans", () => {
  expect(numericRepairSpans("repair the 2026-10-22 report")).toEqual([])
  expect(numericRepairSpans("repair 0009-fluid-transport")).toEqual([])
  expect(numericRepairSpans("plan 9 and onwards")).toEqual(
    expect.arrayContaining([{ from: 9 }, { from: 9, to: 9 }]),
  )
})
