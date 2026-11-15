import { expect, test } from "bun:test"
import { join } from "node:path"
import {
  MAX_LISTED_OVERLAPS,
  pinnedSourceEvidence,
  pinnedSourceOverlaps,
} from "../src/planningOverlap.ts"
import { planningReviewPrompt } from "../src/planningPrompts.ts"
import type { PlanningRecord } from "../src/planningTypes.ts"
import type { Plan } from "../src/types.ts"
import { scratchDirectories } from "./execution.ts"
import {
  DONE_WHEN,
  packetBody,
  packetFrontmatter,
  taskFixture,
  writePlanDirectory,
} from "./planFixture.ts"

const scratch = scratchDirectories("makina-overlap-")

/** A plan whose witness pins `sources` and whose one pending task touches `touches`. */
function plan(slug: string, sources: string[], touches: string[], status = "todo"): Plan {
  return {
    slug,
    tasks: [taskFixture({ id: `${slug}-task`, touches, status: status as never })],
    executionChecks: [
      {
        name: "witness",
        tasks: [`${slug}-task`],
        role: "developer",
        command: "true",
        constraints: [{ task: `${slug}-task`, name: "frozen", sources, checks: [] }],
      },
    ],
  } as unknown as Plan
}

test("a witness source another plan's pending task touches is listed with that plan and task", () => {
  const earlier = plan("0010-seam", [], ["src/routes/mod.rs"])
  const later = plan("0013-events", ["src/routes/mod.rs", "src/other.rs"], ["src/events.rs"])
  expect(pinnedSourceOverlaps([later], [earlier, later])).toEqual([
    {
      plan: "0013-events",
      constraint: "frozen",
      source: "src/routes/mod.rs",
      changedBy: "0010-seam",
      task: "0010-seam-task",
    },
  ])
})

test("a plan's own tasks, landed tasks and untouched sources are not overlaps", () => {
  const own = plan("0013-events", ["src/events.rs"], ["src/events.rs"])
  expect(pinnedSourceOverlaps([own], [own])).toEqual([])
  const landed = plan("0010-seam", [], ["src/routes/mod.rs"], "done")
  const later = plan("0013-events", ["src/routes/mod.rs"], ["src/events.rs"])
  expect(pinnedSourceOverlaps([later], [landed, later])).toEqual([])
  const elsewhere = plan("0011-budget", [], ["src/budget.rs"])
  expect(pinnedSourceOverlaps([later], [elsewhere, later])).toEqual([])
})

/** PLAN.md of a fixture plan whose witness pins `source`. */
function pinningPlan(task: string, source: string): string {
  return `---\ntoolchains: [bun, git]\nobjective: pin a source\nexecution_checks: [{name: witness, tasks: [${task}], role: developer, operations: [edit], command: "git diff --check", constraints: [{task: ${task}, name: seam-frozen, sources: [${source}], checks: [{name: frozen, command: "grep -q seam ${source}"}]}]}, {name: joint, tasks: ["$integration"], role: architect, command: "git diff --check"}]\n---\n# scope\n`
}

/** PLAN.md of a fixture plan that pins nothing. */
const CHANGING_PLAN = "---\ntoolchains: [bun, git]\nobjective: change a file\n---\n# scope\n"

/** Write one plan of one task, named after the plan, touching `touch`, into the checkout `root`. */
async function writePlan(root: string, slug: string, touch: string, planText = CHANGING_PLAN) {
  const task = slug.slice(slug.indexOf("-") + 1)
  await writePlanDirectory(
    join(root, "docs", "plans", slug),
    [
      {
        name: `0101-${task}.md`,
        frontmatter: packetFrontmatter({ id: task }, [touch]),
        body: packetBody(DONE_WHEN),
      },
    ],
    { plan: planText },
  )
}

test("the integration review's evidence names each overlap of the batch's plans, read from the checkout", async () => {
  const root = await scratch()
  await writePlan(root, "0010-seam", "src/a.rs")
  await writePlan(root, "0013-events", "src/events.rs", pinningPlan("events", "src/a.rs"))
  const evidence = await pinnedSourceEvidence(root, ["0013-events"])
  expect(evidence).toContain(
    "- plan 0013-events, constraint 'seam-frozen' pins src/a.rs; plan 0010-seam, task seam changes that file",
  )
  expect(evidence).toContain("it is a medium finding against the pinning plan")
  // A plan outside the batch pins nothing the review is asked about.
  expect(await pinnedSourceEvidence(root, ["0010-seam"])).toBe("")
  expect(await pinnedSourceEvidence(await scratch(), ["0013-events"])).toBe("")
})

test("only the integration review carries the overlaps, under its own heading, and a long list is counted", () => {
  const record = {
    plans: [{ slug: "0013-events", objective: "o", dependsOn: [] }],
  } as unknown as PlanningRecord
  const prompt = planningReviewPrompt(record, "code-mode", { evidence: "- plan 0013-events pins" })
  expect(prompt).toContain("Host evidence:\n- plan 0013-events pins")
  expect(prompt).not.toContain("Host execution evidence")
  const later = plan("0013-events", ["src/a.rs"], ["src/events.rs"])
  const many = Array.from({ length: MAX_LISTED_OVERLAPS + 2 }, (_unused, index) =>
    plan(`00${index}-change`, [], ["src/a.rs"]),
  )
  expect(pinnedSourceOverlaps([later], many)).toHaveLength(MAX_LISTED_OVERLAPS + 2)
})
