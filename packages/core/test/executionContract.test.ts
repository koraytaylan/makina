import { expect, test } from "bun:test"
import { executionIssue } from "../src/executionContract.ts"
import { EXECUTION_FIXTURE_DIRECTORY } from "../src/executionFields.ts"
import { parseExecutionChecks } from "../src/executionParse.ts"
import type { Gate, Plan, Task } from "../src/types.ts"
import { taskFixture } from "./planFixture.ts"
import { required } from "./required.ts"

const SLUG = "0001-fixture-ownership"
const RECORD_PREFIX = `docs/plans/${SLUG}/`
const PROOF: Gate = { name: "proof", command: "bun test", scope: "task" }
const OWNERSHIP_REFUSAL = "task/prerequisite-owned targets"

/** A one-task plan whose developer witness seeds one fixture onto `target`. */
function fixturePlan(touch: string, target: string): Plan {
  const task = taskFixture({
    file: "0101-owner.md",
    id: "owner",
    title: "Owner",
    workstream: "01",
    touches: [touch],
    checks: [PROOF],
  })
  return {
    dir: `/repo/${RECORD_PREFIX}`,
    relPath: RECORD_PREFIX,
    slug: SLUG,
    dependsOn: [],
    status: "todo",
    scope: "",
    architecture: "",
    tasks: [task],
    checks: [{ ...PROOF, scope: "integration" }],
    executionChecks: [
      {
        ...PROOF,
        name: "owner-witness",
        tasks: [task.id],
        role: "developer",
        operations: ["edit"],
        fixtures: [{ source: `${RECORD_PREFIX}${EXECUTION_FIXTURE_DIRECTORY}seed.ts`, target }],
      },
      {
        ...PROOF,
        name: "integration-witness",
        scope: "integration",
        tasks: ["$integration"],
        role: "architect",
      },
    ],
  }
}

test("a fixture target is owned under the same claim reading as task touches", () => {
  // A directory claim, with or without a trailing slash, owns the files beneath it.
  expect(
    executionIssue(fixturePlan("src/lib", "src/lib/fixture.ts"), RECORD_PREFIX),
  ).toBeUndefined()
  expect(
    executionIssue(fixturePlan("src/lib/", "src/lib/fixture.ts"), RECORD_PREFIX),
  ).toBeUndefined()
  // A `./`-prefixed claim names the same repository path.
  expect(executionIssue(fixturePlan("./src/a.ts", "src/a.ts"), RECORD_PREFIX)).toBeUndefined()
  // A glob claim still owns what it matches.
  expect(executionIssue(fixturePlan("src/**/*.ts", "src/a/b.ts"), RECORD_PREFIX)).toBeUndefined()
})

test("a fixture target outside every task/prerequisite claim is refused", () => {
  for (const [touch, target] of [
    ["src/other.ts", "src/a.ts"],
    ["src/lib", "src/library/fixture.ts"],
    ["src/*.ts", "test/a.ts"],
  ] as const) {
    expect(executionIssue(fixturePlan(touch, target), RECORD_PREFIX)).toContain(OWNERSHIP_REFUSAL)
  }
})

test("fixture ownership follows transitive prerequisites and tolerates unknown or cyclic ids", () => {
  const base = fixturePlan("src/owner.ts", "src/root.ts")
  const [owner] = base.tasks
  const task = (id: string, touch: string, dependsOn: string[]): Task => ({
    ...required(owner, "owner"),
    file: `0102-${id}.md`,
    id,
    touches: [touch],
    dependsOn,
    status: "done",
  })
  // owner -> middle -> root (and back to owner): root's claim is a transitive prerequisite's.
  const plan: Plan = {
    ...base,
    tasks: [
      { ...required(owner, "owner"), dependsOn: ["middle", "unvalidated-missing"] },
      task("middle", "src/middle.ts", ["root"]),
      task("root", "src/root.ts", ["owner"]),
    ],
  }
  expect(executionIssue(plan, RECORD_PREFIX)).toBeUndefined()
  // A task outside the dependency closure grants nothing.
  const unrelated: Plan = {
    ...plan,
    tasks: [
      { ...required(owner, "owner"), dependsOn: ["unvalidated-missing"] },
      ...plan.tasks.slice(1),
    ],
  }
  expect(executionIssue(unrelated, RECORD_PREFIX)).toContain(OWNERSHIP_REFUSAL)
})

/**
 * The fixture plan with its pending task witness patched by `witness`; an
 * architect `role` reassigns the task too, so the role routes still match and
 * only the patched refusal can fire.
 */
function witnessPlan(
  witness: Partial<NonNullable<Plan["executionChecks"]>[number]>,
  role: "developer" | "architect" = "developer",
): Plan {
  const base = fixturePlan("src/a.ts", "src/a.ts")
  const [task] = base.tasks
  const [check, integration] = required(base.executionChecks, "base executionChecks")
  return {
    ...base,
    tasks: [{ ...required(task, "task"), role }],
    executionChecks: [
      { ...required(check, "check"), role, ...witness },
      required(integration, "integration"),
    ],
  }
}

test("a witness's constraints must name represented tasks with unique identities", () => {
  const constraint = { task: "owner", name: "api", sources: ["src/b.ts"], checks: [PROOF] }
  expect(executionIssue(witnessPlan({ constraints: [constraint] }), RECORD_PREFIX)).toBeUndefined()
  expect(
    executionIssue(
      witnessPlan({ constraints: [constraint, { ...constraint, task: "elsewhere" }] }),
      RECORD_PREFIX,
    ),
  ).toContain("execution check 'owner-witness' has a constraint for an unrepresented task")
  expect(
    executionIssue(witnessPlan({ constraints: [constraint, constraint] }), RECORD_PREFIX),
  ).toContain("execution check 'owner-witness' has duplicate constraint identities")
})

test("architect copy/shell authority comes only from demonstrated shell actions", () => {
  const action: Gate = { name: "install", command: "bun install", scope: "task" }
  expect(
    executionIssue(
      witnessPlan({ actions: [action], operations: ["copy", "shell"] }, "architect"),
      RECORD_PREFIX,
    ),
  ).toBeUndefined()
  expect(
    executionIssue(
      witnessPlan({ actions: [action], operations: ["edit"] }, "architect"),
      RECORD_PREFIX,
    ),
  ).toContain(
    "execution check 'owner-witness' must declare shell operations for its architect actions",
  )
  expect(
    executionIssue(witnessPlan({ operations: ["copy"] }, "architect"), RECORD_PREFIX),
  ).toContain(
    "execution check 'owner-witness' must demonstrate its copy/shell operations with approved architect actions",
  )
})

test("parsing alone refuses shell actions on a developer-owned execution check", () => {
  const witness = (role: string) => [
    {
      name: "owner-witness",
      command: "bun test",
      role,
      tasks: ["owner"],
      actions: [{ name: "install", command: "bun install" }],
    },
  ]
  expect(() => parseExecutionChecks(witness("developer"))).toThrow(
    "execution shell actions require an architect-owned task",
  )
  expect(parseExecutionChecks(witness("architect"))?.[0]?.actions).toHaveLength(1)
})
