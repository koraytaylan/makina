import { afterEach, expect, mock, spyOn, test } from "bun:test"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { runLockPath } from "../src/checkpoint.ts"
import { loadDashboardPlans } from "../src/dashboard.ts"
import { isTaskPacketPath, readPlanTasks } from "../src/dashboardTasks.ts"
import { planDirPath, TASK_PACKETS_DIRECTORY } from "../src/planPaths.ts"
import { editRunCheckpoint, useDashboardFixtures, withDashboardState } from "./dashboardFixtures.ts"
import { scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-dashboard-")

afterEach(() => {
  mock.restore()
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

test.each(projectionCases)("tolerantly projects $name", ({ metadata, expected }) =>
  withDashboardState(scratch, "metadata", async ({ root }) => {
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
      {
        id: "known",
        filePath: "tasks/0101-known.md",
        title: "Known",
        status: "done",
        dependsOn: [],
      },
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
  }),
)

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

test("keeps malformed, historical, and duplicate-id packets in filename order", () =>
  withDashboardState(scratch, "packets", async ({ root }) => {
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
    const withWorkstream = (plans[0]?.tasks ?? []).filter(
      (task) => task.id !== "duplicate" && Object.hasOwn(task, "workstream"),
    )
    expect(withWorkstream).toEqual([])
  }))

test("an empty frontmatter block falls back to the packet filename", () =>
  withDashboardState(scratch, "empty", async ({ root }) => {
    const tasks = join(root, "docs", "plans", "0001-empty", "tasks")
    await mkdir(tasks, { recursive: true })
    await writeFile(join(tasks, "0101-empty.md"), "---\n---\n# Requirements\n\n---\nid: ruled\n")
    const plans = await loadDashboardPlans(root)
    expect(plans[0]?.tasks).toEqual([
      {
        id: "0101-empty",
        filePath: "tasks/0101-empty.md",
        title: "0101-empty.md",
        status: "unknown",
        dependsOn: [],
      },
    ])
  }))

test("orders task packets by code units, independently of the host locale", () =>
  withDashboardState(scratch, "order", async ({ root }) => {
    const tasks = join(root, "tasks")
    await mkdir(tasks, { recursive: true })
    await writeFile(join(tasks, "task-a.md"), "---\nid: lower\n---\n")
    await writeFile(join(tasks, "Task-B.md"), "---\nid: upper\n---\n")
    // Locale collation would put `task-a.md` first; code units put uppercase `T` first.
    expect((await readPlanTasks(root)).tasks.map((task) => task.filePath)).toEqual([
      "tasks/Task-B.md",
      "tasks/task-a.md",
    ])
  }))

test("the dashboard, footer and tree agree that a bare `tasks/.md` is a task packet", () =>
  withDashboardState(scratch, "bare", async ({ root }) => {
    const planDir = join(root, "docs", "plans", "0001-bare")
    await mkdir(join(planDir, "tasks", "notes"), { recursive: true })
    await writeFile(join(planDir, "tasks", ".md"), "---\nid: bare\n---\n")
    await writeFile(join(planDir, "tasks", "notes", "nested.md"), "---\nid: nested\n---\n")
    const [plan] = await loadDashboardPlans(root)
    expect(plan?.tasks.map((task) => task.filePath)).toEqual(["tasks/.md"])
    expect((await readPlanTasks(planDir)).tasks.map((task) => task.filePath)).toEqual(["tasks/.md"])
    expect(isTaskPacketPath("tasks/.md")).toBe(true)
    expect(isTaskPacketPath("tasks/notes/nested.md")).toBe(false)
    expect(isTaskPacketPath("Tasks/a.md")).toBe(false)
    expect(plan?.files.map((file) => file.path)).toEqual(["tasks/.md", "tasks/notes/nested.md"])
  }))

test("a collapsed landed plan skips packet traversal until opened or live again", () =>
  withDashboardState(scratch, "collapsed", async ({ root, stateBase }) => {
    const dir = await useDashboardFixtures(root, stateBase)
    const slug = "0001-add-widget"
    const lock = runLockPath(root, slug)
    await rm(lock)
    await editRunCheckpoint(dir, (checkpoint) => {
      checkpoint.phase = "landed"
    })
    const packetDirectory = join(planDirPath(root, slug), TASK_PACKETS_DIRECTORY)
    const fs = await import("node:fs/promises")
    const listings = spyOn(fs, "readdir")
    const taskDetails = new Set<string>()
    try {
      const closed = await loadDashboardPlans(root, { previous: [], taskDetails })
      expect(closed[1]).toMatchObject({ execution: "complete", tasks: [], title: "Add widget" })
      expect(closed[0]?.tasks).toHaveLength(1)
      expect(listings.mock.calls.some(([path]) => path === packetDirectory)).toBe(false)
      taskDetails.add(slug)
      const opened = await loadDashboardPlans(root, { previous: closed, taskDetails })
      expect(opened[1]?.tasks[0]?.title).toBe("Build widget")
      taskDetails.clear()
      await writeFile(lock, "active\n")
      const live = await loadDashboardPlans(root, { previous: opened, taskDetails })
      expect(live[1]?.execution).toBe("running")
      expect(live[1]?.tasks[0]?.title).toBe("Build widget")
    } finally {
      listings.mockRestore()
    }
  }))
