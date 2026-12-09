/** The offline planning fake's plan and packet authors: plan records, delegated packets and the controls that disturb them. */
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { gitOk } from "@makina/core/git.ts"
import { statusClean } from "@makina/core/gitStatus.ts"
import { MATH_ARCHITECTURE, MATH_TASK_PACKET } from "@makina/core/test/planFixture.ts"
import { type FakeSession, type PlanningApiState, signal } from "./planningApiState.ts"

const planOwnerPattern = /OWNER of docs\/plans\/(?<slug>[^/]+)\//u

/** The PLAN.md frontmatter line declaring the integration-scoped group check. */
const groupChecksLinePattern = /^checks: \[\{name: group,.*\n/mu

/** No permission bits: reading the file fails with EACCES for a non-root test user. */
const UNREADABLE_MODE = 0o000

const OCTAL_RADIX = 8

/** Writes the math task's execution fixture, which its developer gate copies into `src/math.ts`. */
async function writeMathExecution(path: string): Promise<void> {
  await mkdir(join(path, "execution"), { recursive: true })
  await writeFile(
    join(path, "execution/math.ts"),
    "export function add(a: number, b: number): number { return a + b }\n",
  )
}

function packetContent(api: PlanningApiState): string {
  if (api.controls.has("invalidPacket")) {
    return "invalid task"
  }
  if (api.controls.has("precomplete")) {
    return MATH_TASK_PACKET.replace("status: todo", "status: done")
  }
  if (api.controls.has("missingTaskChecks")) {
    return MATH_TASK_PACKET.replace(
      "checks: [{name: addition, command: 'bun run checks/math.ts'}]\n",
      "",
    )
  }
  return MATH_TASK_PACKET
}

/** The fake author's PLAN.md for `slug`, with `dependency` as its depends_on and the controls' checks. */
async function writePlanRecord(
  api: PlanningApiState,
  path: string,
  slug: string,
  dependency: string[],
): Promise<void> {
  await writeFile(
    join(path, "PLAN.md"),
    `---\ntoolchains: [bun, git]\nobjective: Add integer math\ndepends_on: ${JSON.stringify(dependency)}\nstatus: todo\npreflight_checks: [{name: baseline, command: "${baselineCommand(api)}"}]\nexecution_checks: [{name: execution, tasks: [addition], role: developer, operations: [edit], command: "bun run checks/math.ts", fixtures: [{source: "docs/plans/${slug}/execution/math.ts", target: "src/math.ts"}]}, {name: integration-execution, tasks: ["$integration"], role: architect, command: "${integrationCommand(api, path)}"}]\n${(!api.controls.has("missingGroupChecks") && `checks: [{name: group, command: "${integrationCommand(api, path)}"}]\n`) || ""}---\n# Math\n\nImplement addition only.\n`,
  )
}

async function authorPlan(
  api: PlanningApiState,
  session: FakeSession,
  text: string,
): Promise<string> {
  const slug = planOwnerPattern.exec(text)?.groups?.slug
  if (!slug) {
    throw new Error("missing plan owner")
  }
  await api.earlyRequests?.(session.id)
  // `driftDependencies` makes one math-ui pass drop its agreed prerequisite.
  const drift = slug.endsWith("math-ui") && api.controls.delete("driftDependencies")
  let dependency: string[]
  if (slug.endsWith("math-ui") && !drift) {
    dependency = ["0001-math-core"]
  } else {
    dependency = []
  }
  const path = join(session.directory, "docs", "plans", slug)
  await writePlanRecord(api, path, slug, dependency)
  await writeMathExecution(path)
  await writeFile(join(path, "ARCHITECTURE.md"), MATH_ARCHITECTURE)
  await writeFile(
    join(path, "STATUS.md"),
    (api.controls.has("precompletePlan") && "---\nstatus: completed\n---\n") ||
      "---\nstatus: todo\n---\n# Status\nNot started: 0/1\n",
  )
  if (api.controls.has("missingTasksDirectory")) {
    await rm(join(path, "tasks"), { recursive: true, force: true })
    return "BLOCKED: packet delegation unavailable"
  }
  if (api.controls.has("selfAuthoredPacket")) {
    await writeFile(join(path, "tasks", "0101-addition.md"), MATH_TASK_PACKET)
    return "BLOCKED: packet delegation unavailable"
  }
  if (api.controls.has("noDelegation")) {
    return "BLOCKED: packet delegation unavailable"
  }
  if (api.controls.has("reusePacket") && text.includes("Clarify the public addition interface")) {
    return "COMPLETE"
  }
  await api.invalidRequests?.(session.id)
  await checkpoint(api, session.id, path)
  const packet = {
    action: "packet",
    file: "0101-addition.md",
    instructions: "Add integer addition to src/math.ts and prove INV-1.",
  }
  if (api.controls.has("duplicatePacket")) {
    api.controls.delete("duplicatePacket")
    api.duplicatePacketResults = await Promise.allSettled([
      api.planner.execute(session.id, packet, signal()),
      api.planner.execute(session.id, packet, signal()),
    ])
  } else {
    await requestPacket(api, session.id, packet)
  }
  if (api.controls.has("retirePacket")) {
    await retireObsoletePacket(api, session.id, text, packet)
  }
  await disturbDelegatedPackets(api, path, text)
  return "COMPLETE"
}

/** One packet request of an architect: recorded in how it settled, and failing the architect's turn when it was rejected. */
async function requestPacket(
  api: PlanningApiState,
  sessionId: string,
  packet: Record<string, string>,
): Promise<void> {
  const [outcome] = await Promise.allSettled([api.planner.execute(sessionId, packet, signal())])
  api.packetOutcomes.push(outcome)
  if (outcome.status === "rejected") {
    throw outcome.reason
  }
}

/** Plan-record changes an architect makes after delegation, selected by controls. */
async function disturbDelegatedPackets(
  api: PlanningApiState,
  path: string,
  text: string,
): Promise<void> {
  // The first pass that corrects integration findings breaks the plan's static readiness
  // while staying structurally valid: it drops the mandatory integration checks.
  if (
    text.includes("Clarify the public addition interface") &&
    api.controls.delete("breakFirstCorrection")
  ) {
    const planPath = join(path, "PLAN.md")
    const plan = await readFile(planPath, "utf8")
    await writeFile(planPath, plan.replace(groupChecksLinePattern, ""))
  }
  // The initial authoring pass breaks static readiness the same way, before any review.
  if (text.includes("Initial authoring pass.") && api.controls.delete("breakInitialAuthoring")) {
    const planPath = join(path, "PLAN.md")
    const plan = await readFile(planPath, "utf8")
    await writeFile(planPath, plan.replace(groupChecksLinePattern, ""))
  }
  if (api.controls.has("undelegatedPacket")) {
    await writeFile(join(path, "tasks", "0102-extra.md"), MATH_TASK_PACKET)
  }
  if (api.controls.has("removedDelegatedPackets")) {
    await rm(join(path, "tasks"), { recursive: true, force: true })
  }
  if (api.controls.has("emptyDelegatedPackets")) {
    await rm(join(path, "tasks", "0101-addition.md"))
  }
}

/**
 * The initial pass delegates an extra packet that duplicates the addition task; the
 * correction pass that follows retires it, after exercising every retire refusal.
 */
async function retireObsoletePacket(
  api: PlanningApiState,
  sessionId: string,
  text: string,
  packet: Record<string, string>,
): Promise<void> {
  if (text.includes("Initial authoring pass.")) {
    await api.planner.execute(sessionId, { ...packet, file: "0102-obsolete.md" }, signal())
    return
  }
  const concurrent = await Promise.allSettled([
    api.planner.execute(sessionId, packet, signal()),
    api.planner.execute(sessionId, { action: "retire", file: "0101-addition.md" }, signal()),
  ])
  const rejected = await Promise.allSettled(
    ["../0102-obsolete.md", "tasks/0102-obsolete.md", "0199-missing.md", undefined].map((file) =>
      api.planner.execute(sessionId, { action: "retire", file }, signal()),
    ),
  )
  const retired = await api.planner.execute(
    sessionId,
    { action: "retire", file: "0102-obsolete.md" },
    signal(),
  )
  api.retireOutcomes = { concurrent, rejected, retired }
}

async function checkpoint(api: PlanningApiState, sessionId: string, path: string): Promise<void> {
  await api.planner.execute(sessionId, { action: "checkpoint" }, signal())
  if (api.controls.delete("emptyExecution")) {
    await emptyExecution(api, sessionId, path)
  }
}

/**
 * Remove every tracked execution fixture while keeping the directory, re-checkpoint,
 * record what the branch still tracks, then restore the fixture for the rest of the pass.
 */
async function emptyExecution(
  api: PlanningApiState,
  sessionId: string,
  path: string,
): Promise<void> {
  const fixturePath = join(path, "execution/math.ts")
  const content = await readFile(fixturePath, "utf8")
  await rm(fixturePath)
  await api.planner.execute(sessionId, { action: "checkpoint" }, signal())
  api.emptiedExecutionTracked = (await gitOk(path, ["ls-files", "--", "execution"])).trim()
  api.emptiedExecutionClean = await statusClean(path)
  await writeFile(fixturePath, content)
}

/**
 * The integration witness; `unreadableReviewScope` makes its last action plant an
 * unreadable untracked file in the planning checkout, so feasibility passes but the
 * following review snapshot hits a host read fault.
 */
function integrationCommand(api: PlanningApiState, path: string): string {
  if (!api.controls.has("unreadableReviewScope")) {
    return "git diff --check"
  }
  const planted = join(path, "unreadable.txt")
  return `git diff --check && printf fault > '${planted}' && chmod ${UNREADABLE_MODE.toString(OCTAL_RADIX)} '${planted}'`
}

function baselineCommand(api: PlanningApiState): string {
  if (api.controls.has("baseSensitivePreflight")) {
    return "test ! -f baseline-blocker"
  }
  if (api.controls.has("failedPreflight")) {
    return "test 24 -ge 31"
  }
  return "git diff --check"
}

export { authorPlan, packetContent }
