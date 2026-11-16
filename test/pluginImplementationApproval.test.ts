import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { approvalControlDir, liveApprovals } from "../src/approvalControl.ts"
import { APPROVE_COMMAND_NAME, PLAN_COMMAND_NAME } from "../src/commandText.ts"
import { MAKINA_DRAFTS_DIR_KEY } from "../src/externalKeys.ts"
import { pathPresent } from "../src/fsPath.ts"
import { repositoryIdentity } from "../src/stateHome.ts"
import { CommandSessions } from "./commandSessions.ts"
import { withEnv, withStateHome } from "./env.ts"
import { scratchDirectories } from "./execution.ts"
import { LockSnapshotSessions } from "./lockSnapshotSessions.ts"
import {
  COMMAND_STATE_PREFIX,
  cleanUpCommandFixtures,
  command,
  IMPLEMENTATION_TEST_TIMEOUT_MS,
  repository,
  root,
} from "./pluginImplementationHarness.ts"
import {
  APPROVAL_SLUG,
  eventually,
  planningOwnerRegistered,
  reviewedPlanningBranch,
  runCommand,
} from "./pluginImplementationScenarios.ts"

setDefaultTimeout(IMPLEMENTATION_TEST_TIMEOUT_MS)
const scratch = scratchDirectories("makina-command-")
const PROVING_PLAN_NOTICE = /^Proving plan 1 of \d+: /
afterEach(cleanUpCommandFixtures)

test("an approval is registered with the kill switch before its started notice is sent", async () => {
  await repository()
  await withStateHome(COMMAND_STATE_PREFIX, async () => {
    await reviewedPlanningBranch()
    const api = new LockSnapshotSessions(
      approvalControlDir(await repositoryIdentity(root)),
      () => root,
    )
    const logs: string[] = []
    const { commands, dispose } = await command(api, true, undefined, {
      setup: { log: (message: string) => logs.push(message) },
    })
    try {
      await runCommand(commands, APPROVE_COMMAND_NAME, {
        text: `/${APPROVE_COMMAND_NAME} plans/${APPROVAL_SLUG}`,
      })
      // A /makina-stop prompted by the notice therefore always finds the approval.
      expect(api.locksAtStart).toHaveLength(1)
      expect(
        await eventually(() => logs.some((line) => line.startsWith("plan approval finished:"))),
      ).toBe(true)
      // The control was disposed before the outcome was logged.
      expect(await liveApprovals(root)).toEqual([])
    } finally {
      await dispose()
    }
  })
})

test("an approval shows its milestones as notices between the started notice and the outcome", async () => {
  await repository()
  await withStateHome(COMMAND_STATE_PREFIX, async () => {
    await reviewedPlanningBranch()
    const api = new LockSnapshotSessions(
      approvalControlDir(await repositoryIdentity(root)),
      () => root,
    )
    const { commands, dispose } = await command(api, true)
    try {
      await runCommand(commands, APPROVE_COMMAND_NAME, {
        text: `/${APPROVE_COMMAND_NAME} plans/${APPROVAL_SLUG}`,
      })
      expect(
        await eventually(() =>
          api.notices.some((notice) => String(notice.description).includes("squash-merged")),
        ),
      ).toBe(true)
      const texts = api.notices.map((notice) => String(notice.description))
      const started = texts.findIndex((text) => text.includes("approval started"))
      const approving = texts.findIndex((text) =>
        text.startsWith(`Approving plans/${APPROVAL_SLUG} (1 of 1)`),
      )
      const proving = texts.findIndex((text) => PROVING_PLAN_NOTICE.test(text))
      const outcome = texts.findIndex((text) => text.includes("squash-merged"))
      expect(started).toBeGreaterThanOrEqual(0)
      expect(started).toBeLessThan(approving)
      expect(approving).toBeLessThan(proving)
      expect(proving).toBeLessThan(outcome)
    } finally {
      await dispose()
    }
  })
})

test("a failed approval cleanup step is logged without replacing the approval outcome", async () => {
  await repository()
  await withStateHome(COMMAND_STATE_PREFIX, async () => {
    await reviewedPlanningBranch()
    const controlDir = approvalControlDir(await repositoryIdentity(root))
    const api = new CommandSessions(() => root)
    const logs: string[] = []
    let blocked = false
    const { commands, dispose } = await command(api, true, undefined, {
      setup: {
        log: (message: string) => {
          logs.push(message)
          // Replace the live lock with a non-empty directory, so its removal fails.
          if (!blocked && message.startsWith("approval proof 1/1")) {
            blocked = true
            const [lock] = readdirSync(controlDir).filter((name) => name.endsWith(".lock"))
            const lockPath = join(controlDir, lock)
            rmSync(lockPath)
            mkdirSync(lockPath)
            writeFileSync(join(lockPath, "keep"), "")
          }
        },
      },
    })
    try {
      await runCommand(commands, APPROVE_COMMAND_NAME, {
        text: `/${APPROVE_COMMAND_NAME} plans/${APPROVAL_SLUG}`,
      })
      expect(await eventually(() => logs.some((line) => line.startsWith("plan approval ")))).toBe(
        true,
      )
      expect(blocked).toBe(true)
      const cleanup = logs.filter((line) => line.startsWith("plan approval cleanup failed"))
      expect(cleanup).toHaveLength(1)
      expect(cleanup[0]).toStartWith("plan approval cleanup failed (remove approval lock): ")
      // The approval's own outcome is still the reported result, not the cleanup failure.
      expect(
        await eventually(() => logs.some((line) => line.startsWith("plan approval finished:"))),
      ).toBe(true)
      expect(logs.some((line) => line.startsWith("plan approval failed"))).toBe(false)
      expect(
        api.notices.some((notice) => String(notice.description).includes("squash-merged")),
      ).toBe(true)
    } finally {
      await dispose()
    }
  })
})

test("a legacy approval with no staged drafts reports failure, never a finished approval", async () => {
  await repository()
  await withStateHome(COMMAND_STATE_PREFIX, async (stateHome) => {
    await withEnv({ [MAKINA_DRAFTS_DIR_KEY]: join(stateHome, "drafts") }, async () => {
      const api = new CommandSessions(() => root)
      const logs: string[] = []
      const { commands, dispose } = await command(api, true, undefined, {
        setup: { log: (message: string) => logs.push(message) },
      })
      try {
        await runCommand(commands, APPROVE_COMMAND_NAME, {
          text: `/${APPROVE_COMMAND_NAME} legacy/9999`,
        })
        const failure = await api.waitForNoticeContaining("Makina plan approval failed")
        expect(String(failure.description)).toStartWith(
          "Makina plan approval failed: nothing to approve",
        )
        expect(
          logs.some((line) => line.startsWith("plan approval failed: nothing to approve")),
        ).toBe(true)
        expect(logs.some((line) => line.startsWith("plan approval finished:"))).toBe(false)
      } finally {
        await dispose()
      }
    })
  })
})

test("a legacy approval selection refusal is reported before anything starts or is staged", async () => {
  await repository()
  await withStateHome(COMMAND_STATE_PREFIX, async (stateHome) => {
    const drafts = join(stateHome, "drafts")
    await withEnv({ [MAKINA_DRAFTS_DIR_KEY]: drafts }, async () => {
      const api = new CommandSessions(() => root)
      const { commands, dispose } = await command(api)
      try {
        await runCommand(commands, APPROVE_COMMAND_NAME, {
          text: `/${APPROVE_COMMAND_NAME} legacy/`,
        })
        // The refusal is already posted when the command returns: nothing was admitted.
        expect(api.lastNotice()).toStartWith("Makina plan approval failed: nothing to approve")
        expect(
          api.notices.some((notice) => String(notice.description).includes("approval started")),
        ).toBe(false)
        // Read-only pre-selection names the staging area but never creates it.
        expect(await pathPresent(drafts)).toBe(false)
        expect(api.parentPrompts).toEqual([])
        expect(api.children).toEqual([])
      } finally {
        await dispose()
      }
    })
  })
})

test("a plan command refused outside Git registers no request", async () => {
  await repository()
  const outside = await scratch()
  const api = new CommandSessions(() => root)
  api.locate("parent", outside)
  const { commands, dispose } = await command(api)
  try {
    await runCommand(commands, PLAN_COMMAND_NAME, {
      text: `/${PLAN_COMMAND_NAME} add math`,
      files: [{ uri: "file:///source/goal.md" }],
    })
    expect(api.lastNotice()).toContain("Makina plan authoring failed:")
    expect(planningOwnerRegistered("parent")).toBe(false)
    expect(api.parentPrompts).toEqual([])
  } finally {
    await dispose()
  }
})

test("a plan command whose admission fails after begin releases its attachments and owner registration", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const { commands, dispose } = await command(api)
  try {
    api.failAdmission = true
    await runCommand(commands, PLAN_COMMAND_NAME, {
      text: `/${PLAN_COMMAND_NAME} add math`,
      files: [{ uri: "file:///source/goal.md" }],
    })
    expect(api.lastNotice()).toContain("Makina plan authoring failed: prompt admission unavailable")
    expect(planningOwnerRegistered("parent")).toBe(false)
  } finally {
    await dispose()
  }
})
