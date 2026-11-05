import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { parseFactoryConfig } from "../src/config.ts"
import { DEPENDS_ON_KEY, INVOKING_SESSION_ID_KEY, MERGED_AS_KEY } from "../src/externalKeys.ts"
import type { FactoryDeps } from "../src/factoryTypes.ts"
import { gitOk } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import { savePlanningRecord } from "../src/planningRecords.ts"
import type { PlanningRecord } from "../src/planningTypes.ts"
import type { SessionApi } from "../src/sessions.ts"
import type { Plan, Task } from "../src/types.ts"
import { initTestRepository } from "./execution.ts"

/** A todo developer task `a` with no dependencies, touches or text, then `overrides`. */
export function taskFixture(overrides: Partial<Task> = {}): Task {
  return {
    file: "0101-a",
    id: "a",
    title: "A",
    workstream: "0001",
    kind: "task",
    dependsOn: [],
    gated: false,
    touches: [],
    status: "todo",
    mergedAs: "",
    body: "",
    doneWhen: "",
    ...overrides,
  }
}

/** ARCHITECTURE.md of the one-task integer-addition plan the planning tests author. */
export const MATH_ARCHITECTURE =
  "# Architecture\n\n## Invariants\n\n| id | invariant | guards | enforced at |\n|---|---|---|---|\n| INV-1 | Addition is exact | `export function add(` | checks/math.ts |\n\n## Feasibility\n\n| task | constraints and sources | compatibility witness | preflight check |\n|---|---|---|---|\n| addition | Integer addition with no shared state | Existing TypeScript arithmetic supports a plus b | baseline |\n\n## State\n\nNone — pure functions.\n\n## Untrusted inputs\n\nNone — integer inputs only.\n"

/** The `addition` task packet of that plan, proved by the fixture's `checks/math.ts`. */
export const MATH_TASK_PACKET =
  "---\nid: addition\ntitle: Add integer addition\nworkstream: '0001'\nkind: task\ndepends_on: []\ngated: false\ntouches:\n  - src/math.ts\nstatus: todo\nmerged_as: ''\nchecks: [{name: addition, command: 'bun run checks/math.ts'}]\n---\n# Addition\n\n**Steps:**\n1. Create `src/math.ts` exporting `add(a, b)`.\n\n- **Done when:** `bun run checks/math.ts` exits 0 proving `add(2, 3) === 5`. [INV-1]\n"

/**
 * Commit, on `main` in the empty directory `root`, a README, the `checks/math.ts`
 * addition probe that fails until `src/math.ts` exists, and `factoryToml` as
 * `.makina/factory.toml`. Callers own the directory's creation and cleanup.
 */
export async function mathRepository(root: string, factoryToml: string): Promise<void> {
  await mkdir(join(root, ".makina"))
  await mkdir(join(root, "checks"))
  await writeFile(join(root, "README.md"), "# Fixture\n")
  await writeFile(
    join(root, "checks/math.ts"),
    'import { add } from "../src/math.ts"; if (add(2, 3) !== 5) throw new Error("addition is incorrect");\n',
  )
  await writeFile(join(root, ".makina", "factory.toml"), factoryToml)
  await initTestRepository(root)
  await gitOk(root, ["add", "README.md", ".makina/factory.toml", "checks/math.ts"])
  await gitOk(root, ["commit", "-qm", "chore: fixture"])
}

/** ARCHITECTURE.md declaring the single invariant INV-1 that authoring-validation packets cite. */
export const INV1_ARCHITECTURE =
  "# architecture\n\n## Invariants\n\n| id | invariant | guards | enforced at |\n|---|---|---|---|\n| INV-1 | it works | `add(` | tests |\n\n## State\n\nNone — nothing.\n\n## Untrusted inputs\n\nNone — nothing.\n"

/** The default proof sentence of a validation packet, citing INV-1. */
export const DONE_WHEN = "`cargo test -p a` passes and proves the module. [INV-1]"

/** A packet body with one step and the given `Done when:` proof sentence. */
export const packetBody = (doneWhen = DONE_WHEN): string =>
  `# title\n\n**Steps:**\n1. step.\n\n- **Done when:** ${doneWhen}\n`

/**
 * Valid task-packet frontmatter (without fences) for task `a`, with `overrides`
 * replacing or adding raw YAML field values and `touches` as its touch list.
 */
export function packetFrontmatter(
  overrides: Record<string, string> = {},
  touches: readonly string[] = ["src/a.rs"],
): string {
  const fields: Record<string, string> = {
    id: "a",
    title: '"T"',
    workstream: '"0001"',
    kind: "task",
    [DEPENDS_ON_KEY]: "[]",
    gated: "false",
    status: "todo",
    [MERGED_AS_KEY]: '""',
    ...overrides,
  }
  const lines = Object.entries(fields).map(([key, value]) => `${key}: ${value}`)
  return [...lines, "touches:", ...touches.map((touch) => `  - ${touch}`)].join("\n")
}

/** A task packet to write: its file name under `tasks/`, frontmatter and body. */
export interface PacketFile {
  name: string
  frontmatter: string
  body: string
}

/**
 * Write a plan directory at `planDir`: `layout.docs` (default PLAN.md and
 * STATUS.md, with PLAN.md holding `layout.plan` or a minimal stated objective),
 * ARCHITECTURE.md (default {@link INV1_ARCHITECTURE}) and each packet under
 * `tasks/`. Callers own the directory's cleanup.
 */
export async function writePlanDirectory(
  planDir: string,
  tasks: readonly PacketFile[],
  layout: { plan?: string; architecture?: string; docs?: readonly string[] } = {},
): Promise<void> {
  await mkdir(join(planDir, "tasks"), { recursive: true })
  const plan =
    layout.plan ?? "---\ntoolchains: [bun, git]\nobjective: validate the plan\n---\n# doc\n"
  await Promise.all([
    ...(layout.docs ?? ["PLAN.md", "STATUS.md"]).map((doc) => {
      let content = "# doc\n"
      if (doc === "PLAN.md") {
        content = plan
      }
      return writeFile(join(planDir, doc), content)
    }),
    writeFile(join(planDir, "ARCHITECTURE.md"), layout.architecture ?? INV1_ARCHITECTURE),
    ...tasks.map((task) =>
      writeFile(join(planDir, "tasks", task.name), `---\n${task.frontmatter}\n---\n${task.body}`),
    ),
  ])
}

/**
 * Run-scoped factory dependencies for an architect-only scope over a task-free
 * plan, with the architect model pinned and every log line appended to `logs`.
 */
export function architectScopeDeps(options: {
  api: SessionApi
  root: string
  slug: string
  relPath: string
  logs?: string[]
  signal?: AbortSignal
}): FactoryDeps {
  const { api, root, slug, relPath, logs = [], signal } = options
  const config = parseFactoryConfig('base_branch = "main"\n')
  config.models.architect = "provider/architect"
  return {
    api,
    root,
    plan: { slug, relPath, tasks: [] } as unknown as Plan,
    config,
    [INVOKING_SESSION_ID_KEY]: "main",
    toolCalling: "code-mode",
    log: (line) => logs.push(line),
    ...(signal && { signal }),
  }
}

/** Author the math plan in the batch's worktree, commit it and record the commit as reviewed. */
export async function reviewedBatch(record: PlanningRecord): Promise<PlanningRecord> {
  const [plan] = record.plans
  const relative = join("docs", "plans", plan.slug)
  const path = join(record.directory, relative)
  await mkdir(join(path, "tasks"), { recursive: true })
  await mkdir(join(path, "execution"), { recursive: true })
  await writeFile(
    join(path, "PLAN.md"),
    `---\ntoolchains: [bun, git]\nobjective: Add integer math\ndepends_on: []\nstatus: todo\npreflight_checks: [{name: baseline, command: "git diff --check"}]\nexecution_checks: [{name: execution, tasks: [addition], role: developer, operations: [edit], command: "bun run checks/math.ts", fixtures: [{source: "${relative}/execution/math.ts", target: "src/math.ts"}]}, {name: integration-execution, tasks: ["$integration"], role: architect, command: "git diff --check"}]\nchecks: [{name: group, command: "git diff --check"}]\n---\n# Math\n\nImplement addition only.\n`,
  )
  await writeFile(
    join(path, "execution/math.ts"),
    "export function add(a: number, b: number): number { return a + b }\n",
  )
  await writeFile(join(path, "ARCHITECTURE.md"), MATH_ARCHITECTURE)
  await writeFile(join(path, "STATUS.md"), "---\nstatus: todo\n---\n# Status\nNot started: 0/1\n")
  await writeFile(join(path, "tasks", "0101-addition.md"), MATH_TASK_PACKET)
  await gitOk(record.directory, ["add", "--", relative])
  await gitOk(record.directory, ["commit", "-qm", `docs(plans): author ${plan.slug}`])
  const reviewed = { ...record, readyOid: await revParse(record.directory, "HEAD") }
  await savePlanningRecord(reviewed)
  return reviewed
}
