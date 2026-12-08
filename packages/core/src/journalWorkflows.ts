/**
 * Records what a host asks of a plugin instance: every tool call, command and directly started workflow, with what
 * came back or how it failed, and everything it starts, in that instance's journal.
 */
import type { DirectWorkflows } from "./directWorkflows.ts"
import { journalEvent, journalFailure, withJournal } from "./journal.ts"
import type { Journal } from "./journalWriter.ts"
import type { MakinaCommand, MakinaTool, MakinaToolResult } from "./pluginContract.ts"

/** Runs `work` as the call named `name`: its request, then its result or its failure. */
function journaledCall<T>(
  journal: Journal,
  call: { readonly kind: string; readonly name: string; readonly request: unknown },
  work: () => Promise<T>,
): Promise<T> {
  const { kind, name, request } = call
  return withJournal(journal, async () => {
    journalEvent(`${kind}.call`, { name, request })
    try {
      const result = await work()
      journalEvent(`${kind}.result`, { name, result })
      return result
    } catch (error) {
      journalFailure(`${kind} ${name}`, error)
      throw error
    }
  })
}

function journaledTools(journal: Journal, tools: readonly MakinaTool[]): MakinaTool[] {
  return tools.map((tool) => ({
    ...tool,
    execute: (input, execution) =>
      journaledCall(
        journal,
        { kind: "tool", name: tool.name, request: { input, session: execution.sessionID } },
        () => tool.execute(input, execution),
      ),
  }))
}

function journaledCommands(journal: Journal, commands: readonly MakinaCommand[]): MakinaCommand[] {
  return commands.map((command) => ({
    ...command,
    execute: (request) =>
      journaledCall(journal, { kind: "command", name: command.name, request }, () =>
        command.execute(request),
      ),
  }))
}

/** The direct workflows, each start recorded; the planning phase is only read, many times over, and is not. */
function journaledWorkflows(journal: Journal, direct: DirectWorkflows): DirectWorkflows {
  const recorded =
    <Request, Result = MakinaToolResult>(
      name: string,
      start: (request: Request) => Promise<Result>,
    ) =>
    (request: Request) =>
      journaledCall(journal, { kind: "workflow", name, request }, () => start(request))
  return {
    startImplementation: recorded("implementation", direct.startImplementation),
    startAutoImplementation: recorded("auto implementation", direct.startAutoImplementation),
    startItemImplementation: recorded("item implementation", direct.startItemImplementation),
    startRepair: recorded("repair", direct.startRepair),
    requestRestatement: recorded("restatement", direct.requestRestatement),
    startRestatedPlanning: recorded("planning", direct.startRestatedPlanning),
    planningStatus: direct.planningStatus,
    watch: recorded("watch", direct.watch),
  }
}

export { journaledCall, journaledCommands, journaledTools, journaledWorkflows }
