import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { TaskStageEvent } from "@makina/core/factoryTypes.ts"
import { failedReport, planBlockerReport } from "@makina/core/test/developerReport.ts"
import {
  BLOCKED,
  BLOCKED_REASON,
  consultations,
  DIRECTION,
  savedTask,
  sessionsTitled,
  TASK,
  TASK_FILE,
  VIABLE,
} from "./factoryE2eConsultation.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, checkoutOf, devWork } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

test(
  "a developer's FAILED report is put to one architect consultation, and a viable path returns the task to a fresh developer with its direction, under the host's stage drive",
  async () => {
    const events: TaskStageEvent[] = []
    const h = await harness(
      "consult-viable",
      "true",
      {
        develop: ({ task: file, ordinal, prompt }) => {
          if (file !== TASK_FILE) {
            return devWork(prompt)
          }
          if (ordinal === 1) {
            return failedReport(
              "The accumulator cannot hold the input",
              ["Wrote one"],
              ["overflow"],
            )
          }
          expect(prompt).toContain("Architect consultation:")
          expect(prompt).toContain(`Viable developer path: ${DIRECTION}`)
          return devWork(prompt)
        },
        architect: () => VIABLE,
        takeover: () => {
          throw new Error("a viable consultation must not reach the architect takeover")
        },
        review: ACCEPT,
      },
      {
        onTaskStage: (event) => {
          if (!("agent" in event)) {
            events.push(event)
          }
        },
      },
    )
    expect(await h.run()).toStartWith("completed:")
    const stages = events.filter((event) => event.task === TASK).map((event) => event.stage)
    expect(stages).not.toContain("architect")
    expect(stages.filter((stage) => stage === "develop").length).toBeGreaterThan(1)
    expect(h.api.prompts.some((text) => text.includes(`Viable developer path: ${DIRECTION}`))).toBe(
      true,
    )
    expect(consultations(h)).toHaveLength(1)
    expect(consultations(h)[0]).toContain("# The developer's task packet")
    expect(consultations(h)[0]).toContain("The accumulator cannot hold the input")
    expect(sessionsTitled(h, "Developer: 0101")).toBe(2)
    expect(sessionsTitled(h, "Architect: 0101")).toBe(0)
    const task = await savedTask(h)
    expect(task?.consultations).toBe(1)
    expect(task?.developerFailureCount).toBe(1)
    expect(task?.architectTakenOver).toBeFalsy()
    expect(task?.developerFailures?.[0]?.consultation).toBe(`Viable developer path: ${DIRECTION}`)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a consultation that finds no developer path hands the task to the architect, who reads its reason",
  async () => {
    const h = await harness("consult-blocked", "true", {
      develop: ({ task: file, prompt }) => {
        if (file !== TASK_FILE) {
          return devWork(prompt)
        }
        return failedReport("The proof reads a file I may not edit", ["Read"], ["touches"])
      },
      architect: () => BLOCKED,
      takeover: ({ prompt }) => {
        expect(prompt).toContain(`No developer path: ${BLOCKED_REASON}`)
        return devWork(prompt)
      },
      review: ACCEPT,
    })
    expect(await h.run()).toStartWith("completed:")
    expect(consultations(h)).toHaveLength(1)
    expect(sessionsTitled(h, "Developer: 0101")).toBe(1)
    expect(sessionsTitled(h, "Architect: 0101")).toBe(1)
    const task = await savedTask(h)
    expect(task?.architectTakenOver).toBe(true)
    expect(task?.consultations).toBeUndefined()
    expect(task?.developerFailures?.[0]?.consultation).toBe(`No developer path: ${BLOCKED_REASON}`)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a developer-reported plan blocker is consulted too, so a contradiction the contract resolves costs a developer retry, not a takeover",
  async () => {
    const h = await harness("consult-plan-blocker", "true", {
      develop: ({ task: file, ordinal, prompt }) => {
        if (file !== TASK_FILE) {
          return devWork(prompt)
        }
        if (ordinal === 1) {
          return planBlockerReport("The packet contradicts itself", ["Read it"], ["contradiction"])
        }
        return devWork(prompt)
      },
      architect: () => VIABLE,
      takeover: () => {
        throw new Error("a viable consultation must not reach the architect takeover")
      },
      review: ACCEPT,
    })
    expect(await h.run()).toStartWith("completed:")
    expect(consultations(h)).toHaveLength(1)
    expect(sessionsTitled(h, "Architect: 0101")).toBe(0)
    expect((await savedTask(h))?.consultations).toBe(1)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a consultation whose reply is no verdict, even after a format correction, leaves the escalation as it was",
  async () => {
    const h = await harness("consult-no-verdict", "true", {
      develop: ({ task: file, prompt }) => {
        if (file !== TASK_FILE) {
          return devWork(prompt)
        }
        return failedReport("Stuck", ["Tried"], ["failed"])
      },
      architect: () => "I would try again.",
      takeover: ({ prompt }) => devWork(prompt),
      review: ACCEPT,
    })
    expect(await h.run()).toStartWith("completed:")
    expect(consultations(h)).toHaveLength(2)
    expect(sessionsTitled(h, "Architect: 0101")).toBe(1)
    const task = await savedTask(h)
    expect(task?.architectTakenOver).toBe(true)
    expect(task?.consultations).toBeUndefined()
    expect(task?.developerFailures?.[0]?.consultation).toBeUndefined()
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a format correction that finds a viable path where the consultation's first reply said BLOCKED is no verdict and buys no developer retry",
  async () => {
    let replies = 0
    const h = await harness("consult-flipped", "true", {
      develop: ({ task: file, prompt }) => {
        if (file !== TASK_FILE) {
          return devWork(prompt)
        }
        return failedReport("Stuck", ["Tried"], ["failed"])
      },
      architect: () => {
        replies += 1
        if (replies === 1) {
          // Blocked, with a key the verdict's grammar does not allow.
          return JSON.stringify({ verdict: "BLOCKED", reason: BLOCKED_REASON, status: "FAILED" })
        }
        return VIABLE
      },
      takeover: ({ prompt }) => devWork(prompt),
      review: ACCEPT,
    })
    expect(await h.run()).toStartWith("completed:")
    expect(consultations(h)).toHaveLength(2)
    expect(sessionsTitled(h, "Developer: 0101")).toBe(1)
    expect(sessionsTitled(h, "Architect: 0101")).toBe(1)
    const task = await savedTask(h)
    expect(task?.architectTakenOver).toBe(true)
    expect(task?.consultations).toBeUndefined()
    expect(task?.developerFailures?.[0]?.consultation).toBeUndefined()
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a consultation that edits the checkout is restored, its viable verdict is not used and the task goes to the architect",
  async () => {
    let stray = ""
    const h = await harness("consult-mutates", "true", {
      develop: ({ task: file, prompt }) => {
        if (file !== TASK_FILE) {
          return devWork(prompt)
        }
        return failedReport("Stuck", ["Tried"], ["failed"])
      },
      architect: async ({ prompt }) => {
        stray = join(checkoutOf(prompt), "stray-consultation-edit.txt")
        await writeFile(stray, "an edit a read-only architect must not make\n")
        return VIABLE
      },
      takeover: ({ prompt }) => {
        expect(existsSync(stray)).toBe(false)
        return devWork(prompt)
      },
      review: ACCEPT,
    })
    expect(await h.run()).toStartWith("completed:")
    expect(stray).not.toBe("")
    expect(sessionsTitled(h, "Developer: 0101")).toBe(1)
    expect(sessionsTitled(h, "Architect: 0101")).toBe(1)
    expect((await savedTask(h))?.consultations).toBeUndefined()
  },
  FACTORY_TEST_TIMEOUT_MS,
)
