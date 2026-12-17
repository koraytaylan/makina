/**
 * Shared fixtures of the Phase 6 parity suite: the plan repository, the staged legacy draft and the
 * constants both host adapters and both parity test files read. Every repository is created by the
 * caller's scratch directory, so cleanup stays with the file that owns it.
 */
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { draftsDir } from "@makina/core/drafts.ts"
import { INVOKING_SESSION_ID_KEY, SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import { SessionQuotaError } from "@makina/core/sessionQuotaError.ts"
import { SessionRejectedError } from "@makina/core/sessionRejectedError.ts"
import { SessionTurnError } from "@makina/core/sessionTurnError.ts"
import { NOT_FOUND, TOO_MANY_REQUESTS } from "@makina/core/test/httpServer.ts"
import {
  MATH_ARCHITECTURE,
  mathRepository,
  packetBody,
  packetFrontmatter,
  writePlanDirectory,
} from "@makina/core/test/planFixture.ts"

/** The execution checks a plan with proof-carrying tasks must declare (the factory's own route shape). */
const PLAN_WITH_EXECUTION = `---\nchecks: [{name: integration-whitespace, command: "git diff --check"}]\nexecution_checks: [{name: execution, tasks: ["add-math-functions"], role: developer, operations: [edit], command: "bun run checks/math.ts"}, {name: integration-execution, tasks: ["$integration"], role: architect, command: "git diff --check"}]\n---\n# Add a math module\n`

/** A task packet with a proof route (`checks:`), or without one when `proof` is false. */
function taskPacket(proof: boolean): { name: string; frontmatter: string; body: string } {
  const frontmatter = packetFrontmatter(
    { id: "add-math-functions", title: '"Add math functions"', workstream: '"0001"' },
    ["src/math.ts"],
  )
  let fields = frontmatter
  if (proof) {
    fields = `${frontmatter}\nchecks: [{name: addition, command: 'bun run checks/math.ts'}]`
  }
  return { name: "0101-add-math-functions.md", frontmatter: fields, body: packetBody() }
}

const PAYMENT_REQUIRED = 402
const REQUEST_TIMEOUT = 408
const INTERNAL_SERVER_ERROR = 500

/** Provider status, exact turn failure and how many automatic repairs it spends. */
export const PROVIDER_FAILURE_CASES = [
  [PAYMENT_REQUIRED, SessionQuotaError, 1],
  [NOT_FOUND, SessionRejectedError, 1],
  [REQUEST_TIMEOUT, SessionTurnError, 0],
  [TOO_MANY_REQUESTS, SessionTurnError, 0],
  [INTERNAL_SERVER_ERROR, SessionTurnError, 0],
] as const

export const PARITY_TEST_TIMEOUT_MS = 60_000

export const PLAN_SLUG = "0001-add-math-module"
export const PLAN_RECORD = join("docs", "plans", PLAN_SLUG)
export const OPENCODE = "opencode"
export const SECOND_HOST = "second-host"
/** The invoking main-chat session both hosts admit into. */
export const MAIN_CHAT = "main-1"
export const DRAFT_NAME = "0004-add-math-functions"
export const TAKEN_NAME = "0004-taken"
export const OBJECTIVE = "add integer math functions with a unit suite"
/** The main chat's selected model on the second host, which its roles inherit. */
export const MAIN_MODEL = "sonnet"
export const MAIN_EFFORT = "high"
/** A preflight budget the fixture's baseline cannot meet, so feasibility refuses. */
export const FAILING_PREFLIGHT = [{ name: "budget", command: "test 24 -ge 31" }]
/** The main session as the SessionApi names it, shared by every call that reads or prompts it. */
export const MAIN_SESSION_REF = { [SESSION_ID_FIELD]: MAIN_CHAT }
/** Core inputs that admit the planning handoff into the main chat. */
export const PLANNING_INVOCATION = {
  [INVOKING_SESSION_ID_KEY]: MAIN_CHAT,
  toolCalling: "code-mode" as const,
  objective: OBJECTIVE,
}
/** Core inputs that run the factory from the main chat. */
export const FACTORY_INVOCATION = {
  [INVOKING_SESSION_ID_KEY]: MAIN_CHAT,
  toolCalling: "code-mode" as const,
}
export const CORE_COMMAND_NAMES = [
  "makina-plan",
  "makina-approve",
  "makina-implement",
  "makina-repair",
  "makina-retry-task",
  "makina-watch",
]
/** The core commands the second host runs itself, starting their workflows without a model turn. */
export const DIRECT_COMMAND_NAMES = [
  "makina-plan",
  "makina-implement",
  "makina-repair",
  "makina-retry-task",
  "makina-watch",
]
/** A committed repository holding the math plan at docs/plans/0001-add-math-module. */
export async function planRepository(root: string, proof: boolean): Promise<void> {
  await mathRepository(root, 'base_branch="main"\n')
  await writePlanDirectory(join(root, PLAN_RECORD), [taskPacket(proof)], {
    architecture: MATH_ARCHITECTURE,
    ...(proof && { plan: PLAN_WITH_EXECUTION }),
  })
  await commitAll(root, "chore: add math plan")
}

/** A contract-valid legacy draft staged in the draft area, as the authoring handoff leaves it. */
export async function stageDraft(root: string, name: string): Promise<void> {
  const dir = join(draftsDir(root), name)
  await mkdir(join(dir, "tasks"), { recursive: true })
  await writeFile(
    join(dir, "PLAN.md"),
    "---\ntoolchains: [bun, git]\nobjective: Add math functions\n---\n# Add math functions\n",
  )
  await writeFile(join(dir, "ARCHITECTURE.md"), MATH_ARCHITECTURE)
  await writeFile(
    join(dir, "STATUS.md"),
    `# Plan ${name} — status\n\n| Run state | Tasks |\n|---|---|\n| Not started | 0/1 |\n`,
  )
  await writeFile(
    join(dir, "tasks", "0101-add-math-functions.md"),
    `---\n${packetFrontmatter({ id: "add-math-functions", title: '"Add math functions"', workstream: '"0001"' }, ["src/math.ts"])}\n---\n${packetBody()}`,
  )
}

/** A committed repository with no plan, for the approval scenarios, which take no session. */
export async function approvalFixture(root: string): Promise<void> {
  await mathRepository(root, 'base_branch="main"\n')
}

/** The message a promise rejects with, or the empty string when it resolves. */
export async function refusalOf(work: Promise<unknown>): Promise<string> {
  try {
    await work
  } catch (error) {
    return (error as Error).message
  }
  return ""
}
