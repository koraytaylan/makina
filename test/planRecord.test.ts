import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { chmod, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { git, revParse } from "../src/git.ts"
import { withFrontmatter } from "../src/plan.ts"
import {
  planRecordEntries,
  planRecordIntegrityIssues,
  repairedPlanDocument,
  restorePlanRecord,
  taskPacketDocument,
  verifyPlanRecordReadiness,
} from "../src/planRecord.ts"
import { recordPlanRun } from "../src/status.ts"

const PLAN_REL = join("docs", "plans", "0001-test")
const TASK_FILE = join(PLAN_REL, "tasks", "0101-a.md")
const EXECUTABLE_MODE = 0o755
const SCALE_TEST_TIMEOUT_MS = 30_000
const TASK_NUMBER_WIDTH = 4
/** A Factory runs section up to the next section heading. */
const RUNS_SECTION = /## Factory runs[\s\S]*?(?=## Notes)/u

const TASK = (id: string) => `---
id: ${id}
title: "Task ${id}"
workstream: "0001"
kind: task
depends_on: []
gated: false
touches:
  - src/${id}.ts
status: todo
merged_as: ""
---
# Task ${id}

**Steps:**
1. Do the thing.

- **Done when:** \`bun run checks/${id}.ts\` exits 0. [INV-1]
`

function sh(cwd: string, command: string): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    execFile("/bin/bash", ["-c", command], { cwd }, (error, stdout, stderr) => {
      resolve({
        code: (error as { code?: number } | null)?.code ?? 0,
        output: `${stdout}\n${stderr}`,
      })
    })
  })
}

/** Integrity issues after committing `text` at `rel` on top of the current HEAD. */
async function issuesAfter(root: string, rel: string, text: string, plan = PLAN_REL) {
  const approved = await revParse(root, "HEAD")
  await writeFile(join(root, rel), text)
  return planRecordIntegrityIssues(root, plan, approved, await commit(root, "test: edit record"))
}

/** Stage and commit everything, returning the new HEAD. */
async function commit(root: string, message: string): Promise<string> {
  await sh(root, `git add -A && git commit -qm '${message}'`)
  return revParse(root, "HEAD")
}

const pathExists = (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false,
  )

let roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })))
  roots = []
})

/** A git repository carrying the approved plan record, committed on main. */
async function makeRepo(planRel = PLAN_REL): Promise<string> {
  const root = join(tmpdir(), `makina-plan-record-${randomUUID()}`)
  roots.push(root)
  const planDir = join(root, planRel)
  await mkdir(join(planDir, "tasks"), { recursive: true })
  await writeFile(join(planDir, "PLAN.md"), "---\nobjective: test\nstatus: todo\n---\n# Scope\n")
  await writeFile(join(planDir, "ARCHITECTURE.md"), "# Architecture\n")
  await writeFile(join(planDir, "STATUS.md"), "---\nstatus: todo\n---\n# Status\n")
  await writeFile(join(planDir, "tasks", "0101-a.md"), TASK("a"))
  await writeFile(join(planDir, "tasks", "0102-b.md"), TASK("b"))
  await sh(
    root,
    "git init -q -b main && git config user.email t@e.invalid && git config user.name test && git add -A && git commit -qm 'chore: approved plan'",
  )
  return root
}

describe("plan-record integrity: host-owned fields", () => {
  test("tolerates the status and merged_as fields the factory writes", async () => {
    const root = await makeRepo()
    const approved = await revParse(root, "HEAD")
    const task = join(root, TASK_FILE)
    await writeFile(
      task,
      (await readFile(task, "utf8"))
        .replace("status: todo", "status: done")
        .replace('merged_as: ""', 'merged_as: "abc"'),
    )
    const plan = join(root, PLAN_REL, "PLAN.md")
    await writeFile(
      plan,
      (await readFile(plan, "utf8")).replace("status: todo", "status: completed"),
    )
    const current = await commit(root, "chore: record status")
    expect(await planRecordIntegrityIssues(root, PLAN_REL, approved, current)).toEqual([])
  })

  test("flags a rewritten task body", async () => {
    const root = await makeRepo()
    const approved = await revParse(root, "HEAD")
    const task = join(root, TASK_FILE)
    await writeFile(
      task,
      (await readFile(task, "utf8")).replace(
        "- **Done when:** `bun run checks/a.ts` exits 0. [INV-1]",
        "- **Done when:** true.",
      ),
    )
    const issues = await planRecordIntegrityIssues(
      root,
      PLAN_REL,
      approved,
      await commit(root, "chore: weaken"),
    )
    expect(issues).toHaveLength(1)
    expect(issues[0]).toContain("0101-a.md")
  })
})

test("a quoted status or merged_as key rewritten to the canonical form is tolerated", async () => {
  const root = await makeRepo()
  const task = join(root, TASK_FILE)
  const quoted = (await readFile(task, "utf8"))
    .replace("status: todo", '"status": todo')
    .replace('merged_as: ""', "'merged_as': \"\"")
  await writeFile(task, quoted)
  await commit(root, "chore: quoted keys")
  expect(
    await issuesAfter(
      root,
      TASK_FILE,
      withFrontmatter(quoted, { status: "done", merged_as: '"abc"' }),
    ),
  ).toEqual([])
  // Only those two keys are masked: a quoted spelling of another key stays protected.
  const issues = await issuesAfter(root, TASK_FILE, quoted.replace("gated: false", '"gated": true'))
  expect(issues).toHaveLength(1)
})

test("preserves literal control, quoted, Unicode and trailing-space filenames", async () => {
  const root = await makeRepo()
  const names = ["NULL-CONFIG-ORIGIN\tWITH\nCONTROLS.gitconfig", 'quote"\\name', "évidence "]
  await Promise.all(names.map((name) => writeFile(join(root, PLAN_REL, name), "fixture\n")))
  const approved = await commit(root, "test: literal filenames")
  const paths = [...(await planRecordEntries(root, approved, PLAN_REL)).keys()]
  for (const name of names) {
    expect(paths).toContain(`${PLAN_REL}/${name}`)
  }
  await writeFile(join(root, PLAN_REL, names[0]), "changed\n")
  const current = await commit(root, "test: changed literal fixture")
  expect(await planRecordIntegrityIssues(root, PLAN_REL, approved, current)).toEqual([
    `${PLAN_REL}/${names[0]}: changed beyond the factory's status fields`,
  ])
})

test("detects executable mode changes and binary fixture changes", async () => {
  const root = await makeRepo()
  const binary = `${PLAN_REL}/fixture.bin`
  await writeFile(join(root, binary), Buffer.from("00ff80", "hex"))
  const approved = await commit(root, "test: binary fixture")
  await writeFile(join(root, binary), Buffer.from("00fe80", "hex"))
  await chmod(join(root, TASK_FILE), EXECUTABLE_MODE)
  const current = await commit(root, "test: changed binary and mode")
  const issues = await planRecordIntegrityIssues(root, PLAN_REL, approved, current)
  expect(issues).toContain(`${binary}: changed beyond the factory's status fields`)
  expect(issues).toContain(`${TASK_FILE}: changed plan record file mode`)
})

test("a missing changed blob is a hard error, never a clean comparison", async () => {
  const root = await makeRepo()
  const approved = await revParse(root, "HEAD")
  await writeFile(join(root, TASK_FILE), `${TASK("a")}\nChanged requirements.\n`)
  const current = await commit(root, "test: unreadable changed blob")
  const oid = await revParse(root, `${current}:${TASK_FILE}`)
  const ObjectDirectoryLength = 2
  await rm(
    join(
      root,
      ".git/objects",
      oid.slice(0, ObjectDirectoryLength),
      oid.slice(ObjectDirectoryLength),
    ),
  )
  await expect(planRecordIntegrityIssues(root, PLAN_REL, approved, current)).rejects.toThrow(
    "git show",
  )
})

test(
  "large plans skip unchanged blobs and serialize changed progress reads",
  async () => {
    const root = await makeRepo()
    const LargePlanTasks = 350
    const paths = Array.from(
      { length: LargePlanTasks },
      (_, index) => `${PLAN_REL}/tasks/${String(index).padStart(TASK_NUMBER_WIDTH, "0")}-scale.md`,
    )
    await Promise.all(paths.map((path) => writeFile(join(root, path), TASK("scale"))))
    const approved = await commit(root, "test: large plan")
    const gitModule = await import("../src/git.ts")
    const original = gitModule.gitOk
    let active = 0
    let maximum = 0
    let reads = 0
    const spy = spyOn(gitModule, "gitOk").mockImplementation(async (repo, args) => {
      if (args[0] !== "show") {
        return original(repo, args)
      }
      reads += 1
      active += 1
      maximum = Math.max(maximum, active)
      try {
        return await original(repo, args)
      } finally {
        active -= 1
      }
    })
    try {
      expect(await planRecordIntegrityIssues(root, PLAN_REL, approved, approved)).toEqual([])
      expect(reads).toBe(0)
      await Promise.all(
        paths.map((path) =>
          writeFile(join(root, path), TASK("scale").replace("status: todo", "status: in_review")),
        ),
      )
      const current = await commit(root, "test: large plan progress")
      expect(await planRecordIntegrityIssues(root, PLAN_REL, approved, current)).toEqual([])
      expect(reads).toBe(LargePlanTasks * 2)
      expect(maximum).toBe(1)
    } finally {
      spy.mockRestore()
    }
  },
  SCALE_TEST_TIMEOUT_MS,
)

test("flags a deleted or added packet", async () => {
  const root = await makeRepo()
  const approved = await revParse(root, "HEAD")
  await rm(join(root, PLAN_REL, "tasks", "0102-b.md"))
  await writeFile(join(root, PLAN_REL, "tasks", "0103-c.md"), TASK("c"))
  const issues = await planRecordIntegrityIssues(
    root,
    PLAN_REL,
    approved,
    await commit(root, "chore: reshape"),
  )
  expect(issues.some((issue) => issue.includes("0102-b.md: deleted"))).toBe(true)
  expect(issues.some((issue) => issue.includes("0103-c.md: added"))).toBe(true)
})

describe("plan-record readiness", () => {
  /** The fixture plan's directory and task packet files, as a loaded plan carries them. */
  const fixturePlan = (root: string) => ({
    dir: join(root, PLAN_REL),
    tasks: [{ file: "0101-a" }, { file: "0102-b" }],
  })

  test("accepts a plan whose documents and packets are all committed at HEAD", async () => {
    const root = await makeRepo()
    await expect(verifyPlanRecordReadiness(root, fixturePlan(root))).resolves.toBeUndefined()
  })

  test("refuses a packet present on disk but not committed at HEAD", async () => {
    const root = await makeRepo()
    await git(root, ["rm", "-q", "--cached", "--", join(PLAN_REL, "tasks", "0102-b.md")])
    await git(root, ["commit", "-qm", "chore: untrack packet"])
    await expect(verifyPlanRecordReadiness(root, fixturePlan(root))).rejects.toThrow(
      `approved plan document is not committed: ${PLAN_REL}/tasks/0102-b.md`,
    )
  })

  test("refuses a required plan document that is staged but not committed", async () => {
    const root = await makeRepo()
    await git(root, ["rm", "-q", "--cached", "--", join(PLAN_REL, "ARCHITECTURE.md")])
    await git(root, ["commit", "-qm", "chore: untrack architecture"])
    await git(root, ["add", "--", join(PLAN_REL, "ARCHITECTURE.md")])
    await expect(verifyPlanRecordReadiness(root, fixturePlan(root))).rejects.toThrow(
      `approved plan document is not committed: ${PLAN_REL}/ARCHITECTURE.md`,
    )
  })

  test("accepts a symlinked spelling of the checkout root", async () => {
    const root = await makeRepo()
    const link = `${root}-link`
    roots.push(link)
    await symlink(root, link)
    await expect(verifyPlanRecordReadiness(link, fixturePlan(root))).resolves.toBeUndefined()
    await expect(verifyPlanRecordReadiness(root, fixturePlan(link))).resolves.toBeUndefined()
  })

  test("refuses a plan directory outside the checkout by the containment rule", async () => {
    const root = await makeRepo()
    const outside = await makeRepo()
    const dir = join(outside, PLAN_REL)
    await expect(verifyPlanRecordReadiness(root, { ...fixturePlan(root), dir })).rejects.toThrow(
      `plan record must be inside the checkout: ${dir}`,
    )
  })
})

describe("plan-record restore", () => {
  test("resets tracked plan files and drops untracked additions under the plan only", async () => {
    const root = await makeRepo()
    const task = join(root, TASK_FILE)
    const before = await readFile(task, "utf8")
    await writeFile(task, "tampered\n")
    const added = join(root, PLAN_REL, "tasks", "0109-rogue.md")
    await writeFile(added, "rogue\n")
    const outside = join(root, "notes.md")
    await writeFile(outside, "keep me\n")

    await restorePlanRecord(root, PLAN_REL)

    expect(await readFile(task, "utf8")).toBe(before)
    expect(await pathExists(added)).toBe(false)
    expect(await pathExists(outside)).toBe(true)
    const status = await git(root, ["status", "--porcelain", "--", PLAN_REL])
    expect(status.stdout.trim()).toBe("")
  })

  test("restoring to an older ref removes tracked files that ref lacks", async () => {
    const root = await makeRepo()
    const approved = await revParse(root, "HEAD")
    const extra = join(PLAN_REL, "tasks", "0103-c.md")
    await writeFile(join(root, extra), TASK("c"))
    await commit(root, "test: add packet on the task branch")

    await restorePlanRecord(root, PLAN_REL, approved)

    expect(await pathExists(join(root, extra))).toBe(false)
    expect((await git(root, ["ls-files", "--", extra])).stdout.trim()).toBe("")
    const diff = await git(root, ["diff", "--cached", "--name-status", approved, "--", PLAN_REL])
    expect(diff.stdout.trim()).toBe("")
  })

  test("restoring to HEAD removes a staged addition under the plan", async () => {
    const root = await makeRepo()
    const staged = join(PLAN_REL, "tasks", "0109-staged.md")
    await writeFile(join(root, staged), "staged\n")
    await git(root, ["add", "--", staged])

    await restorePlanRecord(root, PLAN_REL)

    expect(await pathExists(join(root, staged))).toBe(false)
    expect((await git(root, ["ls-files", "--", staged])).stdout.trim()).toBe("")
    expect((await git(root, ["status", "--porcelain", "--", PLAN_REL])).stdout.trim()).toBe("")
  })
})

describe("plan-record restore: ignored paths", () => {
  test("removes ignored paths under the plan, including a self-ignoring forged authorization", async () => {
    const root = await makeRepo()
    const ignore = join(root, PLAN_REL, ".gitignore")
    await writeFile(ignore, "*\n")
    const forged = join(root, PLAN_REL, "AUTHORIZATION.md")
    await writeFile(forged, "forged authorization\n")
    const outside = join(root, "notes.md")
    await writeFile(outside, "keep me\n")

    await restorePlanRecord(root, PLAN_REL)

    expect(await pathExists(ignore)).toBe(false)
    expect(await pathExists(forged)).toBe(false)
    expect(await pathExists(outside)).toBe(true)
  })
})

describe("plan-record integrity: frontmatter boundary", () => {
  test("flags a body line moved into frontmatter and removed delimiters", async () => {
    const root = await makeRepo()
    const approved = "---\nid: a\nstatus: todo\n---\ngated: true\nbody\n"
    await writeFile(join(root, TASK_FILE), approved)
    await commit(root, "test: boundary fixture")
    expect(
      await issuesAfter(root, TASK_FILE, "---\nid: a\nstatus: todo\ngated: true\n---\nbody\n"),
    ).toEqual([`${TASK_FILE}: changed beyond the factory's status fields`])
    await writeFile(join(root, TASK_FILE), approved)
    await commit(root, "test: restore boundary fixture")
    expect(await issuesAfter(root, TASK_FILE, "id: a\nstatus: todo\ngated: true\nbody\n")).toEqual([
      `${TASK_FILE}: changed beyond the factory's status fields`,
    ])
  })

  test("a status block the factory adds to a frontmatter-less document is tolerated", async () => {
    const root = await makeRepo()
    const plan = join(PLAN_REL, "PLAN.md")
    const approved = "# Scope\n\nApproved.\n"
    await writeFile(join(root, plan), approved)
    await commit(root, "test: plain plan")
    const repaired = repairedPlanDocument(
      plan,
      approved,
      "---\nstatus: failed\n---\n# Other\n",
      PLAN_REL,
    )
    expect(repaired).toBe("---\nstatus: failed\n---\n# Scope\n\nApproved.\n")
    expect(await issuesAfter(root, plan, repaired)).toEqual([])
    expect(
      await issuesAfter(root, plan, "---\nstatus: failed\nowner: x\n---\n# Scope\n\nApproved.\n"),
    ).toEqual([`${plan}: changed beyond the factory's status fields`])
  })
})

describe("plan-record integrity: STATUS.md run notes", () => {
  const statusPath = join(PLAN_REL, "STATUS.md")
  const approvedStatus =
    "---\nstatus: todo\n---\n# Status\n\n## Factory runs\n\n- 2026-01-01 00:00:00Z — approved run\n\n## Notes\n\nApproved prose.\n"

  async function statusRepo(): Promise<string> {
    const root = await makeRepo()
    await writeFile(join(root, statusPath), approvedStatus)
    await commit(root, "test: status with runs")
    return root
  }

  test("tolerates entries the factory appends to the runs section", async () => {
    const root = await statusRepo()
    const approved = await revParse(root, "HEAD")
    await recordPlanRun(join(root, PLAN_REL), "completed 2/2")
    await recordPlanRun(join(root, PLAN_REL), "rerun")
    const current = await commit(root, "chore: record runs")
    expect(await planRecordIntegrityIssues(root, PLAN_REL, approved, current)).toEqual([])
  })

  test.each([
    [
      "approved prose after the runs section",
      approvedStatus.replace("Approved prose.", "Rewritten."),
    ],
    ["an approved run note", approvedStatus.replace("approved run", "forged run")],
    [
      "an approved run note extended in place",
      approvedStatus.replace("approved run", "approved run, waived"),
    ],
    ["a new section after the runs section", `${approvedStatus}\n## Extra\n\nNew requirement.\n`],
    ["the runs section", approvedStatus.replace(RUNS_SECTION, "")],
  ])("flags a change to %s", async (_label, text) => {
    const root = await statusRepo()
    expect(await issuesAfter(root, statusPath, text)).toEqual([
      `${statusPath}: changed beyond the factory's status fields`,
    ])
  })

  test("repair keeps approved sections and only run notes that extend the approved ones", () => {
    const extended = approvedStatus
      .replace("approved run\n", "approved run\n- 2026-01-02 00:00:00Z — later run\n")
      .replace("Approved prose.", "Tampered prose.")
    const repaired = repairedPlanDocument(statusPath, approvedStatus, extended, PLAN_REL)
    expect(repaired).toContain("approved run\n- 2026-01-02 00:00:00Z — later run\n\n## Notes")
    expect(repaired).toContain("Approved prose.")
    expect(repaired).not.toContain("Tampered")
    const rewritten = approvedStatus.replace("approved run", "forged run")
    expect(repairedPlanDocument(statusPath, approvedStatus, rewritten, PLAN_REL)).toBe(
      approvedStatus,
    )
  })
})

describe("plan-record integrity: plan paths containing a tasks segment", () => {
  const nestedPlan = join("work", "tasks", "0001-x")

  test("plan documents are not classified as task packets", async () => {
    const root = await makeRepo(nestedPlan)
    const plan = join(nestedPlan, "PLAN.md")
    const original = await readFile(join(root, plan), "utf8")
    expect(
      await issuesAfter(
        root,
        plan,
        original.replace("status: todo", 'status: todo\nmerged_as: "x"'),
        nestedPlan,
      ),
    ).toEqual([`${plan}: changed beyond the factory's status fields`])
    const approved = await revParse(root, "HEAD")
    await recordPlanRun(join(root, nestedPlan), "completed")
    const current = await commit(root, "chore: record run")
    expect(await planRecordIntegrityIssues(root, nestedPlan, approved, current)).toEqual([])
  })

  test("repair copies merged_as only into task packets", () => {
    const plan = join(nestedPlan, "PLAN.md")
    const approved = "---\nstatus: todo\n---\n# Scope\n"
    const current = '---\nstatus: completed\nmerged_as: "abc"\n---\n# Scope\n'
    const expected = "---\nstatus: completed\n---\n# Scope\n"
    expect(repairedPlanDocument(plan, approved, current, nestedPlan)).toBe(expected)
    const task = join(nestedPlan, "tasks", "0101-a.md")
    const repaired = repairedPlanDocument(
      task,
      TASK("a"),
      TASK("a").replace('merged_as: ""', 'merged_as: "abc"'),
      nestedPlan,
    )
    expect(repaired).toContain('merged_as: "abc"')
  })
})

test("rebuilding a document retains progress and run notes, but not requirement changes", () => {
  const approved = "# Status\n\nApproved scope.\n"
  const current = "---\nstatus: failed\n---\n# Changed scope\n\n## Factory runs\n\n- prior run\n"
  const repaired = repairedPlanDocument(`${PLAN_REL}/STATUS.md`, approved, current, PLAN_REL)
  expect(repaired).toContain("status: failed")
  expect(repaired).toContain("Approved scope.")
  expect(repaired).toContain("## Factory runs\n\n- prior run")
  expect(repaired).not.toContain("Changed scope")
  expect(repairedPlanDocument(`${PLAN_REL}/ARCHITECTURE.md`, approved, current, PLAN_REL)).toBe(
    approved,
  )
  expect(repairedPlanDocument(TASK_FILE, TASK("a"), undefined, PLAN_REL)).toBe(TASK("a"))
})

test("rebuilding a task keeps approved proof commands byte for byte", () => {
  // Replacer functions keep `$` sequences literal in the fixtures themselves.
  const approved = TASK("a").replace(
    "status: todo",
    () => "status: todo\nchecks: [{name: unit, command: \"printf $'a' && echo $$ $& $`\"}]",
  )
  const current = TASK("a")
    .replace("status: todo", "status: done")
    .replace('merged_as: ""', () => 'merged_as: "$&"')
  const repaired = repairedPlanDocument(TASK_FILE, approved, current, PLAN_REL)
  expect(repaired).toBe(
    approved
      .replace("status: todo", "status: done")
      .replace('merged_as: ""', () => 'merged_as: "$&"'),
  )
})

test("a malformed current header carries no progress into the rebuilt document", () => {
  const approved = TASK("a")
  expect(repairedPlanDocument(TASK_FILE, approved, "---\n- done\n---\n", PLAN_REL)).toBe(approved)
  expect(repairedPlanDocument(TASK_FILE, approved, "---\nstatus: [\n---\n", PLAN_REL)).toBe(
    approved,
  )
})

test("progress recovery replaces whitespace-formatted YAML keys without duplicating them", () => {
  const approved = TASK("a").replace("status: todo", "status : todo")
  const current = TASK("a").replace("status: todo", "status: done")
  const repaired = repairedPlanDocument(TASK_FILE, approved, current, PLAN_REL)
  expect(repaired).toContain("status: done")
  expect(repaired).not.toContain("status : todo")
})

describe("plan-record integrity: nested Markdown under tasks/", () => {
  const nested = `${PLAN_REL}/tasks/sub/0103-c.md`

  test("a status-only edit in a non-packet file is reported, not masked", async () => {
    const root = await makeRepo()
    await mkdir(join(root, PLAN_REL, "tasks", "sub"), { recursive: true })
    await writeFile(join(root, nested), TASK("c"))
    await commit(root, "chore: nested note")
    const edited = TASK("c").replace("status: todo", "status: done")
    expect(await issuesAfter(root, nested, edited)).toEqual([
      `${nested}: changed beyond the factory's status fields`,
    ])
  })

  test("repair does not carry progress into a non-packet file", () => {
    const current = TASK("c")
      .replace("status: todo", "status: done")
      .replace('merged_as: ""', 'merged_as: "abc"')
    expect(repairedPlanDocument(nested, TASK("c"), current, PLAN_REL)).toBe(TASK("c"))
  })
})

test("a task packet document is a direct tasks/ child relative to its own plan directory", () => {
  const plan = "docs/plans/tasks/0001-plan"
  expect(taskPacketDocument(`${plan}/tasks/0101-build.md`, plan)).toBe(true)
  expect(taskPacketDocument(`${plan}/PLAN.md`, plan)).toBe(false)
  expect(taskPacketDocument(`${plan}/STATUS.md`, plan)).toBe(false)
  expect(taskPacketDocument(`${plan}/tasks/nested/0101-build.md`, plan)).toBe(false)
  expect(taskPacketDocument("docs/plans/tasks/0101-build.md", plan)).toBe(false)
  expect(taskPacketDocument(`${plan}-other/tasks/0101-build.md`, plan)).toBe(false)
})

test("a status block added to a frontmatter-less CRLF document keeps CRLF line endings", () => {
  const plan = join(PLAN_REL, "PLAN.md")
  const repaired = repairedPlanDocument(
    plan,
    "# Scope\r\n\r\nApproved.\r\n",
    "---\nstatus: failed\n---\n# Other\n",
    PLAN_REL,
  )
  expect(repaired).toBe("---\r\nstatus: failed\r\n---\r\n# Scope\r\n\r\nApproved.\r\n")
})

/** Any line feed not preceded by a carriage return. */
const BARE_LINE_FEED = /(?<!\r)\n/u

test("repairing a CRLF STATUS.md runs section never mixes in bare LF lines", () => {
  const statusPath = join(PLAN_REL, "STATUS.md")
  const approved = crlf(
    "---\nstatus: todo\n---\n# Plan status\n\n## Factory runs\n\n- a\n\n## Notes\n\nKeep.\n",
  )
  const current = crlf(
    "---\nstatus: completed\n---\n# Plan status\n\n## Factory runs\n\n- a\n- b\n\n## Notes\n\nKeep.\n",
  )
  const repaired = repairedPlanDocument(statusPath, approved, current, PLAN_REL)
  expect(repaired).toBe(current)
  expect(repaired).not.toMatch(BARE_LINE_FEED)
})

test("repairing an unchanged CRLF STATUS.md with an empty runs section returns it byte-identical", () => {
  const statusPath = join(PLAN_REL, "STATUS.md")
  const record = "# S\r\n\r\n## Factory runs\r\n## Notes\r\nx\r\n"
  const repaired = repairedPlanDocument(statusPath, record, record, PLAN_REL)
  expect(repaired).not.toContain("\r\r\n")
  expect(repaired).toBe(record)
})

/** Convert LF text to CRLF. */
function crlf(text: string): string {
  return text.replaceAll("\n", "\r\n")
}

describe("plan-record integrity: a multi-line factory-owned value", () => {
  /** A repository whose approved packet spells its status as a folded block scalar. */
  async function foldedStatusRepo(): Promise<{ root: string; approvedText: string }> {
    const root = await makeRepo()
    const approvedText = TASK("a").replace("status: todo", "status: >-\n  todo")
    await writeFile(join(root, TASK_FILE), approvedText)
    await commit(root, "chore: fold status")
    return { root, approvedText }
  }

  test("the host's own whole-value rewrite of status and merged_as is accepted", async () => {
    const { root, approvedText } = await foldedStatusRepo()
    const written = withFrontmatter(approvedText, { status: "done", merged_as: '"abc"' })
    expect(written).not.toContain("  todo")
    expect(await issuesAfter(root, TASK_FILE, written)).toEqual([])
    const repaired = repairedPlanDocument(TASK_FILE, approvedText, written, PLAN_REL)
    expect(repaired).toBe(written)
    expect(await issuesAfter(root, TASK_FILE, repaired)).toEqual([])
  })

  test("an edit to an indented line under a different key is still flagged", async () => {
    const { root, approvedText } = await foldedStatusRepo()
    const written = withFrontmatter(approvedText, { status: "done" }).replace(
      "  - src/a.ts",
      "  - src/evil.ts",
    )
    expect(await issuesAfter(root, TASK_FILE, written)).toEqual([
      `${TASK_FILE}: changed beyond the factory's status fields`,
    ])
  })
})
