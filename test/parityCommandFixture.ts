/** Run typed commands through either host, observing the text told to the person. */
import { runHostCommand } from "@makina/claude/commands.ts"
import { createClaudeHost } from "@makina/claude/host.ts"
import { engineConfig } from "@makina/claude/test/claudeLifecycleFixtures.ts"
import { MAIN_CHAT, OPENCODE } from "@makina/claude/test/parityFixtures.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { noop } from "@makina/core/noop.ts"
import { startMakina } from "@makina/core/plugin.ts"
import type { MakinaHost } from "@makina/core/pluginContract.ts"
import type { SessionApi } from "@makina/core/sessions.ts"
import { withStateHome } from "@makina/core/test/env.ts"
import { STEP_WAIT_MS, within } from "@makina/core/test/timing.ts"
import { makinaHost } from "@makina/opencode/test/pluginHooks.ts"
import type { Hosted } from "./parityHosts.ts"

interface CommandObservation {
  readonly waitFor?: string
  readonly beforeAdmission?: () => void
}

function observeAdmission(host: MakinaHost, beforeAdmission?: () => void): MakinaHost {
  const bind = host.bindDirectWorkflows
  if (!(beforeAdmission && bind)) {
    return host
  }
  return {
    ...host,
    bindDirectWorkflows: (direct) =>
      bind({
        ...direct,
        startImplementation: (start) => {
          beforeAdmission()
          return direct.startImplementation(start)
        },
      }),
  }
}

async function toldByClaude(
  host: Hosted,
  name: string,
  args: string,
  observation: CommandObservation,
): Promise<string> {
  const { host: made, commands } = createClaudeHost(engineConfig(host.root, MAIN_CHAT))
  const observed = observeAdmission(made, observation.beforeAdmission)
  const unload = await withStateHome("parity-command-", () => startMakina(observed, { log: noop }))
  try {
    const result = await runHostCommand(
      { projectDir: host.root, sessionId: MAIN_CHAT, commands },
      name,
      args,
    )
    if (result.ok) {
      return result.text
    }
    return result.message
  } finally {
    await unload()
  }
}

/** OpenCode notices and Claude Code's direct command reply, each as one text. */
async function toldBy(
  host: Hosted,
  name: string,
  args: string,
  observation: CommandObservation = {},
): Promise<string> {
  if (host.name !== OPENCODE) {
    return toldByClaude(host, name, args, observation)
  }
  const { waitFor, beforeAdmission } = observation
  const notices: string[] = []
  const outcome = Promise.withResolvers<void>()
  const noticing: SessionApi = {
    ...host.api,
    synthetic: (input) => {
      const text = String(input.description)
      notices.push(text)
      if (text.startsWith("Implementing ")) {
        beforeAdmission?.()
      }
      if (waitFor && text.includes(waitFor)) {
        outcome.resolve()
      }
      return host.api.synthetic?.(input) ?? Promise.resolve()
    },
  }
  const { host: made, commands } = makinaHost(noticing, host.root)
  const unload = await withStateHome("parity-command-", () => startMakina(made, { log: noop }))
  let text = `/${name}`
  if (args !== "") {
    text = `/${name} ${args}`
  }
  try {
    await commands.get(name)?.execute({
      [SESSION_ID_FIELD]: MAIN_CHAT,
      prompt: { text },
      delivery: "steer",
    } as never)
    if (waitFor) {
      await within(outcome.promise, waitFor, STEP_WAIT_MS)
    }
  } finally {
    await unload()
  }
  return notices.join("\n")
}

export { toldBy }
