/**
 * What the intake suites share: a math repository with its planning branch fixtures, a loopback
 * GitHub source, a scripted fake of `Planning.planDirectly` that makes real reviewed planning
 * branches, and the inputs of one intake step with the notices and log lines it gave.
 */
import { errorMessage } from "../src/errorMessage.ts"
import type { HttpLimits } from "../src/httpClient.ts"
import type { IntakeInputs } from "../src/intakeTypes.ts"
import { createPlanningBranch } from "../src/planningBranch.ts"
import type { DirectPlanningRequest } from "../src/planningDirect.ts"
import type { DirectPlanningOutcome } from "../src/planningDirectEnding.ts"
import type { PlanningQuestion } from "../src/planningQuestion.ts"
import { githubSource } from "../src/sourceGithub.ts"
import type { WorkSource } from "../src/workSource.ts"
import { parsedLines } from "./configRefusal.ts"
import type { FakeGithub } from "./fakeGithub.ts"
import { FAST_LIMITS } from "./httpServer.ts"
import { reviewedBatch } from "./planFixture.ts"
import { fixture, mathCore } from "./planningBranchFixture.ts"

/** The token the fake GitHub takes; not a real one. */
const TOKEN = "test-token"
/** The repository the fake GitHub hosts. */
const REPOSITORY = "acme/widgets"
/** The label the source admits. */
const LABEL = "makina"
/** The fast limits with room for a listing page. */
const INTAKE_LIMITS: HttpLimits = { ...FAST_LIMITS, maxBytes: 262_144 }

/** What one scripted planning does. */
type ScriptedPlanning =
  | { readonly kind: "ready"; readonly slug: string; readonly decisions?: PlanningQuestion[] }
  | { readonly kind: "declined" | "failed" | "cancelled"; readonly cause: string }
  /** Waits until its signal aborts, then resolves stopped, as the real planning does. */
  | { readonly kind: "stopped" }
  /** Refuses at once, as `planDirectly` does when its conversation already plans. */
  | { readonly kind: "refused" }

/** A fake planner: the requests it was given and the answers its asks returned. */
interface FakePlanner {
  readonly plan: (request: DirectPlanningRequest) => Promise<DirectPlanningOutcome>
  readonly requests: DirectPlanningRequest[]
  readonly answers: (readonly string[] | undefined)[]
  /** Resolves once a planning has started, for a test that aborts it. */
  readonly started: Promise<void>
}

async function readyPlanning(
  root: string,
  step: Extract<ScriptedPlanning, { kind: "ready" }>,
): Promise<DirectPlanningOutcome> {
  const record = await createPlanningBranch(root, step.slug, "main", [
    { ...mathCore, slug: step.slug },
  ])
  const reviewed = await reviewedBatch(record)
  return { kind: "ready", branch: reviewed.branch, summary: `ready ${reviewed.branch}` }
}

function stoppedPlanning(signal: AbortSignal): Promise<DirectPlanningOutcome> {
  return new Promise((resolve) => {
    const stop = (): void => resolve({ kind: "stopped", cause: errorMessage(signal.reason) })
    if (signal.aborted) {
      stop()
    }
    signal.addEventListener("abort", stop, { once: true })
  })
}

/** A planner that plays `script` in order, one step per call; a call past its end fails the test. */
function fakePlanner(root: string, script: ScriptedPlanning[]): FakePlanner {
  const requests: DirectPlanningRequest[] = []
  const answers: (readonly string[] | undefined)[] = []
  const started = Promise.withResolvers<void>()
  const plan = async (request: DirectPlanningRequest): Promise<DirectPlanningOutcome> => {
    const step = script.shift()
    if (step === undefined || step.kind === "refused") {
      throw new Error("refused: planning is already active in this conversation")
    }
    requests.push(request)
    started.resolve()
    if (step.kind === "stopped") {
      return await stoppedPlanning(request.signal)
    }
    if (step.kind !== "ready") {
      return step
    }
    if (step.decisions !== undefined) {
      answers.push(await request.ask(step.decisions, request.signal))
    }
    return await readyPlanning(root, step)
  }
  return { plan, requests, answers, started: started.promise }
}

/** The settings of a GitHub source on `github` with the given approval. */
function intakeConfig(github: FakeGithub, approve: "manual" | "automatic") {
  return parsedLines(
    'base_branch = "main"',
    "[github]",
    'token_env = "INTAKE_TOKEN"',
    `api_url = "${github.url}"`,
    `repository = "${REPOSITORY}"`,
    "[source]",
    'kind = "github"',
    `approve = "${approve}"`,
    `labels = ["${LABEL}"]`,
  )
}

/** The GitHub source the step reads, reaching `github` with `token`. */
function intakeSource(github: FakeGithub, token = TOKEN): WorkSource {
  return githubSource({ ...github.connection, token }, { labels: [LABEL] }, INTAKE_LIMITS)
}

/** One step's inputs, the planner it plans with, and what it said. */
interface IntakeHarness {
  readonly root: string
  readonly inputs: IntakeInputs
  readonly planner: FakePlanner
  /** The planner's script; a test may add to it between steps. */
  readonly script: ScriptedPlanning[]
  readonly notices: string[]
  readonly logs: string[]
}

/** A fresh math repository and the inputs of an intake step over `github`. */
async function intakeHarness(
  github: FakeGithub,
  options: {
    approve?: "manual" | "automatic"
    script?: ScriptedPlanning[]
    source?: WorkSource
    signal?: AbortSignal
  } = {},
): Promise<IntakeHarness> {
  const root = await fixture()
  const notices: string[] = []
  const logs: string[] = []
  const script = options.script ?? []
  const planner = fakePlanner(root, script)
  const inputs: IntakeInputs = {
    root,
    config: intakeConfig(github, options.approve ?? "automatic"),
    source: options.source ?? intakeSource(github),
    plan: planner.plan,
    sessionId: "intake-session",
    log: (message) => logs.push(message),
    notice: (text) => {
      notices.push(text)
      return Promise.resolve()
    },
    signal: options.signal ?? new AbortController().signal,
  }
  return { root, inputs, planner, script, notices, logs }
}

/** An open issue the source admits. */
function admittedIssue(github: FakeGithub, title: string, body = "Add it."): number {
  return github.addIssue({ title, body, labels: [LABEL] })
}

export type { FakePlanner, IntakeHarness, ScriptedPlanning }
export {
  admittedIssue,
  fakePlanner,
  INTAKE_LIMITS,
  intakeConfig,
  intakeHarness,
  intakeSource,
  LABEL,
  REPOSITORY,
  TOKEN,
}
