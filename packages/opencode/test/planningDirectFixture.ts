/** The shared fixture of the direct-planning suites: a math repository, its planner and readers of what the planning did. */
import { afterEach, beforeEach } from "bun:test"
import { mkdir, mkdtemp, realpath } from "node:fs/promises"
import { join } from "node:path"
import { fixtureScratchRoot } from "@makina/core/execution.ts"
import { noop } from "@makina/core/noop.ts"
import { Planning } from "@makina/core/planning.ts"
import type { DirectPlanningPhase, PlanningAsk } from "@makina/core/planningDirect.ts"
import type { PlanningQuestion } from "@makina/core/planningQuestion.ts"
import { REPORT_FRAME } from "@makina/core/sessionActivity.ts"
import { assignEnv, captureEnv } from "@makina/core/test/env.ts"
import { removeFixtures } from "@makina/core/test/execution.ts"
import { mathRepository } from "@makina/core/test/planFixture.ts"
import { neutralView } from "./neutralSession.ts"
import { PlanningApi } from "./planningApi.ts"
import { signal } from "./planningApiState.ts"

const TEST_TIMEOUT_MS = 30_000
const DISCOVERY_TITLE = "Architect: planning discovery"
const roots: string[] = []
const planners: Planning[] = []
const restoreEnv = captureEnv(["XDG_STATE_HOME"])
let stateHome = ""

const core = { slug: "math-core", objective: "Provide integer addition", dependsOn: [] }
const width: PlanningQuestion = {
  question: "Which integer width?",
  header: "Width",
  options: ["32-bit", "64-bit"],
  recommended: 1,
}

/** Registers the state home and fixture teardown each direct-planning test file shares. */
function registerDirectPlanningHooks(): void {
  beforeEach(async () => {
    await mkdir(fixtureScratchRoot(), { recursive: true })
    stateHome = await realpath(await mkdtemp(join(fixtureScratchRoot(), "planning-direct-state-")))
    assignEnv("XDG_STATE_HOME", stateHome)
  })

  afterEach(async () => {
    await Promise.all(planners.splice(0).map((planner) => planner.dispose()))
    await removeFixtures([...roots.splice(0), stateHome])
    restoreEnv()
  })
}

async function plannerFor(): Promise<{ root: string; api: PlanningApi; planner: Planning }> {
  const root = await mkdtemp(join(fixtureScratchRoot(), "planning-direct-"))
  roots.push(root)
  await mathRepository(
    root,
    `base_branch = "main"\nconcurrency = 1\n[models]\narchitect = "test/architect#high"\nreviewer = "test/reviewer#medium"\n[caps]\nplan_critic_iterations = 2\nintegration_review_iterations = 2\n`,
  )
  const api = new PlanningApi(root)
  const planner = new Planning(neutralView(api), () => Promise.resolve(true), noop, {
    toolCalling: "direct",
  })
  api.planner = planner
  planners.push(planner)
  return { root, api, planner }
}

function proposal(fields: Record<string, unknown> = {}): string {
  return JSON.stringify({ slug: "math-tools", plans: [core], decisions: [], ...fields })
}

/** The direct planning of `objective`, recording its phases and the questions it asked. */
function plan(
  planner: Planning,
  options: { ask?: PlanningAsk; sessionId?: string; signal?: AbortSignal; reference?: string } = {},
) {
  const phases: (DirectPlanningPhase | undefined)[] = []
  const asked: (readonly PlanningQuestion[])[] = []
  const ask: PlanningAsk = (questions, askSignal) => {
    asked.push(questions)
    return options.ask?.(questions, askSignal) ?? Promise.resolve(undefined)
  }
  const settled = planner.planDirectly({
    sessionId: options.sessionId ?? crypto.randomUUID(),
    objective: "Build math",
    reference: options.reference,
    ask,
    signal: options.signal ?? signal(),
    onPhase: (phase) => phases.push(phase),
  })
  return { settled, phases, asked }
}

function discoveries(api: PlanningApi): number {
  return [...api.sessions.values()].filter((session) => session.title.startsWith(DISCOVERY_TITLE))
    .length
}

/** The framed final reports the planning delivered to its conversation, in order. */
function reports(api: PlanningApi): string[] {
  return api.prompts.filter((text) => text.startsWith(REPORT_FRAME))
}

export {
  core,
  discoveries,
  plan,
  plannerFor,
  proposal,
  registerDirectPlanningHooks,
  reports,
  TEST_TIMEOUT_MS,
  width,
}
