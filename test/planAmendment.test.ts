import { expect, test } from "bun:test"
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { Checkpoint, IntegrationProgress } from "../src/checkpointTypes.ts"
import { gitOk } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import { commitAll } from "../src/gitTree.ts"
import {
  findingTouchesPlanRecord,
  protectedFindingsTitle,
  protectedRecordBlock,
} from "../src/planAmendment.ts"
import type { TranscriptMessage } from "../src/sessionShapes.ts"
import type { SessionApi } from "../src/sessions.ts"
import { parseVerdict } from "../src/verdict.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"
import { architectScopeDeps } from "./planFixture.ts"
import { recordTurn, retainingSessionApi } from "./sessionApi.ts"

const PLAN = "docs/plans/01-x"
const CHECKOUT = "/runs/01-x/wt/plan"
/** Untracked user work present in the integration checkout before the escalation. */
const PRE_ESCALATION_EDIT = "pre-escalation.txt"
/** The amendment architect's smuggled implementation edit outside the plan record. */
const SMUGGLED_EDIT = "smuggled.ts"
/** Permission bits of an executable regular file. */
const EXECUTABLE_FILE_MODE = 0o755

const scratch = scratchDirectories("makina-plan-amendment-")

test.each([
  { file: `${PLAN}/PLAN.md`, expected: true },
  { file: `${PLAN}/tasks/0101-a.md:12-20`, expected: true },
  { file: `./${PLAN}/ARCHITECTURE.md:4:2`, expected: true },
  { file: " docs\\plans\\01-x\\PLAN.md ", expected: true },
  { file: "docs//plans/01-x/PLAN.md", expected: true },
  { file: PLAN, expected: true },
  { file: `${CHECKOUT}/${PLAN}/PLAN.md:3`, expected: true },
  { file: `${PLAN}y/PLAN.md`, expected: false },
  { file: `${PLAN}-follow-up/NOTES.md`, expected: false },
  { file: "src/x.ts:2", expected: false },
  { file: `/elsewhere/${PLAN}/PLAN.md`, expected: false },
  { file: undefined, expected: false },
])("a finding on $file is protected only inside the plan record", ({ file, expected }) => {
  expect(findingTouchesPlanRecord({ title: "t", severity: "major", file }, PLAN, CHECKOUT)).toBe(
    expected,
  )
})

test("a note that cites a plan criterion never makes a source finding protected", () => {
  expect(
    findingTouchesPlanRecord(
      {
        title: "behavior misses the criterion",
        severity: "major",
        file: "src/x.ts:4",
        note: `see ${PLAN}/PLAN.md "Done when"`,
      },
      PLAN,
    ),
  ).toBe(false)
})

test("only an explicit true flags a finding as requiring a plan-record change", () => {
  const findings = [
    { title: "flagged", planRecord: true },
    { title: "string", planRecord: "true" },
    { title: "false", planRecord: false },
  ]
  const reply = `\`\`\`json\n${JSON.stringify({ verdict: "REJECT", findings })}\n\`\`\``
  expect(parseVerdict(reply)?.findings).toEqual([
    { title: "flagged", planRecord: true },
    { title: "string" },
    { title: "false" },
  ])
})

test("a flagged finding is protected whatever its file names, even none or several files", () => {
  for (const file of [undefined, "src/x.ts:2", `${PLAN}/SCOPE.md; ${PLAN}/ARCHITECTURE.md:332`]) {
    expect(
      findingTouchesPlanRecord(
        { title: "the amendment left a false claim", severity: "major", file, planRecord: true },
        PLAN,
        CHECKOUT,
      ),
    ).toBe(true)
  }
})

test("a lone protected finding keeps its own title in host detail", () => {
  expect(
    protectedFindingsTitle([{ title: "criterion", severity: "minor", file: `${PLAN}/PLAN.md` }]),
  ).toBe("criterion")
})

test("several protected findings are counted and listed by title in host detail", () => {
  expect(
    protectedFindingsTitle([
      { title: "a", severity: "minor", file: `${PLAN}/PLAN.md`, note: "na", fix: "fa" },
      { title: "b", file: `${PLAN}/PLAN.md` },
      { title: "c", severity: "blocker", file: `${PLAN}/STATUS.md`, note: "nc", fix: "fc" },
    ]),
  ).toBe("3 protected plan-record findings: a; b; c")
})

/** A committed plan record whose approved revision carries an owner authorization record. */
async function authorizedCheckout(): Promise<string> {
  const root = await scratch()
  await mkdir(join(root, PLAN), { recursive: true })
  // Host run state lives under the ignored .makina/ directory, as in a real checkout.
  await writeFile(join(root, ".gitignore"), ".makina/\n")
  await writeFile(join(root, PLAN, "PLAN.md"), "# Plan\n")
  await writeFile(join(root, PLAN, "AUTHORIZATION.md"), "The owner authorizes amendments.\n")
  await initTestRepository(root, "plan/01-x")
  await commitAll(root, "chore: approved plan")
  return root
}

/** A host session API whose one architect turn runs `edit` in the checkout before replying. */
function architectApi(worktree: string, edit: () => Promise<void>): SessionApi {
  const turns: TranscriptMessage[] = []
  return retainingSessionApi(worktree, {
    create: () => Promise.resolve({ id: "architect" }),
    prompt: async (input) => {
      await edit()
      recordTurn(turns, input, "Amended.")
      return { id: input.id }
    },
    context: () => Promise.resolve(turns),
  })
}

test("an architect edit outside the record over a dirty pre-escalation checkout fails closed untouched", async () => {
  const root = await authorizedCheckout()
  const approved = await revParse(root, "HEAD")
  await writeFile(join(root, PRE_ESCALATION_EDIT), "user work\n")
  const deps = architectScopeDeps({
    api: architectApi(root, () => writeFile(join(root, SMUGGLED_EDIT), "export {}\n")),
    root,
    slug: "01-x",
    relPath: PLAN,
  })
  const progress: IntegrationProgress = { rounds: 1, stalled: 0 }
  const checkpoint = {
    slug: "01-x",
    base: approved,
    planApproved: approved,
    tasks: {},
    integration: progress,
  } as unknown as Checkpoint
  const failure = await protectedRecordBlock({
    deps,
    checkpoint,
    integrationWorktree: root,
    round: 1,
    blocking: [{ title: "criterion is wrong", severity: "blocker", file: `${PLAN}/PLAN.md` }],
    progress,
  }).then(
    () => undefined,
    (error: unknown) => error,
  )
  expect(failure).toBeInstanceOf(Error)
  expect((failure as Error).name).toBe("PlanAmendmentBoundaryError")
  expect((failure as Error).message).toContain(
    `changed paths outside the plan record: ${PRE_ESCALATION_EDIT}, ${SMUGGLED_EDIT}`,
  )
  expect((failure as Error).message).toContain("left for stopped-run recovery")
  // The boundary violation keeps the one escalation spent, and nothing was restored or committed.
  expect(progress.amendmentAttempts).toBe(1)
  expect(await revParse(root, "HEAD")).toBe(approved)
  expect(await readFile(join(root, PRE_ESCALATION_EDIT), "utf8")).toBe("user work\n")
  expect(await readFile(join(root, SMUGGLED_EDIT), "utf8")).toBe("export {}\n")
})

/** A plan-record JSON manifest and its tracked copy outside the record, in another layout. */
const RECORD_MANIFEST = `${PLAN}/MANIFEST.json`
const MANIFEST_COPY = "verification/checks.json"
const APPROVED_MANIFEST = { tasks: [{ id: "a", touches: ["src/a.ts"] }] }
const AMENDED_MANIFEST = { tasks: [{ id: "a", touches: ["src/a.ts", "src/b.ts"] }] }

/** An authorized checkout whose approved revision also commits the manifest and its copy. */
async function manifestCopyCheckout(): Promise<string> {
  const root = await authorizedCheckout()
  await writeFile(join(root, RECORD_MANIFEST), `${JSON.stringify(APPROVED_MANIFEST, null, 2)}\n`)
  await mkdir(join(root, "verification"), { recursive: true })
  await writeFile(join(root, MANIFEST_COPY), `${JSON.stringify(APPROVED_MANIFEST)}\n`)
  await commitAll(root, "docs: manifest")
  return root
}

/** Run one protected-record escalation whose architect turns each run `edit` in `root`. */
async function escalate(root: string, edit: () => Promise<void>) {
  const approved = await revParse(root, "HEAD")
  const progress: IntegrationProgress = { rounds: 1, stalled: 0 }
  const checkpoint = {
    slug: "01-x",
    base: approved,
    planApproved: approved,
    tasks: {},
    integration: progress,
  } as unknown as Checkpoint
  const round = await protectedRecordBlock({
    deps: architectScopeDeps({ api: architectApi(root, edit), root, slug: "01-x", relPath: PLAN }),
    checkpoint,
    integrationWorktree: root,
    round: 1,
    blocking: [{ title: "touches are wrong", severity: "blocker", file: RECORD_MANIFEST }],
    progress,
  })
  if (round?.kind !== "blocked") {
    throw new Error(`expected a blocked escalation, got ${round?.kind}`)
  }
  return { detail: round.detail, approved, checkpoint }
}

/** Amend the record manifest and record the amendment's authorization. */
async function amendManifest(root: string): Promise<void> {
  await writeFile(join(root, RECORD_MANIFEST), `${JSON.stringify(AMENDED_MANIFEST, null, 2)}\n`)
  await writeFile(
    join(root, PLAN, "AUTHORIZATION.md"),
    "The owner authorizes amendments.\nAmended.\n",
  )
}

test.each([
  {
    name: "left unchanged beside its amended source",
    edit: (root: string) => amendManifest(root),
  },
  {
    name: "changed to a value its source never holds",
    edit: async (root: string) => {
      await amendManifest(root)
      await writeFile(join(root, MANIFEST_COPY), `${JSON.stringify({ tasks: [] })}\n`)
    },
  },
  {
    name: "made executable",
    edit: async (root: string) => {
      await amendManifest(root)
      await writeFile(join(root, MANIFEST_COPY), `${JSON.stringify(AMENDED_MANIFEST)}\n`)
      await chmod(join(root, MANIFEST_COPY), EXECUTABLE_FILE_MODE)
    },
  },
  {
    name: "kept after its source is deleted",
    edit: async (root: string) => {
      await rm(join(root, RECORD_MANIFEST), { force: true })
      await writeFile(
        join(root, PLAN, "AUTHORIZATION.md"),
        "The owner authorizes amendments.\nAmended.\n",
      )
    },
  },
])(
  "a tracked record copy $name blocks the amendment uncommitted and restored",
  async ({ edit }) => {
    const root = await manifestCopyCheckout()
    const { detail, approved, checkpoint } = await escalate(root, () => edit(root))
    expect(detail).toContain(
      `the amendment left tracked copies of plan-record files out of step with their sources: ${MANIFEST_COPY} (a copy of ${RECORD_MANIFEST})`,
    )
    expect(detail).toContain("authorized stopped-run repair is required")
    expect(await revParse(root, "HEAD")).toBe(approved)
    expect(checkpoint.planApproved).toBe(approved)
    expect(await gitOk(root, ["status", "--porcelain", "--untracked-files=all"])).toBe("")
  },
)

test("an edit to a tracked file outside the record that copies no record file stays a boundary violation", async () => {
  const root = await manifestCopyCheckout()
  await writeFile(join(root, "notes.json"), `${JSON.stringify({ tasks: [] })}\n`)
  await commitAll(root, "docs: notes")
  const { detail, approved } = await escalate(root, async () => {
    await amendManifest(root)
    await writeFile(join(root, MANIFEST_COPY), `${JSON.stringify(AMENDED_MANIFEST)}\n`)
    await writeFile(join(root, "notes.json"), `${JSON.stringify(AMENDED_MANIFEST)}\n`)
  })
  expect(detail).toContain(
    "the architect changed paths outside the plan record: notes.json, so the amendment was discarded uncommitted",
  )
  expect(await revParse(root, "HEAD")).toBe(approved)
  expect(await gitOk(root, ["status", "--porcelain", "--untracked-files=all"])).toBe("")
})
