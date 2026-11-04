import { expect, spyOn, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "../src/checkpoint.ts"
import { requestStop } from "../src/checkpointStop.ts"
import { LOCK_RELEASE_FAILED_PREFIX } from "../src/factory.ts"
import { gitOk } from "../src/git.ts"
import {
  checkpointLockModule,
  FACTORY_TEST_TIMEOUT_MS,
  PLAN_RECORD_PATH,
  ROLE_SESSION_RECOVERY_BUDGET,
  registerFactoryE2eHooks,
} from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, checkoutOf, DEVELOP, devWork, verdictReply } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

test(
  "an integration review session that never replies is retried in a fresh session",
  async () => {
    let reviews = 0
    const h = await harness("silent-integration-review", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: () => {
        reviews += 1
        if (reviews === 1) {
          return ""
        }
        return verdictReply("ACCEPT")
      },
    })
    const report = await h.run()
    expect(report).toStartWith("completed:")
    expect(reviews).toBe(2)
    expect(
      h.logs.some((line) => line.includes("retrying the scope in a fresh review session")),
    ).toBe(true)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a lock release failure after landing keeps the landed report and names the stuck lock",
  async () => {
    const h = await harness("lock-release-failure", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    const realAcquire = checkpointLockModule.acquireLock
    const lock = spyOn(checkpointLockModule, "acquireLock").mockImplementation(
      async (root, slug) => {
        await realAcquire(root, slug)
        // The lock stays behind, exactly as an unremovable lock file would.
        return () =>
          Promise.reject(
            Object.assign(new Error("EACCES: permission denied, unlink 'run.lock'"), {
              code: "EACCES",
            }),
          )
      },
    )
    try {
      const report = await h.run()
      expect(report).toStartWith("completed:")
      expect(report).toContain(`${LOCK_RELEASE_FAILED_PREFIX}EACCES: permission denied`)
      expect(report).toContain("remove the plan's run lock before the next run")
      expect(
        h.logs.some((line) => line.includes("lock release after the run settled failed")),
      ).toBe(true)
      expect(
        await Bun.file(join(h.root, ".makina/factory/0001-add-math-module/run.lock")).exists(),
      ).toBe(true)
    } finally {
      lock.mockRestore()
    }
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a stop persisted during a silent integration review spawns no replacement review session",
  async () => {
    let reviews = 0
    const h = await harness("silent-review-stop", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: async () => {
        reviews += 1
        // Persisted before the monitor's next poll: the retry must observe it itself.
        await requestStop(h.root, "0001-add-math-module", "dashboard")
        return ""
      },
    })
    // No transport retry backoff: the no-reply surfaces before the monitor's next poll.
    h.config.agentRetries = 0
    const report = await h.run()
    expect(reviews).toBe(1)
    expect(report).toContain("stopped safely")
    expect(
      h.logs.some((line) => line.includes("retrying the scope in a fresh review session")),
    ).toBe(true)
    expect(
      h.api.created.filter((entry) =>
        String(entry.title).startsWith("Architect: integration review"),
      ),
    ).toHaveLength(1)
    expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.phase).toBe("stopped")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test("a vanished integration fixer restarts with the same findings and still converges", async () => {
  let fixers = 0
  const h = await harness("lost-integration-fixer", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ({ ordinal }) => {
      if (ordinal === 1) {
        return verdictReply("REJECT", [{ title: "correct the contract", severity: "major" }])
      }
      return verdictReply("ACCEPT")
    },
    integrationFix: async ({ prompt }) => {
      fixers += 1
      if (fixers === 1) {
        throw new Error("Session.NotFoundError: fixer deleted")
      }
      await writeFile(
        join(checkoutOf(prompt), "docs", "lost-fixer-recovery.md"),
        "the reported finding was fixed\n",
      )
      return "Fixed the reported finding."
    },
  })
  const report = await h.run()
  expect(report).toStartWith("completed:")
  expect(fixers).toBe(2)
  expect(
    h.logs.some((line) => line.includes("starting a fresh fixer with the same findings")),
  ).toBe(true)
  expect(await loadCheckpoint(h.root, "0001-add-math-module")).toMatchObject({ phase: "landed" })
})

test(
  "a fixer that exhausts its no-reply restarts leaves its partial work uncommitted for guarded resume",
  async () => {
    let fixers = 0
    const h = await harness("silent-integration-fixer", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: () =>
        verdictReply("REJECT", [{ title: "correct the contract", severity: "major" }]),
      integrationFix: async ({ prompt }) => {
        fixers += 1
        await writeFile(join(checkoutOf(prompt), "docs", `partial-fix-${fixers}.md`), "partial\n")
        return ""
      },
    })
    const report = await h.run().catch((error: unknown) => String(error))
    expect(report).toContain("session produced no assistant reply")
    const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
    if (!checkpoint) {
      throw new Error("missing fixture checkpoint")
    }
    expect(checkpoint.phase).toBe("failed")
    const fixerSessions = h.api.created.filter((entry) =>
      String(entry.title).startsWith("Architect: integration fix"),
    )
    expect(fixerSessions).toHaveLength(ROLE_SESSION_RECOVERY_BUDGET + 1)
    // The exhausted no-reply failure is terminal, so the host never commits the
    // unreviewed partial edits; they stay dirty for the guarded integration-edit resume.
    const history = await gitOk(h.root, ["log", "--format=%s", checkpoint.planBranch])
    expect(history).not.toContain("chore: address integration round")
    const dirty = await gitOk(checkpoint.integrationWorktree, ["status", "--porcelain"])
    expect(dirty).toContain("docs/partial-fix-1.md")
    expect(h.logs.some((line) => line.includes("restarting the round in fresh sessions"))).toBe(
      false,
    )
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test("deleting the invoking session mid-run continues integration in durable parentless roles", async () => {
  let loseParent: (() => void) | undefined
  const h = await harness("lost-invoking-session", "true", {
    develop: async ({ prompt }) => {
      const reply = await devWork(prompt)
      loseParent?.()
      return reply
    },
    review: ACCEPT,
    integration: ACCEPT,
  })
  loseParent = () => h.api.loseSession("fake-parent")
  const report = await h.run()
  expect(report).toStartWith("completed:")
  expect(h.api.created.some((entry) => !("parentID" in entry))).toBe(true)
  expect(await loadCheckpoint(h.root, "0001-add-math-module")).toMatchObject({ phase: "landed" })
})

test("task gates cannot certify a checkout by changing its approved proof artifacts", async () => {
  const h = await harness("mutating-task-gate", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  h.config.gates = [
    {
      name: "record-mutation",
      scope: "task",
      command: `printf drift > ${PLAN_RECORD_PATH}/ARCHITECTURE.md`,
    },
  ]
  expect(await h.run()).toContain("Task gate changed the approved plan record")
  expect(h.api.created.some((entry) => String(entry.title).startsWith("Reviewer:"))).toBe(false)
})
