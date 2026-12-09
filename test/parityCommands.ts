/** The parity suite's typed commands: what a person is told by `/makina-retry-task` on each host. */
import { expect, test } from "bun:test"
import { runHostCommand } from "@makina/claude/commands.ts"
import {
  MAIN_CHAT,
  OPENCODE,
  PARITY_TEST_TIMEOUT_MS,
  PLAN_RECORD,
  PLAN_SLUG,
} from "@makina/claude/test/parityFixtures.ts"
import { RETRY_TASK_COMMAND_NAME } from "@makina/core/commandText.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { registerLiveTaskRetry } from "@makina/core/liveTaskRetry.ts"
import { noop } from "@makina/core/noop.ts"
import { startMakina } from "@makina/core/plugin.ts"
import type { SessionApi } from "@makina/core/sessions.ts"
import { withStateHome } from "@makina/core/test/env.ts"
import { makinaHost } from "@makina/opencode/test/pluginHooks.ts"
import type { Hosted } from "./parityHosts.ts"

/** The one task of the parity plan. */
const TASK = "add-math-functions"

/**
 * What the person is told by a typed `/makina-retry-task <args>` on `host`: OpenCode's notices in the
 * conversation, and the second host's reply, which its mod shows. Both are one text.
 */
async function toldBy(host: Hosted, name: string, args: string): Promise<string> {
  if (host.name !== OPENCODE) {
    const result = await runHostCommand({ projectDir: host.root, sessionId: MAIN_CHAT }, name, args)
    if (result.ok) {
      return result.text
    }
    return result.message
  }
  const notices: string[] = []
  const noticing: SessionApi = {
    ...host.api,
    synthetic: (input) => {
      notices.push(String(input.description))
      return host.api.synthetic?.(input) ?? Promise.resolve()
    },
  }
  const { host: made, commands } = makinaHost(noticing, host.root)
  const unload = await withStateHome("parity-retry-task-", () => startMakina(made, { log: noop }))
  try {
    await commands.get(name)?.execute({
      [SESSION_ID_FIELD]: MAIN_CHAT,
      prompt: { text: `/${name} ${args}` },
      delivery: "steer",
    } as never)
  } finally {
    await unload()
  }
  return notices.join("\n")
}

/** The retry of one failed task, which both hosts answer in the same words. */
function retryScenarios(
  hostName: string,
  hostFor: (name: string, proof: boolean) => Promise<Hosted>,
): void {
  test(
    "a live run takes a failed task back and the person is told so in the same words",
    async () => {
      const host = await hostFor(hostName, true)
      const asked: string[] = []
      const release = await registerLiveTaskRetry(host.root, PLAN_SLUG, (taskId) => {
        asked.push(taskId)
        return Promise.resolve("retried")
      })
      try {
        expect(await toldBy(host, RETRY_TASK_COMMAND_NAME, `1 ${TASK}`)).toBe(
          `Retrying ${TASK} of ${PLAN_SLUG} in its live run with a fresh budget.`,
        )
      } finally {
        release()
      }
      expect(asked).toEqual([TASK])
    },
    PARITY_TEST_TIMEOUT_MS,
  )

  test(
    "a task that has not failed is refused in the same words, and the plan record is left as it was",
    async () => {
      const host = await hostFor(hostName, true)
      const before = await Bun.file(`${host.root}/${PLAN_RECORD}/STATUS.md`).text()
      expect(await toldBy(host, RETRY_TASK_COMMAND_NAME, `1 ${TASK}`)).toBe(
        `Task ${TASK} of ${PLAN_SLUG} has not failed; nothing was retried.`,
      )
      expect(await Bun.file(`${host.root}/${PLAN_RECORD}/STATUS.md`).text()).toBe(before)
    },
    PARITY_TEST_TIMEOUT_MS,
  )
}

export { retryScenarios }
