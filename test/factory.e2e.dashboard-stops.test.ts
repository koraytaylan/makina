import { expect, test } from "bun:test"
import { loadCheckpoint, stopRequestPath } from "../src/checkpoint.ts"
import { requestStop } from "../src/checkpointStop.ts"
import { gitOk } from "../src/git.ts"
import { GATE_CORRECTION_LEAD } from "../src/prompts.ts"
import { INTERRUPT_WAIT } from "./factoryE2eConflictHelpers.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks, roots } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, DEVELOP, devWork, verdictReply } from "./factoryE2eScripts.ts"
import { interruptedByKillSwitch } from "./factoryE2eTaskHelpers.ts"
import { pollUntil } from "./timing.ts"

registerFactoryE2eHooks()

test(
  "a dashboard stop cancels a running task gate without failing the task or spending its budgets",
  async () => {
    const gateDelaySeconds = 60
    const promptCancellationMs = 30_000
    const h = await harness("stop-during-gate", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    // Fixture state lives outside the repository so the base checkout stays clean.
    const once = `${h.root}-stopped-once`
    roots.push(once)
    const marker = stopRequestPath(h.root, "0001-add-math-module")
    h.config.gates = [
      {
        name: "slow",
        scope: "task",
        command: `if [ ! -e '${once}' ]; then : > '${once}' && printf '%s' '{"source":"dashboard"}' > '${marker}' && sleep ${gateDelaySeconds}; fi`,
      },
    ]
    // Even a host that cannot interrupt the coordinator's tool call must not defer the stop.
    h.api.interrupt = (input) => {
      h.api.interrupted.push(input.sessionID)
      return Promise.resolve(undefined)
    }
    const started = Date.now()
    const stopped = await h.run()
    expect(Date.now() - started).toBeLessThan(promptCancellationMs)
    expect(stopped).toStartWith("stopped safely:")
    expect(stopped).toContain("reason: stop requested from the dashboard")
    const task = (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks["add-math-functions"]
    expect(task?.stage).toBe("gate")
    expect(task?.gateAttempts).toBe(0)
    expect(task?.developerFailureCount ?? 0).toBe(0)
    expect(task?.failureReason).toBeUndefined()
    expect(await gitOk(h.root, ["log", "--all", "--format=%s"])).not.toContain(
      "mark task add-math-functions failed",
    )
    expect(
      h.api.activity.some((entry) => String(entry.text).includes("Task add-math-functions failed")),
    ).toBe(false)
    expect(await h.run()).toStartWith("completed:")
    // The resumed task continues at its persisted gate stage instead of redeveloping.
    expect(
      h.api.prompts.filter(
        (prompt) =>
          prompt.startsWith("You are the factory developer") &&
          prompt.includes("# Task 0101-add-math-functions"),
      ),
    ).toHaveLength(1)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a dashboard stop during a task review discards the verdict and resumes with a fresh review",
  async () => {
    let reviews = 0
    const h = await harness("stop-during-review", "true", {
      develop: DEVELOP,
      review: async () => {
        reviews += 1
        if (reviews === 1) {
          // The stop lands while the reviewer is mid-turn; the verdict it sends
          // only after the host interrupts it must not count.
          const interrupted = h.api.interrupted.length
          await requestStop(h.root, "0001-add-math-module", "dashboard")
          await pollUntil(() => h.api.interrupted.length > interrupted, INTERRUPT_WAIT)
        }
        return verdictReply("ACCEPT")
      },
      integration: ACCEPT,
    })
    const stopped = await h.run()
    expect(stopped).toStartWith("stopped safely:")
    expect(stopped).toContain("reason: stop requested from the dashboard")
    const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
    expect(checkpoint?.phase).toBe("stopped")
    expect(checkpoint?.stopReason).toBe("stop requested from the dashboard")
    const task = checkpoint?.tasks["add-math-functions"]
    expect(task?.stage).toBe("review")
    expect(task?.reviewAttempts).toBe(0)
    expect(task?.developerFailureCount ?? 0).toBe(0)
    expect(task?.failureReason).toBeUndefined()
    expect(task?.landingOid).toBeUndefined()
    expect(await gitOk(h.root, ["log", "--all", "--format=%s"])).not.toContain(
      "mark task add-math-functions failed",
    )
    const reviewsBeforeResume = reviews
    expect(await h.run()).toStartWith("completed:")
    // The resumed task is reviewed afresh at its persisted stage instead of redeveloping.
    expect(reviews).toBeGreaterThan(reviewsBeforeResume)
    expect(
      h.api.prompts.filter(
        (prompt) =>
          prompt.startsWith("You are the factory developer") &&
          prompt.includes("# Task 0101-add-math-functions"),
      ),
    ).toHaveLength(1)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test.each(["develop", "review"] as const)(
  "a kill-switch stop that interrupts a %s turn before the stop poll keeps every task budget",
  async (role) => {
    let interrupted = false
    /** Interrupt only the first task's first turn in the chosen role. */
    const interrupts = (kind: string, task: string): boolean => {
      if (interrupted || kind !== role || !task.startsWith("0101-")) {
        return false
      }
      interrupted = true
      return true
    }
    const h = await harness(`stop-interrupts-${role}`, "true", {
      develop: ({ prompt, task }) => {
        if (interrupts("develop", task)) {
          return interruptedByKillSwitch(h.root)
        }
        return devWork(prompt)
      },
      takeover: DEVELOP,
      review: ({ task }) => {
        if (interrupts("review", task)) {
          return interruptedByKillSwitch(h.root)
        }
        return verdictReply("ACCEPT")
      },
      integration: ACCEPT,
    })
    const stopped = await h.run()
    expect(stopped).toStartWith("stopped safely:")
    expect(stopped).toContain("reason: stop requested from the dashboard")
    const saved = (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks[
      "add-math-functions"
    ]
    // The interrupted turn is neither a developer failure, a review delivery escalation nor a
    // lost session: the task keeps its stage and every persisted budget.
    expect(saved?.stage).toBe(role)
    expect(saved?.developerFailureCount ?? 0).toBe(0)
    expect(saved?.developerFailures ?? []).toEqual([])
    expect(saved?.architectTakenOver ?? false).toBe(false)
    expect(saved?.transientRetries).toBe(0)
    expect(saved?.reviewAttempts).toBe(0)
    expect(saved?.failureReason).toBeUndefined()
    expect(await gitOk(h.root, ["log", "--all", "--format=%s"])).not.toContain(
      "mark task add-math-functions failed",
    )
    expect(h.api.created.some((entry) => String(entry.title).startsWith("Architect: 0101"))).toBe(
      false,
    )
    expect(await h.run()).toStartWith("completed:")
    expect(h.api.created.some((entry) => String(entry.title).startsWith("Architect: 0101"))).toBe(
      false,
    )
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "task gates that rewrite project files fail their proof instead of reaching review",
  async () => {
    const h = await harness("gate-rewrites-source", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    const once = `${h.root}-rewritten-once`
    roots.push(once)
    h.config.gates = [
      {
        name: "formatter",
        scope: "task",
        command: `if [ ! -e '${once}' ]; then : > '${once}' && printf '// gate edit\\n' >> src/mathmod.ts; fi`,
      },
    ]
    expect(await h.run()).toStartWith("completed:")
    const task = (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks["add-math-functions"]
    expect(task?.gateAttempts).toBe(1)
    expect(task?.gateCorrections).toBe(1)
    expect(task?.developerFailureCount ?? 0).toBe(0)
    const retry = h.api.prompts.find((prompt) => prompt.includes(GATE_CORRECTION_LEAD))
    expect(retry).toContain("gate 'formatter' changed project files or Git state")
    // The gate's own failure names the cause; no second, sweep-wide failure repeats it.
    expect(retry).not.toContain("Task gates changed project files")
  },
  FACTORY_TEST_TIMEOUT_MS,
)
