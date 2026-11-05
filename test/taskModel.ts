import { parseJsonText } from "../src/jsonSpans.ts"
import { executeTaskAction } from "../src/taskAction.ts"
import type { TaskProgress } from "../src/taskOrchestratorTypes.ts"

const INITIAL_STAGE = /# Initial stage\n(\S+)/u

/** Deterministic model loop that calls the real scoped task tool, never drives the factory itself. */
interface TaskModelInput {
  sessionId: string
  prompt: string
  signal: AbortSignal
  decide?: (packet: string) => Promise<string> | string
  invoke?: typeof executeTaskAction
  observe?: (action: string, stage: string) => void
}

function runTaskModel(input: TaskModelInput): Promise<string> {
  return modelStep(input, INITIAL_STAGE.exec(input.prompt)?.[1] ?? "develop")
}

async function modelStep(
  input: TaskModelInput,
  stage: string,
  advice = "",
  evidence = "",
): Promise<string> {
  let role: "developer" | "reviewer"
  if (stage === "review") {
    role = "reviewer"
  } else {
    role = "developer"
  }
  let choice: string
  if (advice) {
    choice = `\nArchitect guidance:\n${advice}`
  } else {
    choice = ""
  }
  let choice2: string
  if (evidence) {
    choice2 = `\nPrevious stage evidence:\n${evidence}`
  } else {
    choice2 = ""
  }
  const packet = `${input.prompt}\n\n# Required delegate\n${role}\n\n# Current stage\n${stage}${choice}${choice2}`
  const text =
    (await input.decide?.(packet)) ??
    JSON.stringify({ role, instructions: "Follow the approved packet and prove the work." })
  const request = parseJsonText(text) as { role?: string; instructions?: string } | undefined
  if (request === undefined) {
    return text
  }
  if (request.role !== role && request.role !== "architect") {
    return text
  }
  let action: "architect" | "advance"
  if (request.role === "architect") {
    action = "architect"
  } else {
    action = "advance"
  }
  input.observe?.(action, stage)
  const progress = await (input.invoke ?? executeTaskAction)(
    input.sessionId,
    { action, instructions: request.instructions },
    input.signal,
  )
  return afterAction(input, action, progress)
}

function afterAction(
  input: TaskModelInput,
  action: string,
  progress: TaskProgress,
): Promise<string> {
  if (progress.done) {
    return Promise.resolve(`Verified task ${progress.stage}: ${progress.evidence}`)
  }
  let choice3: string
  if (action === "architect") {
    choice3 = progress.evidence
  } else {
    choice3 = ""
  }
  return modelStep(input, progress.stage, choice3, progress.evidence)
}

export type { TaskModelInput }
export { runTaskModel }
