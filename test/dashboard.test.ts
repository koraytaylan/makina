import { afterEach, expect, test } from "bun:test"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import process from "node:process"
import { requestStop } from "../src/checkpoint.ts"
import { type DashboardTask, loadDashboardPlans } from "../src/dashboard.ts"
import { repoKey } from "../src/drafts.ts"
import { gitOk } from "../src/git.ts"
import { createPlanningBranch, savePlanningRecord } from "../src/planningBranch.ts"

let root = ""
let draftsBase = ""
const oldDraftsDir = process.env.MAKINA_DRAFTS_DIR
const oldStateHome = process.env.XDG_STATE_HOME

afterEach(async () => {
  if (root) {
    await rm(root, { recursive: true, force: true })
  }
  if (draftsBase) {
    await rm(draftsBase, { recursive: true, force: true })
  }
  root = ""
  draftsBase = ""
  if (oldDraftsDir === undefined) {
    delete process.env.MAKINA_DRAFTS_DIR
  } else {
    process.env.MAKINA_DRAFTS_DIR = oldDraftsDir
  }
  if (oldStateHome === undefined) {
    delete process.env.XDG_STATE_HOME
  } else {
    process.env.XDG_STATE_HOME = oldStateHome
  }
})

test("dashboard reviews only pending batch plans and hides approved branch copies", async () => {
  root = join(tmpdir(), `makina-dashboard-${crypto.randomUUID()}`)
  draftsBase = join(tmpdir(), `makina-dashboard-state-${crypto.randomUUID()}`)
  process.env.XDG_STATE_HOME = draftsBase
  process.env.MAKINA_DRAFTS_DIR = join(draftsBase, "drafts")
  const inherited = join(root, "docs", "plans", "0001-inherited")
  await mkdir(inherited, { recursive: true })
  await writeFile(join(inherited, "PLAN.md"), "# Inherited plan")
  await gitOk(root, ["init", "-q", "-b", "main"])
  await gitOk(root, ["config", "user.email", "test@example.com"])
  await gitOk(root, ["config", "user.name", "Test"])
  await gitOk(root, ["add", "docs/plans"])
  await gitOk(root, ["commit", "-qm", "test: seed plan"])
  const batch = await createPlanningBranch(root, "dashboard", "main", [
    { slug: "new-plan", objective: "Browse pending documents", dependsOn: [] },
  ])
  const slug = batch.plans[0]?.slug ?? ""
  const pending = join(batch.directory, "docs", "plans", slug)
  await mkdir(join(pending, "tasks"), { recursive: true })
  await writeFile(join(pending, "PLAN.md"), "# Pending scope")
  await writeFile(join(pending, "ARCHITECTURE.md"), "# Pending architecture")
  await writeFile(join(pending, "tasks", "0101-review.md"), "# Pending task")

  const plans = await loadDashboardPlans(root)
  expect(plans.map((plan) => plan.slug)).toEqual([slug, "0001-inherited"])
  expect(plans[0]).toMatchObject({
    staged: true,
    planningBranch: batch.branch,
    execution: "not started",
    scope: "# Pending scope",
    files: [
      { path: "PLAN.md", content: "# Pending scope" },
      { path: "ARCHITECTURE.md", content: "# Pending architecture" },
      { path: "tasks/0101-review.md", content: "# Pending task" },
    ],
  })
  await savePlanningRecord({ ...batch, approvedOid: "approved" })
  expect((await loadDashboardPlans(root)).map((plan) => plan.slug)).toEqual(["0001-inherited"])
})

async function writeDashboardFixtures(
  published: string,
  staged: string,
  rootPath: string,
): Promise<void> {
  await mkdir(join(published, "tasks"), { recursive: true })
  await mkdir(join(staged, "tasks"), { recursive: true })
  await mkdir(join(rootPath, ".makina", "factory", "0001-add-widget"), { recursive: true })
  await writeFile(
    join(published, "STATUS.md"),
    "# Plan 0001 — Add widget\n- **Status:** In progress.\n- **Progress:** 1/2 tasks.\n- **Outcome:** Pending.\n",
  )
  await writeFile(join(published, "PLAN.md"), "# Plan\nBuild the widget.\n")
  await writeFile(
    join(published, "tasks", "0101-widget.md"),
    "---\nid: widget\ntitle: Build widget\nstatus: in_progress\n---\n",
  )
  await writeFile(join(staged, "STATUS.md"), "# Plan 0011 — New widget\n")
  await writeFile(
    join(staged, "tasks", "0101-new.md"),
    "---\nid: new-widget\ntitle: Draft widget\nstatus: planned\n---\n",
  )
  await writeFile(
    join(rootPath, ".makina", "factory", "0001-add-widget", "state.json"),
    JSON.stringify({
      slug: "0001-add-widget",
      planDir: "docs/plans/0001-add-widget",
      baseBranch: "main",
      base: "abc",
      planBranch: "plan/0001-add-widget",
      integrationWorktree: join(rootPath, "wt"),
      startedAt: 0,
      updatedAt: 0,
      phase: "running",
      invokingSessionID: "run-session",
      tasks: {
        widget: {
          stage: "develop",
          transientRetries: 0,
          gateAttempts: 0,
          reviewAttempts: 0,
          mergeAttempts: 0,
          worktree: "",
          branch: "",
        },
      },
    }),
  )
  await writeFile(join(rootPath, ".makina", "factory", "0001-add-widget", "run.lock"), "active\n")
}

test("lists published and staged plans with task and execution status", async () => {
  root = join(tmpdir(), `makina-dashboard-${crypto.randomUUID()}`)
  draftsBase = join(tmpdir(), `makina-dashboard-drafts-${crypto.randomUUID()}`)
  process.env.MAKINA_DRAFTS_DIR = draftsBase
  const published = join(root, "docs", "plans", "0001-add-widget")
  const staged = join(draftsBase, repoKey(root), "0011-new-widget")
  await writeDashboardFixtures(published, staged, root)

  const plans = await loadDashboardPlans(root, (sessionId) => sessionId === "run-session")
  expect(plans.map((plan) => plan.slug)).toEqual(["0011-new-widget", "0001-add-widget"])
  expect(plans[0]?.staged).toBe(true)
  expect(plans[0]?.tasks).toEqual([
    {
      id: "new-widget",
      filePath: "tasks/0101-new.md",
      title: "Draft widget",
      status: "todo",
      dependsOn: [],
    },
  ])
  expect(plans[1]).toMatchObject({
    title: "Add widget",
    status: "In progress",
    progress: "0/1 tasks",
    scope: "# Plan\nBuild the widget.\n",
    execution: "running",
    tasks: [
      {
        id: "widget",
        filePath: "tasks/0101-widget.md",
        title: "Build widget",
        status: "in_progress",
        stage: "develop",
        dependsOn: [],
      },
    ],
    files: [
      { path: "PLAN.md", content: "# Plan\nBuild the widget.\n" },
      {
        path: "STATUS.md",
        content:
          "# Plan 0001 — Add widget\n- **Status:** In progress.\n- **Progress:** 1/2 tasks.\n- **Outcome:** Pending.\n",
      },
      {
        path: "tasks/0101-widget.md",
        content: "---\nid: widget\ntitle: Build widget\nstatus: in_progress\n---\n",
      },
    ],
  })
  expect(plans[1]?.tasks[0]?.dependsOn).toEqual([])
  expect(Object.hasOwn(plans[1]?.tasks[0] ?? {}, "workstream")).toBe(false)
})

const stageCases: Array<[stage: string, status: DashboardTask["status"]]> = [
  ["registered", "todo"],
  ["develop", "in_progress"],
  ["gate", "in_progress"],
  ["review", "in_review"],
  ["land", "in_review"],
  ["done", "done"],
  ["failed", "failed"],
]

test.each(stageCases)(
  "projects checkpoint stage %s over published task status",
  async (stage, status) => {
    root = join(tmpdir(), `makina-dashboard-stage-${crypto.randomUUID()}`)
    draftsBase = join(tmpdir(), `makina-dashboard-drafts-${crypto.randomUUID()}`)
    process.env.MAKINA_DRAFTS_DIR = draftsBase
    const published = join(root, "docs", "plans", "0001-add-widget")
    await writeDashboardFixtures(
      published,
      join(draftsBase, repoKey(root), "0011-new-widget"),
      root,
    )
    await writeFile(
      join(published, "tasks", "0101-widget.md"),
      '---\nid: widget\ntitle: Build widget\nstatus: todo\ndepends_on: ["known", "unknown", "", "known", " spaced "]\nworkstream: " stream "\n---\n',
    )
    const path = join(root, ".makina", "factory", "0001-add-widget", "state.json")
    const checkpoint = await Bun.file(path).json()
    checkpoint.tasks.widget.stage = stage
    await writeFile(path, JSON.stringify(checkpoint))

    const plan = (await loadDashboardPlans(root)).find((value) => !value.staged)
    expect(plan?.tasks[0]).toMatchObject({ status, stage })
    expect(plan?.tasks[0]).toEqual({
      id: "widget",
      filePath: "tasks/0101-widget.md",
      title: "Build widget",
      status,
      stage,
      dependsOn: ["known", "unknown", "", "known", " spaced "],
      workstream: " stream ",
    })
    expect(plan?.progress).toBe(`${stage === "done" ? 1 : 0}/1 tasks`)
  },
)

test.each(["{broken", '{"tasks":{"widget":{"stage":"unknown"}}}'])(
  "isolates malformed checkpoint %s without hiding other plans",
  async (state) => {
    root = join(tmpdir(), `makina-dashboard-invalid-${crypto.randomUUID()}`)
    draftsBase = join(tmpdir(), `makina-dashboard-drafts-${crypto.randomUUID()}`)
    process.env.MAKINA_DRAFTS_DIR = draftsBase
    await writeDashboardFixtures(
      join(root, "docs", "plans", "0001-add-widget"),
      join(draftsBase, repoKey(root), "0011-new-widget"),
      root,
    )
    await writeFile(join(root, ".makina", "factory", "0001-add-widget", "state.json"), state)

    const plans = await loadDashboardPlans(root)
    expect(plans).toHaveLength(2)
    expect(plans[0]?.execution).toBe("not started")
    expect(plans[1]).toMatchObject({ execution: "failed", progress: "1/2 tasks" })
    expect(plans[1]?.checkpoint).toBeUndefined()
    expect(plans[1]?.checkpointError).toContain("invalid factory checkpoint")
    expect(plans[1]?.tasks[0]?.status).toBe("in_progress")
  },
)

test("shows a stopping checkpoint as stop requested while its lock is live", async () => {
  root = join(tmpdir(), `makina-dashboard-stopping-${crypto.randomUUID()}`)
  draftsBase = join(tmpdir(), `makina-dashboard-drafts-${crypto.randomUUID()}`)
  process.env.MAKINA_DRAFTS_DIR = draftsBase
  await writeDashboardFixtures(
    join(root, "docs", "plans", "0001-add-widget"),
    join(draftsBase, repoKey(root), "0011-new-widget"),
    root,
  )
  const path = join(root, ".makina", "factory", "0001-add-widget", "state.json")
  const checkpoint = await Bun.file(path).json()
  checkpoint.phase = "stopping"
  await writeFile(path, JSON.stringify(checkpoint))
  expect((await loadDashboardPlans(root))[1]?.execution).toBe("stop requested")
})

test("preserves previously published completion when a checkpoint task is only registered", async () => {
  root = join(tmpdir(), `makina-dashboard-completed-${crypto.randomUUID()}`)
  draftsBase = join(tmpdir(), `makina-dashboard-drafts-${crypto.randomUUID()}`)
  process.env.MAKINA_DRAFTS_DIR = draftsBase
  const published = join(root, "docs", "plans", "0001-add-widget")
  await writeDashboardFixtures(published, join(draftsBase, repoKey(root), "0011-new-widget"), root)
  await writeFile(
    join(published, "tasks", "0101-widget.md"),
    '---\nid: widget\ntitle: Build widget\nstatus: done\ndepends_on: ["known", "unknown", "", "known", " spaced "]\nworkstream: " stream "\n---\n',
  )
  const path = join(root, ".makina", "factory", "0001-add-widget", "state.json")
  const checkpoint = await Bun.file(path).json()
  checkpoint.tasks.widget.stage = "registered"
  await writeFile(path, JSON.stringify(checkpoint))

  const plan = (await loadDashboardPlans(root)).find((value) => !value.staged)
  expect(plan?.tasks[0]).toMatchObject({ status: "done", stage: "registered" })
  expect(plan?.tasks[0]).toEqual({
    id: "widget",
    filePath: "tasks/0101-widget.md",
    title: "Build widget",
    status: "done",
    stage: "registered",
    dependsOn: ["known", "unknown", "", "known", " spaced "],
    workstream: " stream ",
  })
  expect(plan?.progress).toBe("1/1 tasks")
})

const projectionCases: Array<{
  name: string
  metadata: string
  expected: { dependsOn: string[]; workstream?: string }
}> = [
  {
    name: "raw dependency strings and workstream",
    metadata: 'depends_on: ["known", "unknown", "", "known", " spaced "]\nworkstream: " stream "\n',
    expected: {
      dependsOn: ["known", "unknown", "", "known", " spaced "],
      workstream: " stream ",
    },
  },
  { name: "missing metadata", metadata: "", expected: { dependsOn: [] } },
  {
    name: "plain-string dependencies and numeric workstream",
    metadata: 'depends_on: "known"\nworkstream: 12\n',
    expected: { dependsOn: [] },
  },
  {
    name: "null dependencies and object workstream",
    metadata: 'depends_on: null\nworkstream: {name: "stream"}\n',
    expected: { dependsOn: [] },
  },
  {
    name: "mixed dependency types and empty workstream",
    metadata: 'depends_on: ["known", 12, "", true, "known", false, " spaced "]\nworkstream: ""\n',
    expected: { dependsOn: ["known", "", "known", " spaced "], workstream: "" },
  },
  {
    name: "whitespace-only workstream",
    metadata: 'workstream: "   "\n',
    expected: { dependsOn: [], workstream: "   " },
  },
]

test.each(projectionCases)("tolerantly projects $name", async ({ metadata, expected }) => {
  root = join(tmpdir(), `makina-dashboard-metadata-${crypto.randomUUID()}`)
  draftsBase = join(tmpdir(), `makina-dashboard-drafts-${crypto.randomUUID()}`)
  process.env.MAKINA_DRAFTS_DIR = draftsBase
  const tasks = join(root, "docs", "plans", "0001-metadata", "tasks")
  await mkdir(tasks, { recursive: true })
  await writeFile(
    join(tasks, "0201-subject.md"),
    `---\nid: "subject"\ntitle: "Subject"\nstatus: todo\n${metadata}---\n`,
  )
  await writeFile(
    join(tasks, "0101-known.md"),
    '---\nid: "known"\ntitle: "Known"\nstatus: done\n---\n',
  )

  const plans = await loadDashboardPlans(root)
  expect(plans).toHaveLength(1)
  expect(plans[0]?.tasks).toEqual([
    { id: "known", filePath: "tasks/0101-known.md", title: "Known", status: "done", dependsOn: [] },
    {
      id: "subject",
      filePath: "tasks/0201-subject.md",
      title: "Subject",
      status: "todo",
      ...expected,
    },
  ])
  expect(Object.hasOwn(plans[0]?.tasks[0] ?? {}, "workstream")).toBe(false)
  expect(Object.hasOwn(plans[0]?.tasks[1] ?? {}, "workstream")).toBe(
    Object.hasOwn(expected, "workstream"),
  )
})

const packets: [string, string][] = [
  [
    "0601-duplicate.md",
    '---\nid: "duplicate"\ntitle: "Second duplicate"\nstatus: in_review\ndepends_on: ["unknown", ""]\nworkstream: " second "\n---\n',
  ],
  ["0301-legacy.md", '---\nid: "legacy"\nstatus: planned\n---\n'],
  ["0101-malformed.md", '---\nid: [broken\ntitle: "Unusable"\n---\n'],
  [
    "0501-duplicate.md",
    [
      "---",
      'id: "duplicate"',
      'title: "First duplicate"',
      "status: todo",
      'depends_on: ["legacy", "legacy"]',
      'workstream: "first"',
      "---",
      "",
    ].join("\n"),
  ],
  ["0401-invalid.md", '---\nid: 12\ntitle: false\nstatus: "unsupported"\n---\n'],
  ["0201-missing.md", "# Historical packet without frontmatter\n"],
]

test("keeps malformed, historical, and duplicate-id packets in filename order", async () => {
  root = join(tmpdir(), `makina-dashboard-packets-${crypto.randomUUID()}`)
  draftsBase = join(tmpdir(), `makina-dashboard-drafts-${crypto.randomUUID()}`)
  process.env.MAKINA_DRAFTS_DIR = draftsBase
  const tasks = join(root, "docs", "plans", "0001-packets", "tasks")
  await mkdir(tasks, { recursive: true })
  await Promise.all(packets.map(([file, content]) => writeFile(join(tasks, file), content)))

  const plans = await loadDashboardPlans(root)
  expect(plans).toHaveLength(1)
  expect(plans[0]?.tasks).toEqual([
    {
      id: "0101-malformed",
      filePath: "tasks/0101-malformed.md",
      title: "0101-malformed.md",
      status: "unknown",
      dependsOn: [],
    },
    {
      id: "0201-missing",
      filePath: "tasks/0201-missing.md",
      title: "0201-missing.md",
      status: "unknown",
      dependsOn: [],
    },
    {
      id: "legacy",
      filePath: "tasks/0301-legacy.md",
      title: "0301-legacy.md",
      status: "todo",
      dependsOn: [],
    },
    {
      id: "0401-invalid",
      filePath: "tasks/0401-invalid.md",
      title: "0401-invalid.md",
      status: "unknown",
      dependsOn: [],
    },
    {
      id: "duplicate",
      title: "First duplicate",
      filePath: "tasks/0501-duplicate.md",
      status: "todo",
      dependsOn: ["legacy", "legacy"],
      workstream: "first",
    },
    {
      id: "duplicate",
      title: "Second duplicate",
      filePath: "tasks/0601-duplicate.md",
      status: "in_review",
      dependsOn: ["unknown", ""],
      workstream: " second ",
    },
  ])
  for (const task of plans[0]?.tasks ?? []) {
    if (task.id !== "duplicate") {
      expect(Object.hasOwn(task, "workstream")).toBe(false)
    }
  }
})

test("requests a safe stop only when a run lock exists", async () => {
  root = join(tmpdir(), `makina-dashboard-stop-${crypto.randomUUID()}`)
  await expect(requestStop(root, "0001-plan")).rejects.toThrow("no active Makina run")
  const runDir = join(root, ".makina", "factory", "0001-plan")
  await mkdir(runDir, { recursive: true })
  await writeFile(join(runDir, "run.lock"), "active\n")
  await requestStop(root, "0001-plan")
  expect(await Bun.file(join(runDir, "stop.requested")).exists()).toBe(true)
})
