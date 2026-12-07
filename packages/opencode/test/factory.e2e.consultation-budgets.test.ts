import { expect, test } from "bun:test"
import { MAX_CONSULTATIONS } from "@makina/core/taskFailureConsult.ts"
import { failedReport } from "@makina/core/test/developerReport.ts"
import {
  consultations,
  savedTask,
  sessionsTitled,
  TASK_FILE,
  VIABLE,
} from "./factoryE2eConsultation.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, devWork } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

test(
  "consultations are bounded per task: once spent, the next developer failure goes straight to the architect",
  async () => {
    const h = await harness("consult-budget", "true", {
      develop: ({ task: file, ordinal, prompt }) => {
        if (file === TASK_FILE && ordinal <= MAX_CONSULTATIONS + 1) {
          return failedReport(`Failure ${ordinal}`, ["Tried"], ["failed"])
        }
        return devWork(prompt)
      },
      architect: () => VIABLE,
      takeover: ({ prompt }) => devWork(prompt),
      review: ACCEPT,
    })
    h.config.developerRetries = MAX_CONSULTATIONS + 1
    expect(await h.run()).toStartWith("completed:")
    expect(consultations(h)).toHaveLength(MAX_CONSULTATIONS)
    expect(sessionsTitled(h, "Developer: 0101")).toBe(MAX_CONSULTATIONS + 1)
    expect(sessionsTitled(h, "Architect: 0101")).toBe(1)
    const task = await savedTask(h)
    expect(task?.consultations).toBe(MAX_CONSULTATIONS)
    expect(task?.architectTakenOver).toBe(true)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a consultation never outlives the developer retry budget it would spend",
  async () => {
    const h = await harness("consult-no-retry-left", "true", {
      develop: ({ task: file, prompt }) => {
        if (file !== TASK_FILE) {
          return devWork(prompt)
        }
        return failedReport("Stuck", ["Tried"], ["failed"])
      },
      architect: () => VIABLE,
      takeover: ({ prompt }) => devWork(prompt),
      review: ACCEPT,
    })
    h.config.developerRetries = 0
    expect(await h.run()).toStartWith("completed:")
    expect(consultations(h)).toHaveLength(0)
    expect(sessionsTitled(h, "Architect: 0101")).toBe(1)
    expect((await savedTask(h))?.architectTakenOver).toBe(true)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "an explicit retry of the failed task refreshes its consultations, and its architect keeps the task",
  async () => {
    const state = { broken: true }
    const isBroken = (): boolean => state.broken
    const h = await harness("consult-retry-refresh", "true", {
      develop: ({ task: file, prompt }) => {
        if (file !== TASK_FILE) {
          return devWork(prompt)
        }
        return failedReport("Stuck", ["Tried"], ["failed"])
      },
      architect: () => VIABLE,
      takeover: ({ prompt }) => {
        if (isBroken()) {
          throw new Error("architect model unavailable")
        }
        return devWork(prompt)
      },
      review: ACCEPT,
    })
    h.config.agentRetries = 1
    h.config.agentRetryBackoffMs = 1
    expect(await h.run()).toStartWith("failed:")
    expect((await savedTask(h))?.consultations).toBe(MAX_CONSULTATIONS)
    state.broken = false
    expect(await h.run()).toStartWith("completed:")
    const task = await savedTask(h)
    expect(task?.consultations).toBe(0)
    expect(task?.architectTakenOver).toBe(true)
  },
  FACTORY_TEST_TIMEOUT_MS,
)
