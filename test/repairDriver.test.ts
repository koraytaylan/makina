import { afterEach, expect, test } from "bun:test"
import { appendFile, chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseFactoryConfig } from "../src/config.ts"
import { gitOk } from "../src/git.ts"
import { RepairDriver, repairSnapshot } from "../src/repairDriver.ts"
import { forEachSequentially } from "../src/sequential.ts"
import { completeReport } from "./developerReport.ts"
import { initTestRepository, removeFixtures } from "./execution.ts"
import { repairSessionHarness } from "./repairHarness.ts"

/** No permissions: reading the protected factory settings fails, so the host snapshot fails. */
const UNREADABLE_MODE = 0o000
const READABLE_MODE = 0o644
/** Owner read/write/execute plus group and world read/execute: a runnable Git hook. */
const EXECUTABLE_MODE = 0o755
const FORMAT_CORRECTION = "Format correction only"
const roots: string[] = []

afterEach(async () => {
  await removeFixtures(roots.splice(0))
})

async function repository() {
  const root = await mkdtemp(join(tmpdir(), "makina-repair-driver-"))
  roots.push(root)
  await initTestRepository(root)
  await mkdir(join(root, ".makina"))
  await writeFile(join(root, ".gitignore"), ".makina/\n")
  await writeFile(join(root, ".makina/factory.toml"), 'base_branch = "main"\n')
  await gitOk(root, ["add", "--", ".gitignore"])
  await gitOk(root, ["commit", "-qm", "chore: seed repository"])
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
      if (correction === (when === "after")) await chmod(settings, UNREADABLE_MODE)
      return correction ? completeReport("Repair complete") : "not a report"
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

test("a format correction that changes the repository is still the role's failure", async () => {
  const { root } = await repository()
  const sessions = repairSessionHarness(root)
  sessions.setWorker(async (_role, text) => {
    if (!text.includes(FORMAT_CORRECTION)) return "not a report"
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
