import { afterEach, expect, test } from "bun:test"
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseFactoryConfig } from "../src/config.ts"
import { gitOk } from "../src/git.ts"
import { RepairDriver } from "../src/repairDriver.ts"
import { completeReport } from "./developerReport.ts"
import { repairSessionHarness } from "./repairHarness.ts"

/** No permissions: reading the protected factory settings fails, so the host snapshot fails. */
const UNREADABLE_MODE = 0o000
const READABLE_MODE = 0o644
const FORMAT_CORRECTION = "Format correction only"
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function repository() {
  const root = await mkdtemp(join(tmpdir(), "makina-repair-driver-"))
  roots.push(root)
  await gitOk(root, ["init", "-q", "-b", "main"])
  await gitOk(root, ["config", "user.email", "test@example.invalid"])
  await gitOk(root, ["config", "user.name", "Test"])
  await mkdir(join(root, ".makina"))
  await writeFile(join(root, ".gitignore"), ".makina/\n")
  await writeFile(join(root, ".makina/factory.toml"), 'base_branch = "main"\n')
  await gitOk(root, ["add", "--", ".gitignore"])
  await gitOk(root, ["commit", "-qm", "chore: seed repository"])
  return { root, settings: join(root, ".makina/factory.toml") }
}

function driver(root: string, sessions: ReturnType<typeof repairSessionHarness>) {
  return new RepairDriver({
    api: {
      ...sessions.api,
      environment: () => Promise.resolve(),
      clearEnvironment: () => Promise.resolve(),
    },
    root,
    parentId: "coordinator",
    brief: "Repair the targeted plan",
    config: parseFactoryConfig(""),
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
      expect(repair.verifiedOutcome).toBeUndefined()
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
