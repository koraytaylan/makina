import { executeTaskAction, type TaskProgress } from "../src/taskOrchestrator.ts"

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
  const role = stage === "review" ? "reviewer" : "developer"
  const packet = `${input.prompt}\n\n# Required delegate\n${role}\n\n# Current stage\n${stage}${advice ? `\nArchitect guidance:\n${advice}` : ""}${evidence ? `\nPrevious stage evidence:\n${evidence}` : ""}`
  const text =
    (await input.decide?.(packet)) ??
    JSON.stringify({ role, instructions: "Follow the approved packet and prove the work." })
  let request: { role?: string; instructions?: string }
  try {
    request = JSON.parse(text) as typeof request
  } catch {
    return text
  }
  if (request.role !== role && request.role !== "architect") {
    return text
  }
  const action = request.role === "architect" ? "architect" : "advance"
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
  return modelStep(
    input,
    progress.stage,
    action === "architect" ? progress.evidence : "",
    progress.evidence,
  )
}

export { runTaskModel }
export type { TaskModelInput }
